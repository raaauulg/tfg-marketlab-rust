//! Exact reader of Binance USD-M aggTrades daily zips, used by the `replay` fundamental process:
//! integer arithmetic only, off-grid values floored and counted, rows sorted by
//! `(transact_time, agg_trade_id)` and collapsed per millisecond. Every input file is verified
//! against the sha256 written in the configuration before it is read.

use anyhow::{anyhow, bail, Context, Result};
use marketlab_config::{Decimal, ReplayConfig};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Column header of an aggTrades CSV.
pub const COLUMNS: &str = "agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker";
const NS_PER_MS: i64 = 1_000_000;
const MS_PER_DAY: i64 = 86_400_000;
/// Environment variable naming the directory with the replay zips.
pub const REPLAY_DIR_ENV: &str = "MARKETLAB_REPLAY_DIR";
/// Directory with the replay zips when neither `--replay-dir` nor [`REPLAY_DIR_ENV`] is given.
pub const DEFAULT_REPLAY_DIR: &str = "data/replay/binance-um-aggtrades";
const MAX_KEPT_GAP_NS: i64 = 60_000_000_000;
const REPLAY_LOOKBACK_NS: i64 = 3_600_000_000_000;

/// Per-file provenance counters.
#[derive(Clone, Debug)]
pub struct FileMeta {
    /// File name.
    pub name: String,
    /// Number of data rows.
    pub rows: i64,
    /// Number of distinct `transact_time` values.
    pub distinct_instants: i64,
    /// First `transact_time`, in milliseconds.
    pub first_transact_time_ms: i64,
    /// Last `transact_time`, in milliseconds.
    pub last_transact_time_ms: i64,
    /// Prices that were not a multiple of the tick size (floored).
    pub off_grid_prices: i64,
    /// Quantities that were not a multiple of the lot size (floored).
    pub off_grid_quantities: i64,
    /// Gaps in the aggregate trade id sequence.
    pub agg_id_gaps: i64,
    /// Rows that were not in `(transact_time, agg_trade_id)` order in the file.
    pub out_of_order_rows: i64,
    /// Whether the CSV started with a header line.
    pub had_header: bool,
    /// Gaps longer than 5 s between consecutive instants.
    pub gaps_over_5s: i64,
    /// Longest gap between consecutive instants, in milliseconds.
    pub max_gap_ms: i64,
}

#[derive(Clone, Debug)]
/// A verified input file.
pub struct ReplayFileInfo {
    /// File name.
    pub name: String,
    /// Full path.
    pub path: PathBuf,
    /// Hex sha256 of the file (equal to the configured one).
    pub sha256: String,
}

/// Collapsed trade series: one entry per distinct `transact_time` (strictly increasing).
#[derive(Clone, Debug)]
pub struct ReplayTape {
    /// Instants, in nanoseconds since the epoch.
    pub t_ns: Arc<[i64]>,
    /// Last price at each instant, in ticks.
    pub price_ticks: Arc<[i64]>,
    /// Total quantity traded at each instant, in lots.
    pub qty_lots: Arc<[i64]>,
    /// Number of aggregate trades collapsed into each instant.
    pub count: Arc<[i64]>,
    /// Sign of the last aggressor at each instant (+1 buyer, -1 seller).
    pub last_sign: Arc<[i8]>,
    /// Start of the time range covered by the input files.
    pub coverage_start_ns: i64,
    /// End (exclusive) of the time range covered by the input files.
    pub coverage_end_ns: i64,
    /// End of the kept range when the tape was cropped.
    pub keep_end_ns: Option<i64>,
    /// Per-file counters.
    pub meta: Vec<FileMeta>,
    /// The verified input files.
    pub infos: Vec<ReplayFileInfo>,
}

impl ReplayTape {
    /// End of the range over which the tape defines a value.
    pub fn value_end_ns(&self) -> i64 {
        match self.keep_end_ns {
            None => self.coverage_end_ns,
            Some(k) => k.min(self.coverage_end_ns),
        }
    }

