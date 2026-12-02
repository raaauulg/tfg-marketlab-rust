//! The seal guard: the one place that decides whether an input may be read.
//!
//! Part of the data is sealed for the held-out evaluation of a later model version, and some
//! directories of the machine must never be touched. Every input of a session (configuration, sidecar,
//! replay directory, every file a configuration refers to) and every window goes through this module
//! before anything is opened:
//!
//! * only the symbol `BTCUSDT`, and nothing that names an `ETH` market;
//! * a window must end at or before [`SEAL_END`] (2026-11-08T00:00Z);
//! * a daily file (`<SYMBOL>-aggTrades-YYYY-MM-DD.zip`, or any name with a date in it) must be dated at
//!   or before [`LAST_DAY`] (2026-11-07);
//! * a path must lie inside one of the allowed roots once every `..` and symbolic link is resolved;
//! * a path inside [`FORBIDDEN`] is refused before it is ever looked at: links are resolved by reading
//!   the links themselves, never by asking the file system about their targets.

use anyhow::{bail, ensure, Context, Result};
use marketlab_live::config::{effective_config_value, resolve_path};
use marketlab_live::WorldSpec;
use serde_json::Value;
use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf};

/// The only symbol that may be simulated or read.
pub const SYMBOL: &str = "BTCUSDT";
/// Last day (inclusive) of the open data, as `(year, month, day)`.
pub const LAST_DAY: (i64, u32, u32) = (2026, 11, 7);
/// Directories that are never read, not even to resolve a link.
pub const FORBIDDEN: [&str; 2] = ["/data/capturer", "/data/pack"];