    /// `max{i : t_ns[i] <= query}`.
    pub fn value_index(&self, query_ns: i64) -> Option<usize> {
        let p = self.t_ns.partition_point(|&x| x <= query_ns);
        p.checked_sub(1)
    }
}

/// Directory with the replay zips: `explicit` (the `--replay-dir` option) if given, else `$MARKETLAB_REPLAY_DIR`
/// if set and non-empty, else [`DEFAULT_REPLAY_DIR`].
pub fn resolve_replay_dir(explicit: Option<&Path>) -> PathBuf {
    let dir = match (explicit, std::env::var(REPLAY_DIR_ENV)) {
        (Some(p), _) => p.to_path_buf(),
        (None, Ok(v)) if !v.is_empty() => PathBuf::from(v),
        _ => PathBuf::from(DEFAULT_REPLAY_DIR),
    };
    std::fs::canonicalize(&dir).unwrap_or(dir)
}

/// Hex sha256 of a file.
///
/// # Errors
/// Fails on an I/O error.
pub fn sha256_file(path: &Path) -> Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Checks that every `(name, sha256)` file exists in `dir`, has the configured digest and, when a
/// `.CHECKSUM` sidecar is present, agrees with it.
///
/// # Errors
/// Fails if a file is missing, a digest differs or a sidecar is malformed.
pub fn verify_inputs(dir: &Path, files: &[(String, String)]) -> Result<Vec<ReplayFileInfo>> {
    let mut out = Vec::new();
    for (name, expected) in files {
        let path = dir.join(name);
        if !path.is_file() {
            bail!(
                "{name}: file not found in {} (use --replay-dir data/synthetic-perp for the bundled synthetic file, or scripts/download_aggtrades.sh)",
                dir.display()
            );
        }
        if !is_hex64(expected) {
            bail!("{name}: configured sha256 is not 64 lowercase hex digits");
        }
        let actual = sha256_file(&path)?;
        if &actual != expected {
            bail!("{name}: sha256 {actual} != configured {expected}");
        }
        let sidecar = dir.join(format!("{name}.CHECKSUM"));
        if sidecar.is_file() {
            let text = std::fs::read_to_string(&sidecar)?;
            let parts: Vec<&str> = text.split_whitespace().collect();
            if parts.len() != 2 || parts[1].trim_start_matches('*') != name {
                bail!("{name}: malformed or mismatched .CHECKSUM file");
            }
            if parts[0].to_lowercase() != actual {
                bail!("{name}: sha256 {actual} != .CHECKSUM {}", parts[0]);
            }
        }
        out.push(ReplayFileInfo {
            name: name.clone(),
            path,
            sha256: actual,
        });
    }
    Ok(out)
}

/// `floor(text / (num/den)) * 2 + (1 if inexact)` from decimal text, integers only.
fn fast_scaled(text: &str, num: i128, den: i128, what: &str) -> Result<i64> {
    let (whole, frac) = match text.split_once('.') {
        Some((w, f)) => (w, Some(f)),
        None => (text, None),
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || frac.is_some_and(|f| !digits(f)) {
        bail!("invalid {what} text {text:?}");
    }
    let frac = frac.unwrap_or("");
    let joined = format!("{whole}{frac}");
    let n: i128 = joined.parse().map_err(|_| anyhow!("invalid {what} text {text:?}"))?;
    let d: i128 = 10i128
        .checked_pow(frac.len() as u32)
        .ok_or_else(|| anyhow!("{what} text too long"))?;
    let (q, r) = ((n * den).div_euclid(d * num), (n * den).rem_euclid(d * num));
    Ok(i64::try_from(q * 2 + i128::from(r != 0))?)
}

/// Days since 1970-01-01 of `YYYY-MM-DD` (validated).
fn parse_day(file_name: &str, symbol: &str) -> Result<i64> {
    let bad = || anyhow!("{file_name}: not named {symbol}-aggTrades-YYYY-MM-DD.zip");
    let rest = file_name
        .strip_prefix(symbol)
        .and_then(|r| r.strip_prefix("-aggTrades-"))
        .ok_or_else(bad)?;
    let day = rest.strip_suffix(".zip").ok_or_else(bad)?;
    let b = day.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit())
    {
        return Err(bad());
    }
    let (y, m, d): (i64, i64, i64) = (day[0..4].parse()?, day[5..7].parse()?, day[8..10].parse()?);
    if !(1..=12).contains(&m) || d < 1 {
        bail!("{file_name}: invalid date");
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let dim = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => 28 + i64::from(leap),
    };
    if d > dim {
        bail!("{file_name}: invalid date");
    }
    Ok(marketlab_config::model::days_from_civil(y, m, d))
}

struct FileRows {
    ids: Vec<i64>,
    times: Vec<i64>,
    price_codes: Vec<i64>,
    qty_codes: Vec<i64>,
    sign: Vec<i8>,
    had_header: bool,
}

fn read_file(
    path: &Path,
    symbol: &str,
    day: i64,
    price_ratio: (i128, i128),
    qty_ratio: (i128, i128),
) -> Result<FileRows> {
    let fname = path.file_name().and_then(|s| s.to_str()).unwrap_or("?").to_string();
    // member name needs the ISO date: take it from the file name (already validated)
    let iso = fname
        .strip_suffix(".zip")
        .and_then(|s| s.get(s.len().saturating_sub(10)..))
        .unwrap_or("")
        .to_string();
    let member = format!("{symbol}-aggTrades-{iso}.csv");
    let _ = day;
    let file = std::fs::File::open(path).with_context(|| format!("{fname}: cannot open zip"))?;
    let mut zf = zip::ZipArchive::new(BufReader::new(file)).map_err(|e| anyhow!("{fname}: cannot open zip: {e}"))?;
    let names: Vec<String> = (0..zf.len())
        .filter_map(|i| zf.by_index(i).ok().map(|f| f.name().to_string()))
        .filter(|n| !n.ends_with('/'))
        .collect();
    if names != [member.clone()] {
        bail!("{fname}: expected exactly one member {member}, got {names:?}");
    }
    let raw = zf
        .by_name(&member)
        .map_err(|e| anyhow!("{fname}: unreadable content: {e}"))?;
    let mut reader = BufReader::with_capacity(1 << 16, raw);
    let mut rows = FileRows {
        ids: vec![],
        times: vec![],
        price_codes: vec![],
        qty_codes: vec![],
        sign: vec![],
        had_header: false,
    };
    let mut pcache: std::collections::HashMap<Box<str>, i64> = Default::default();
    let mut qcache: std::collections::HashMap<Box<str>, i64> = Default::default();
    let mut first = true;
    // one reused line buffer (same lines and checks as `BufRead::lines`)
    let mut buf: Vec<u8> = Vec::with_capacity(256);
    loop {
        buf.clear();
        let n = reader
            .read_until(b'\n', &mut buf)
            .map_err(|e| anyhow!("{fname}: unreadable content: {e}"))?;
        if n == 0 {
            break;
        }
        if !buf.is_ascii() {
            if std::str::from_utf8(&buf).is_err() {
                bail!("{fname}: unreadable content: stream did not contain valid UTF-8");
            }
            bail!("{fname}: unreadable content: non-ASCII data");
        }
        let line = std::str::from_utf8(&buf).expect("ASCII").trim();
        if line.is_empty() {
            continue;
        }
        let mut f = [""; 7];
        let mut ncols = 0usize;
        for part in line.split(',') {
            if ncols < 7 {
                f[ncols] = part;
            }
            ncols += 1;
        }
        if first {
            first = false;
            if !f[0].bytes().all(|b| b.is_ascii_digit()) || f[0].is_empty() {
                if line != COLUMNS {
                    bail!("{fname}: unexpected header {line:?}");
                }
                rows.had_header = true;
                continue;
            }
        }
        if ncols != 7 {
            bail!("{fname}: row with {ncols} columns: {line:?}");
        }
        let pc = match pcache.get(f[1]) {
            Some(v) => *v,
            None => {
                let v = fast_scaled(f[1], price_ratio.0, price_ratio.1, "price")?;
                pcache.insert(f[1].into(), v);
                v
            }
        };
        let qc = match qcache.get(f[2]) {
            Some(v) => *v,
            None => {
                let v = fast_scaled(f[2], qty_ratio.0, qty_ratio.1, "quantity")?;
                qcache.insert(f[2].into(), v);
                v
            }
        };
        let s = match f[6] {
            "false" => 1i8,
            "true" => -1i8,
            m => bail!("{fname}: bad is_buyer_maker {m:?}"),
        };
        let num = |what: &str, t: &str| -> Result<i64> {
            if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit()) {
                bail!("{fname}: invalid {what} text {t:?}");
            }
            t.parse::<i64>()
                .map_err(|_| anyhow!("{fname}: invalid {what} text {t:?}"))
        };
        rows.ids.push(num("agg_trade_id", f[0])?);
        rows.times.push(num("transact_time", f[5])?);
        rows.price_codes.push(pc);
        rows.qty_codes.push(qc);
        rows.sign.push(s);
    }
    Ok(rows)
}