/// Days since 1970-01-01 of a civil date (proleptic Gregorian calendar).
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (i64::from(m) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// End of the open data: 2026-11-08T00:00Z in epoch nanoseconds.
pub const SEAL_END: i64 = 1_794_096_000 * 1_000_000_000;

/// `YYYY-MM-DDTHH:MM:SSZ` in epoch nanoseconds.
///
/// # Errors
/// Fails if the text is not in that form.
pub fn parse_utc(text: &str) -> Result<i64> {
    let b = text.as_bytes();
    let ok = b.len() == 20
        && b[4] == b'-'
        && b[7] == b'-'
        && b[10] == b'T'
        && b[13] == b':'
        && b[16] == b':'
        && b[19] == b'Z';
    ensure!(ok, "{text:?} is not a UTC instant YYYY-MM-DDTHH:MM:SSZ");
    let num = |r: std::ops::Range<usize>| -> Result<i64> {
        text[r.clone()]
            .parse::<i64>()
            .with_context(|| format!("{text:?}: bad digits at {r:?}"))
    };
    let (y, mo, d, h, mi, s) = (
        num(0..4)?,
        num(5..7)?,
        num(8..10)?,
        num(11..13)?,
        num(14..16)?,
        num(17..19)?,
    );
    ensure!(
        (1..=12).contains(&mo) && (1..=31).contains(&d) && h < 24 && mi < 60 && s < 60,
        "{text:?} is not a valid instant"
    );
    let days = days_from_civil(y, mo as u32, d as u32);
    Ok(((days * 24 + h) * 60 + mi) * 60_000_000_000 + s * 1_000_000_000)
}

/// Every date written in `text` as `YYYY-MM-DD` or `YYYYMMDD` (years 2000-2099).
pub fn dates_in(text: &str) -> Vec<(i64, u32, u32)> {
    let b = text.as_bytes();
    let digit = |i: usize| b.get(i).is_some_and(u8::is_ascii_digit);
    let num = |r: std::ops::Range<usize>| text[r].parse::<u32>().unwrap_or(0);
    let mut out = Vec::new();
    let mut i = 0;
    while i + 8 <= b.len() {
        let starts = b[i] == b'2' && b[i + 1] == b'0' && (i == 0 || !b[i - 1].is_ascii_digit());
        if starts && (0..4).all(|k| digit(i + k)) {
            let dashed = b.get(i + 4) == Some(&b'-')
                && digit(i + 5)
                && digit(i + 6)
                && b.get(i + 7) == Some(&b'-')
                && digit(i + 8)
                && digit(i + 9);
            let compact = (4..8).all(|k| digit(i + k)) && !digit(i + 8);
            let (m, d) = if dashed {
                (num(i + 5..i + 7), num(i + 8..i + 10))
            } else if compact {
                (num(i + 4..i + 6), num(i + 6..i + 8))
            } else {
                (0, 0)
            };
            if (1..=12).contains(&m) && (1..=31).contains(&d) {
                out.push((i64::from(num(i..i + 4)), m, d));
                i += 8;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn names_another_market(text: &str) -> bool {
    let up = text.to_ascii_uppercase();
    if up.contains("ETHUSD") || up.contains("ETHBTC") {
        return true;
    }
    up.split(|c: char| !c.is_ascii_alphanumeric()).any(|w| w == "ETH")
}

/// Refuses a symbol other than [`SYMBOL`].
///
/// # Errors
/// Fails for any other symbol.
pub fn check_symbol(symbol: &str) -> Result<()> {
    ensure!(
        symbol == SYMBOL,
        "symbol {symbol:?} is not allowed: only {SYMBOL} may be used"
    );
    Ok(())
}

/// Refuses a window that ends after [`SEAL_END`].
///
/// # Errors
/// Fails if the window ends after the seal or has a negative length.
pub fn check_window(start_ns: i64, duration_ns: i64) -> Result<()> {
    ensure!(duration_ns >= 0, "a window has a non-negative length");
    let end = start_ns.checked_add(duration_ns).context("window end overflows")?;
    ensure!(
        end <= SEAL_END,
        "the window ends after 2026-11-08T00:00Z ({} s past it): sealed data",
        (end - SEAL_END) / 1_000_000_000
    );
    Ok(())
}

/// Refuses a file name that names another market or a date after [`LAST_DAY`]. A daily trade file
/// must be `BTCUSDT-aggTrades-YYYY-MM-DD.zip`.
///
/// # Errors
/// Fails if the name is refused.
pub fn check_name(name: &str) -> Result<()> {
    ensure!(
        !names_another_market(name),
        "{name:?} names a market other than {SYMBOL}"
    );
    if let Some(stem) = name.strip_suffix(".zip") {
        if let Some((sym, _)) = stem.split_once("-aggTrades-") {
            check_symbol(sym)?;
        }
    }
    let last = days_from_civil(LAST_DAY.0, LAST_DAY.1, LAST_DAY.2);
    for (y, m, d) in dates_in(name) {
        ensure!(
            days_from_civil(y, m, d) <= last,
            "{name:?} is dated {y:04}-{m:02}-{d:02}, after 2026-11-07: sealed data"
        );
    }
    Ok(())
}

fn forbidden(p: &Path) -> Result<()> {
    for f in FORBIDDEN {
        ensure!(
            !p.starts_with(f),
            "{} lies inside {f}, which is never read",
            p.display()
        );
    }
    Ok(())
}

/// One component of a path being resolved.
enum Part {
    Root,
    Parent,
    Name(std::ffi::OsString),
}

fn parts(p: &Path) -> VecDeque<Part> {
    p.components()
        .filter_map(|c| match c {
            Component::RootDir | Component::Prefix(_) => Some(Part::Root),
            Component::CurDir => None,
            Component::ParentDir => Some(Part::Parent),
            Component::Normal(n) => Some(Part::Name(n.to_os_string())),
        })
        .collect()
}

/// Resolves `path` to an absolute path without `.`, `..` or symbolic links. Each link is read with
/// `read_link` (which never follows it); a prefix inside [`FORBIDDEN`] is refused before it is looked
/// at. Components that do not exist are kept as written.
///
/// # Errors
/// Fails if the path enters a forbidden directory, has too many links, or a link cannot be read.
pub fn resolve(path: &Path) -> Result<PathBuf> {
    let abs = std::path::absolute(path).with_context(|| format!("making {} absolute", path.display()))?;
    let mut todo = parts(&abs);
    let mut out = PathBuf::from("/");
    let mut hops = 0;
    while let Some(part) = todo.pop_front() {
        match part {
            Part::Root => out = PathBuf::from("/"),
            Part::Parent => {
                out.pop();
            }
            Part::Name(n) => {
                out.push(n);
                forbidden(&out)?;
                let is_link = std::fs::symlink_metadata(&out).is_ok_and(|m| m.file_type().is_symlink());
                if is_link {
                    hops += 1;
                    ensure!(hops <= 40, "{}: too many symbolic links", path.display());
                    let target = std::fs::read_link(&out).with_context(|| format!("reading link {}", out.display()))?;
                    out.pop();
                    // a relative target continues from the directory of the link, an absolute one from the root
                    let mut next = parts(&target);
                    next.extend(todo.drain(..));
                    todo = next;
                }
            }
        }
    }
    forbidden(&out)?;
    Ok(out)
}

/// The guard of a server: the allowed roots, resolved.
#[derive(Clone, Debug)]
pub struct Guard {
    roots: Vec<PathBuf>,
}

/// The inputs of a world that passed the guard.
#[derive(Clone, Debug, Default)]
pub struct CheckedInputs {
    /// Every file the world will read (configuration, sidecar, referenced files, replay files).
    pub files: Vec<PathBuf>,
    /// Start of the replayed window in epoch nanoseconds, if any.
    pub window_start_ns: Option<i64>,
}

impl Guard {
    /// A guard that allows the given roots (each resolved; a root inside [`FORBIDDEN`] is dropped).
    pub fn new(roots: impl IntoIterator<Item = PathBuf>) -> Guard {
        let mut out: Vec<PathBuf> = roots.into_iter().filter_map(|r| resolve(&r).ok()).collect();
        out.sort();
        out.dedup();
        Guard { roots: out }
    }

    /// The allowed roots.
    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// Resolves `path` and refuses it unless it lies inside an allowed root and its name passes
    /// [`check_name`].
    ///
    /// # Errors
    /// Fails if the path is refused.
    pub fn check_path(&self, path: &Path) -> Result<PathBuf> {
        let p = resolve(path)?;
        ensure!(
            self.roots.iter().any(|r| p.starts_with(r)),
            "{} is outside the allowed data roots",
            p.display()
        );
        for c in p.components() {
            if let Component::Normal(n) = c {
                check_name(&n.to_string_lossy())?;
            }
        }
        Ok(p)
    }

    /// Checks every input of a world before it is built: the configuration file and its sidecar, the
    /// replay directory, the symbol, the window, the files of the replayed perpetual and every file the
    /// configuration refers to. Only the configuration itself is read.
    ///
    /// # Errors
    /// Fails, naming the input, if anything is refused.
    pub fn check_spec(&self, spec: &WorldSpec) -> Result<CheckedInputs> {
        let mut inputs = CheckedInputs::default();
        let config = self
            .check_path(&resolve_path(spec, &spec.base_config)?)
            .context("configuration")?;
        inputs.files.push(config);
        if let Some(s) = &spec.base_sidecar {
            inputs
                .files
                .push(self.check_path(&resolve_path(spec, s)?).context("sidecar")?);
        }
        let replay_dir = match &spec.replay_dir {
            Some(d) => Some(self.check_path(&resolve_path(spec, d)?).context("replay directory")?),
            None => None,
        };
        let value = effective_config_value(spec)?;
        let symbol = value["run"]["symbol"].as_str().unwrap_or(SYMBOL);
        check_symbol(symbol).context("run.symbol")?;
        if let Some(sc) = value["run"]["symbol_config"].as_str() {
            inputs
                .files
                .push(self.check_path(Path::new(sc)).context("run.symbol_config")?);
        }
        let mut refs = Vec::new();
        collect_file_refs(&value["population"], &mut refs);
        for r in refs {
            inputs
                .files
                .push(self.check_path(Path::new(&r)).with_context(|| format!("file {r}"))?);
        }
        let replay = &value["fundamental"]["replay"];
        if value["fundamental"]["process"].as_str() == Some("replay") || replay.is_object() {
            if let Some(sym) = replay["symbol"].as_str() {
                check_symbol(sym).context("fundamental.replay.symbol")?;
            }
            let start = replay["window_start"]
                .as_str()
                .context("fundamental.replay.window_start is missing")?;
            let start_ns = parse_utc(start)?;
            check_window(start_ns, spec.duration_ns)?;
            inputs.window_start_ns = Some(start_ns);
            let dir = replay_dir.context("a replayed perpetual needs a replay directory")?;
            for f in replay["files"].as_array().into_iter().flatten() {
                let name = f["name"].as_str().context("a replay file without a name")?;
                ensure!(
                    !name.contains('/') && !name.contains('\\') && name != ".." && name != ".",
                    "replay file {name:?} is not a plain file name"
                );
                check_name(name)?;
                inputs.files.push(self.check_path(&dir.join(name))?);
            }
        }
        Ok(inputs)
    }
}

fn collect_file_refs(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(m) => {
            if let (Some(Value::String(p)), Some(Value::String(_))) = (m.get("path"), m.get("sha256")) {
                out.push(p.clone());
            }
            for (_, c) in m {
                collect_file_refs(c, out);
            }
        }
        Value::Array(a) => a.iter().for_each(|c| collect_file_refs(c, out)),
        _ => {}
    }
}

/// Refuses a whole spec with a short reason (for the API).
///
/// # Errors
/// See [`Guard::check_spec`].
pub fn refuse_unless(guard: &Guard, spec: &WorldSpec) -> Result<CheckedInputs> {
    match guard.check_spec(spec) {
        Ok(i) => Ok(i),
        Err(e) => bail!("refused by the seal guard: {e:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_seal_instant_is_right() {
        assert_eq!(parse_utc("2026-11-08T00:00:00Z").unwrap(), SEAL_END);
        assert_eq!(parse_utc("1970-01-01T00:00:00Z").unwrap(), 0);
        assert_eq!(
            parse_utc("2026-09-21T12:00:00Z").unwrap(),
            SEAL_END - (47 * 86_400 + 12 * 3_600) * 1_000_000_000
        );
        assert!(parse_utc("2026-09-21 12:00:00Z").is_err());
    }

    #[test]
    fn windows_and_names_are_refused_after_the_seal() {
        let day = 86_400 * 1_000_000_000i64;
        assert!(check_window(SEAL_END - 6 * 3_600 * 1_000_000_000, 6 * 3_600 * 1_000_000_000).is_ok());
        assert!(check_window(SEAL_END - 6 * 3_600 * 1_000_000_000, 6 * 3_600 * 1_000_000_000 + 1).is_err());
        assert!(check_window(SEAL_END + day, 0).is_err());
        assert!(check_name("BTCUSDT-aggTrades-2026-11-07.zip").is_ok());
        assert!(check_name("BTCUSDT-aggTrades-2026-11-08.zip").is_err());
        assert!(check_name("ETHUSDT-aggTrades-2026-10-01.zip").is_err());
        assert!(check_name("XRPUSDT-aggTrades-2026-10-01.zip").is_err());
        assert!(check_name("20261107T18Z.json").is_ok());
        assert!(check_name("cfg_20261108T00Z.yaml").is_err());
        assert!(check_name("eth-tape.npz").is_err());
        assert!(check_name("method.json").is_ok());
        assert!(check_symbol("ETHUSDT").is_err());
        assert!(check_symbol("btcusdt").is_err());
        assert_eq!(dates_in("a-2026-09-21.zip"), vec![(2026, 9, 21)]);
        assert_eq!(dates_in("x123456789"), vec![]);
    }

    #[test]
    fn paths_cannot_escape_the_roots() {
        let tmp = std::env::temp_dir().join(format!("mldash-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let root = tmp.join("root");
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/ok.yaml"), "x").unwrap();
        std::fs::create_dir_all(tmp.join("outside")).unwrap();
        std::fs::write(tmp.join("outside/secret.yaml"), "x").unwrap();
        let guard = Guard::new([root.clone()]);
        assert!(guard.check_path(&root.join("sub/ok.yaml")).is_ok());
        // `..` out of the root
        assert!(guard.check_path(&root.join("sub/../../outside/secret.yaml")).is_err());
        // a link inside the root that points outside
        std::os::unix::fs::symlink(tmp.join("outside"), root.join("escape")).unwrap();
        assert!(guard.check_path(&root.join("escape/secret.yaml")).is_err());
        // a relative link that stays inside is fine
        std::os::unix::fs::symlink("sub", root.join("alias")).unwrap();
        assert_eq!(
            guard.check_path(&root.join("alias/ok.yaml")).unwrap(),
            resolve(&root.join("sub/ok.yaml")).unwrap()
        );
        // a link into a forbidden directory is refused without being followed
        std::os::unix::fs::symlink("/data/capturer/live", root.join("cap")).unwrap();
        let e = guard.check_path(&root.join("cap/BTCUSDT.bin")).unwrap_err();
        assert!(format!("{e:#}").contains("/data/capturer"), "{e:#}");
        std::os::unix::fs::symlink("../../../../../../../data/pack", root.join("pack")).unwrap();
        assert!(guard.check_path(&root.join("pack/x")).is_err());
        assert!(guard.check_path(Path::new("/data/capturer")).is_err());
        assert!(guard.check_path(Path::new("/data/pack/../pack/a")).is_err());
        // a sealed date anywhere in the path
        std::fs::create_dir_all(root.join("2026-11-09")).unwrap();
        assert!(guard.check_path(&root.join("2026-11-09/a.json")).is_err());
        // a root inside a forbidden directory is never allowed
        assert!(Guard::new([PathBuf::from("/data/capturer")]).roots().is_empty());
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