fn gap_counters(times: &[i64]) -> (i64, i64) {
    let mut u: Vec<i64> = times.to_vec();
    u.sort_unstable();
    u.dedup();
    let mut over = 0;
    let mut max = 0;
    for w in u.windows(2) {
        let d = w[1] - w[0];
        if d > 5000 {
            over += 1;
        }
        max = max.max(d);
    }
    (over, max)
}

/// Loads consecutive daily zips into the tape, keeping `keep_from_ns <= t < keep_to_ns`.
///
/// # Errors
/// Fails if the files are not consecutive days of `symbol`, a row is malformed or the data are
/// inconsistent.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn load_aggtrades(
    infos: &[ReplayFileInfo],
    symbol: &str,
    tick_size: &Decimal,
    lot_size: &Decimal,
    keep_from_ns: i64,
    keep_to_ns: i64,
) -> Result<ReplayTape> {
    if infos.is_empty() {
        bail!("no aggTrades files given");
    }
    let mut ratios = Vec::new();
    for size in [tick_size, lot_size] {
        let r = size.to_ratio()?;
        if r.num <= 0 {
            bail!("tick_size and lot_size must be positive");
        }
        ratios.push((r.num, r.den));
    }
    let mut days = Vec::new();
    for i in infos {
        days.push(parse_day(&i.name, symbol)?);
    }
    for w in days.windows(2) {
        if w[1] != w[0] + 1 {
            bail!("files are not consecutive days");
        }
    }
    let mut metas = Vec::new();
    let (mut ids, mut times, mut pc, mut qc, mut sg) = (vec![], vec![], vec![], vec![], vec![]);
    for (info, &day) in infos.iter().zip(&days) {
        let fr = read_file(&info.path, symbol, day, ratios[0], ratios[1])?;
        let n = fr.ids.len();
        if n == 0 {
            bail!("{}: no data rows", info.name);
        }
        let day_start = day * MS_PER_DAY;
        let (mn, mx) = (*fr.times.iter().min().unwrap(), *fr.times.iter().max().unwrap());
        for (what, v) in [("first", mn), ("last", mx)] {
            if !(day_start..day_start + MS_PER_DAY).contains(&v) {
                bail!("{}: {what} transact_time {v} ms is outside its UTC day", info.name);
            }
        }
        let (gaps, max_gap) = gap_counters(&fr.times);
        let mut distinct = fr.times.clone();
        distinct.sort_unstable();
        distinct.dedup();
        let mut ooo = 0;
        for k in 1..n {
            let (dt, di) = (fr.times[k] - fr.times[k - 1], fr.ids[k] - fr.ids[k - 1]);
            if dt < 0 || (dt == 0 && di < 0) {
                ooo += 1;
            }
        }
        metas.push(FileMeta {
            name: info.name.clone(),
            rows: n as i64,
            distinct_instants: distinct.len() as i64,
            first_transact_time_ms: mn,
            last_transact_time_ms: mx,
            off_grid_prices: fr.price_codes.iter().filter(|c| *c & 1 == 1).count() as i64,
            off_grid_quantities: fr.qty_codes.iter().filter(|c| *c & 1 == 1).count() as i64,
            agg_id_gaps: fr.ids.windows(2).filter(|w| w[1] - w[0] != 1).count() as i64,
            out_of_order_rows: ooo,
            had_header: fr.had_header,
            gaps_over_5s: gaps,
            max_gap_ms: max_gap,
        });
        ids.extend(fr.ids);
        times.extend(fr.times);
        pc.extend(fr.price_codes);
        qc.extend(fr.qty_codes);
        sg.extend(fr.sign);
    }
    if pc.iter().map(|c| c >> 1).min().unwrap() <= 0 {
        bail!("a price is not at least one tick");
    }
    let mut order: Vec<usize> = (0..times.len()).collect();
    order.sort_by_key(|&i| (times[i], ids[i])); // stable, like np.lexsort
    let (mut t_all, mut p_all, mut q_all, mut c_all, mut s_all) = (vec![], vec![], vec![], vec![], vec![]);
    let mut k = 0;
    while k < order.len() {
        let t = times[order[k]];
        let mut e = k;
        let mut qsum = 0i64;
        while e < order.len() && times[order[e]] == t {
            qsum += qc[order[e]] >> 1;
            e += 1;
        }
        let last = order[e - 1];
        t_all.push(t * NS_PER_MS);
        p_all.push(pc[last] >> 1);
        q_all.push(qsum);
        c_all.push((e - k) as i64);
        s_all.push(sg[last]);
        k = e;
    }
    let lo = t_all.partition_point(|&x| x < keep_from_ns);
    let hi = t_all.partition_point(|&x| x < keep_to_ns).max(lo);
    let start_ms = days[0] * MS_PER_DAY;
    Ok(ReplayTape {
        t_ns: t_all[lo..hi].into(),
        price_ticks: p_all[lo..hi].into(),
        qty_lots: q_all[lo..hi].into(),
        count: c_all[lo..hi].into(),
        last_sign: s_all[lo..hi].into(),
        coverage_start_ns: start_ms * NS_PER_MS,
        coverage_end_ns: (start_ms + days.len() as i64 * MS_PER_DAY) * NS_PER_MS,
        keep_end_ns: Some(keep_to_ns),
        meta: metas,
        infos: infos.to_vec(),
    })
}

/// Verifies the configured files, loads them cropped to `[window_start - 1 h, window_start +
/// duration)` and checks coverage, the existence of V(0) and that no gap exceeds 60 s.
///
/// # Errors
/// Fails if verification fails, the range is not covered, V(0) is undefined or a gap is too long.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn load_replay_tape(
    replay: &ReplayConfig,
    tick: &Decimal,
    step: &Decimal,
    duration_ns: i64,
    replay_dir: Option<&Path>,
) -> Result<ReplayTape> {
    let window_start_ns = replay.window_start_ns();
    let files: Vec<(String, String)> = replay
        .files
        .iter()
        .map(|f| (f.name.clone(), f.sha256.clone()))
        .collect();
    let infos = verify_inputs(&resolve_replay_dir(replay_dir), &files)?;
    let start_ns = window_start_ns - REPLAY_LOOKBACK_NS;
    let end_ns = window_start_ns + duration_ns;
    let tape = load_aggtrades(&infos, &replay.symbol, tick, step, start_ns, end_ns)?;
    if start_ns < tape.coverage_start_ns || end_ns > tape.coverage_end_ns {
        bail!(
            "requested [{start_ns}, {end_ns}) ns is not covered by the files [{}, {})",
            tape.coverage_start_ns,
            tape.coverage_end_ns
        );
    }
    if tape.t_ns.is_empty() || tape.t_ns[0] > window_start_ns {
        bail!("no kept instant at or before the window start {window_start_ns} ns (V(0) undefined)");
    }
    let tail = end_ns - *tape.t_ns.last().unwrap();
    if tail > MAX_KEPT_GAP_NS {
        bail!(
            "gap of {} ms between the last kept instant and the end {end_ns} ns exceeds 60 s",
            tail / 1_000_000
        );
    }
    for (k, w) in tape.t_ns.windows(2).enumerate() {
        if w[1] - w[0] > MAX_KEPT_GAP_NS {
            bail!(
                "gap of {} ms between consecutive instants at {} ns exceeds 60 s inside [{start_ns}, {end_ns}) ns",
                (w[1] - w[0]) / 1_000_000,
                tape.t_ns[k]
            );
        }
    }
    Ok(tape)
}

/// The manifest provenance of the replay (input files, counters, coverage, price anchor).
///
/// # Errors
/// Fails if V(0) does not exist.
pub fn replay_manifest(
    tape: &ReplayTape,
    replay: &ReplayConfig,
    start_price_ticks: i64,
    load_wall_s: f64,
) -> Result<Map<String, Value>> {
    let window_start_ns = replay.window_start_ns();
    let j = tape
        .value_index(window_start_ns)
        .ok_or_else(|| anyhow!("V(0) does not exist"))?;
    if window_start_ns >= tape.value_end_ns() {
        bail!("V(0) does not exist: window start beyond the covered range");
    }
    let v0 = tape.price_ticks[j] - replay.base_ticks;
    let gap = start_price_ticks - v0;
    let inputs: Vec<Value> = tape
        .infos
        .iter()
        .zip(&tape.meta)
        .map(|(info, m)| {
            json!({
                "name": info.name,
                "path": std::fs::canonicalize(&info.path).unwrap_or_else(|_| info.path.clone()).to_string_lossy(),
                "sha256": info.sha256,
                "rows": m.rows,
                "distinct_instants": m.distinct_instants,
                "first_transact_time_ms": m.first_transact_time_ms,
                "last_transact_time_ms": m.last_transact_time_ms,
                "off_grid_prices": m.off_grid_prices,
                "off_grid_quantities": m.off_grid_quantities,
                "agg_id_gaps": m.agg_id_gaps,
                "out_of_order_rows": m.out_of_order_rows,
                "gaps_over_5s": m.gaps_over_5s,
                "max_gap_ms": m.max_gap_ms,
                "had_header": m.had_header,
            })
        })
        .collect();
    let mut out = Map::new();
    out.insert("replay_inputs".into(), Value::Array(inputs));
    out.insert("window_start".into(), json!(replay.window_start));
    out.insert("base_ticks".into(), json!(replay.base_ticks));
    out.insert("v0_ticks".into(), json!(v0));
    out.insert("start_gap_ticks".into(), json!(gap));
    out.insert(
        "start_gap_bps".into(),
        json!(gap as f64 * 10_000.0 / start_price_ticks as f64),
    );
    out.insert("replay_load_wall_s".into(), json!(load_wall_s));
    out.insert("replay_instants_kept".into(), json!(tape.t_ns.len()));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scaled_floor_and_off_grid_flag() {
        // tick 0.01 = 1/100
        assert_eq!(fast_scaled("86616.50", 1, 100, "price").unwrap(), 8_661_650 * 2);
        assert_eq!(fast_scaled("86616.505", 1, 100, "price").unwrap(), 8_661_650 * 2 + 1);
        assert_eq!(fast_scaled("3", 1, 100000, "quantity").unwrap(), 300_000 * 2);
        assert!(fast_scaled("1.", 1, 100, "price").is_err());
        assert!(fast_scaled("-1", 1, 100, "price").is_err());
    }

    #[test]
    fn day_parsing() {
        assert_eq!(parse_day("BTCUSDT-aggTrades-1970-01-02.zip", "BTCUSDT").unwrap(), 1);
        assert!(parse_day("BTCUSDT-aggTrades-2026-02-30.zip", "BTCUSDT").is_err());
        assert!(parse_day("ETHUSDT-aggTrades-2026-02-01.zip", "BTCUSDT").is_err());
    }
}
