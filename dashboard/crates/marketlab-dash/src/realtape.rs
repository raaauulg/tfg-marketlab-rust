//! The real tapes of the study and their conversion into frames of the feed protocol.
//!
//! A tape (`<real_tapes_dir>/<token>.npz`, one per window of six hours) holds the spot order book of the
//! window as level updates labelled by step of 100 ms, the spot trades, the prints of the perpetual and the
//! touch at every step (`l1`), plus a `meta` record. Its arrays:
//!
//! | array | type | meaning |
//! |---|---|---|
//! | `bk_k` | `<i4` | step label: the book at step `k` is the result of every row labelled `<= k` |
//! | `bk_s`, `bk_p`, `bk_q` | `\|i1`, `<i8`, `<i8` | side (+1 bid, -1 ask, 0 = clear the book), price, quantity after the update (0 removes the level) |
//! | `valid` | `\|u1`, `n + 1` | 1 where the book at that step is usable |
//! | `tr_t`, `tr_p`, `tr_q`, `tr_s` | `<i8` ×3, `\|i1` | trades: time (ns since the window start, ms resolution), price, quantity, aggressor |
//! | `pp_t`, `pp_p`, `pp_s` | `<i8` ×2, `\|i1` | prints of the perpetual (one per ms, no quantity) |
//! | `l1` | `<i8`, `(n + 1, 4)` | bid, bid quantity, ask, ask quantity at every step (-1 = empty side) |
//! | `meta` | `\|u1` | JSON: `source`, `window`, `n_steps`, `step_ns`, `t0_abs_ns`, `provenance` |
//!
//! Units are those of the simulator: ticks of 0.01 USDT, lots of 1e-5 BTC, ns since the start of the window.
//! The state at step `k` holds the events stamped before `k · 100 ms`, so it is the book at the end of
//! quantum `k − 1` of the protocol: quantum `q` of a frame is step `q + 1` of the tape.
//!
//! **Seal.** A tape is opened only after [`RealTapes::path_of`] and [`check_meta`] passed: the token has the
//! form `YYYYMMDDTHHZ` and is one of the 180 windows compiled into the binary ([`crate::windows`]), the
//! window ends at or before 2026-11-08T00:00Z, the file resolves (links and `..` included) to that name
//! directly inside the canonical tape directory and through the guard of the server, and its `meta` names
//! the same window, start and step. The tapes carry no symbol: BTCUSDT follows from the directory and the
//! list of tokens.
//!
//! **Depth.** The tape keeps every level ever seen (tens of thousands, many of them stale far from the
//! touch). The converter sends a band around the touch ([`Depth::Band`]): on each side, the levels within
//! `width` ticks of an anchor that follows the best price and moves only when the best price has moved more
//! than `recentre` ticks away from it; levels entering or leaving the band are sent as rows like any other
//! change. The best levels always lie inside the band, so the touch rebuilt from the rows is the touch of
//! the tape at every quantum ([`convert`] checks it against `l1` and fails otherwise).

use crate::engine::SECOND_NS;
use crate::guard::{self, Guard};
use crate::npy::{Cursor, Npz};
use crate::refusal::{self, Refused};
use crate::wire::{self, BookRows, Frame, Refs, Trades, EMPTY_PRICE, L1, NO_GROUP};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

/// Step of the tapes, and quantum of their frames.
pub const STEP_NS: i64 = 100_000_000;
/// Length of a window.
pub const WINDOW_NS: i64 = 6 * 3_600 * SECOND_NS;
/// Price tick of BTCUSDT spot, in USDT.
pub const TICK_SIZE: f64 = 0.01;
/// Quantity lot of BTCUSDT spot, in BTC.
pub const LOT_SIZE: f64 = 1e-5;
/// Band of the book sent by default, in basis points of the price at the start of the window.
pub const DEFAULT_BAND_BP: f64 = 25.0;
/// Version of the conversion (part of the cache key of converted tapes).
pub const CONVERTER_VERSION: u32 = 1;

/// Start of the window `token` (`YYYYMMDDTHHZ`), in epoch ns.
///
/// # Errors
/// Fails if the token does not have that form.
pub fn token_start_ns(token: &str) -> Result<i64> {
    let b = token.as_bytes();
    let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
    ensure!(
        b.len() == 12 && digits(0..8) && b[8] == b'T' && digits(9..11) && b[11] == b'Z',
        "{token:?} is not a window token YYYYMMDDTHHZ"
    );
    guard::parse_utc(&format!(
        "{}-{}-{}T{}:00:00Z",
        &token[0..4],
        &token[4..6],
        &token[6..8],
        &token[9..11]
    ))
}

/// Checks a window token: its form, that it is one of the 180 windows and that the window ends at or before
/// the seal. Returns its start (epoch ns) and its campaign seed.
///
/// # Errors
/// Fails if the token is refused, with the code `sealed` (the window ends after the seal) or `unknown_window`
/// (not a token, or not one of the windows) and `data: {window}` (protocol §6.5).
pub fn check_token(token: &str) -> Result<(i64, u64)> {
    let refused = |code: &'static str, e: anyhow::Error| {
        anyhow::Error::new(Refused::new(code, format!("{e:#}"), Some(json!({"window": token}))))
    };
    let start = token_start_ns(token).map_err(|e| refused(refusal::code::UNKNOWN_WINDOW, e))?;
    guard::check_window(start, WINDOW_NS)
        .with_context(|| format!("window {token}"))
        .map_err(|e| refused(refusal::code::SEALED, e))?;
    let (seed, _) = crate::windows::lookup(token)
        .with_context(|| format!("{token} is not one of the windows of the study: it cannot be opened"))
        .map_err(|e| refused(refusal::code::UNKNOWN_WINDOW, e))?;
    Ok((start, seed))
}

/// `20260921T12Z` → `2026-09-21 12:00 UTC`.
pub fn window_label(token: &str) -> String {
    if token.len() == 12 {
        format!(
            "{}-{}-{} {}:00 UTC",
            &token[0..4],
            &token[4..6],
            &token[6..8],
            &token[9..11]
        )
    } else {
        token.to_string()
    }
}

/// The `meta` record of a tape.
#[derive(Clone, Debug)]
pub struct TapeMeta {
    /// `real`.
    pub source: String,
    /// Window token.
    pub window: String,
    /// Steps of the window (the arrays per step have `n_steps + 1` rows).
    pub n_steps: u64,
    /// Length of a step.
    pub step_ns: i64,
    /// Start of the window in epoch ns.
    pub t0_abs_ns: i64,
    /// How the book was built: start (snapshot or cold), id gaps, resyncs, invalid intervals (epoch ms).
    pub provenance: Value,
}

/// Parses the JSON of a `meta` array.
///
/// # Errors
/// Fails if a field is missing or of the wrong type.
pub fn parse_meta(bytes: &[u8]) -> Result<TapeMeta> {
    let v: Value = serde_json::from_slice(bytes).context("the meta of the tape is not JSON")?;
    let s = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .map(str::to_string)
            .with_context(|| format!("the meta of the tape has no {k:?}"))
    };
    let i = |k: &str| {
        v.get(k)
            .and_then(Value::as_i64)
            .with_context(|| format!("the meta of the tape has no integer {k:?}"))
    };
    Ok(TapeMeta {
        source: s("source")?,
        window: s("window")?,
        n_steps: u64::try_from(i("n_steps")?).context("n_steps")?,
        step_ns: i("step_ns")?,
        t0_abs_ns: i("t0_abs_ns")?,
        provenance: v.get("provenance").cloned().unwrap_or(Value::Null),
    })
}

/// Checks the `meta` of the tape of `token` (start `start_ns`): a real tape of that window, with steps of
/// 100 ms, that ends at or before the seal.
///
/// # Errors
/// Fails, naming the field, if anything does not match.
pub fn check_meta(meta: &TapeMeta, token: &str, start_ns: i64) -> Result<()> {
    ensure!(
        meta.source == "real",
        "the tape is not a real tape (source {:?})",
        meta.source
    );
    ensure!(
        meta.window == token,
        "the tape says it is window {:?}, not {token}",
        meta.window
    );
    ensure!(
        meta.t0_abs_ns == start_ns,
        "the tape starts at {} ns, not at the start of {token}",
        meta.t0_abs_ns
    );
    ensure!(
        meta.step_ns == STEP_NS,
        "the tape has steps of {} ns, not of 100 ms",
        meta.step_ns
    );
    ensure!(meta.n_steps > 0, "the tape has no step");
    let len = i64::try_from(meta.n_steps)
        .ok()
        .and_then(|n| n.checked_mul(STEP_NS))
        .context("the tape is too long")?;
    ensure!(
        len <= WINDOW_NS,
        "the tape lasts {} s, more than a window",
        len / SECOND_NS
    );
    guard::check_window(meta.t0_abs_ns, len).context("the tape")?;
    Ok(())
}

/// The directory of the real tapes, behind the seal guard.
#[derive(Clone, Debug)]
pub struct RealTapes {
    root: PathBuf,
    guard: Guard,
}

/// A tape that passed every check.
#[derive(Clone, Debug)]
pub struct Tape {
    /// Window token.
    pub token: String,
    /// The file, resolved.
    pub path: PathBuf,
    /// Its `meta`.
    pub meta: TapeMeta,
    /// Start of the window in epoch ns.
    pub start_ns: i64,
    /// The seed of the validation campaign for this window.
    pub campaign_seed: u64,
}

impl RealTapes {
    /// The tapes of `root` (the setting `real_tapes_dir`), read through `guard`.
    pub fn new(root: &Path, guard: Guard) -> RealTapes {
        RealTapes {
            root: root.to_path_buf(),
            guard,
        }
    }

    /// The file of the tape of `token`, once the token, the path and the guard allow it. Nothing is read.
    ///
    /// # Errors
    /// Fails if the token is refused, the file resolves outside the canonical tape directory or to another
    /// name, the guard refuses it, or it does not exist.
    pub fn path_of(&self, token: &str) -> Result<PathBuf> {
        check_token(token)?;
        let root = guard::resolve(&self.root).context("the directory of the real tapes")?;
        let name = format!("{token}.npz");
        let p = self
            .guard
            .check_path(&self.root.join(&name))
            .with_context(|| format!("tape {token}"))?;
        ensure!(
            p.parent() == Some(root.as_path()) && p.file_name().is_some_and(|n| *n == *name),
            "tape {token} resolves to {}, not to {name} inside {}",
            p.display(),
            root.display()
        );
        ensure!(p.is_file(), "there is no tape for {token}");
        Ok(p)
    }

    /// Opens the tape of `token` and checks its `meta` ([`check_meta`]).
    ///
    /// # Errors
    /// See [`RealTapes::path_of`] and [`check_meta`].
    pub fn open(&self, token: &str) -> Result<Tape> {
        let (start_ns, campaign_seed) = check_token(token)?;
        let path = self.path_of(token)?;
        let meta = parse_meta(&Npz::open(&path)?.read_bytes("meta")?)?;
        check_meta(&meta, token, start_ns).with_context(|| format!("tape {token}"))?;
        Ok(Tape {
            token: token.to_string(),
            path,
            meta,
            start_ns,
            campaign_seed,
        })
    }
}

/// A book of aggregate quantities by price.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LevelBook {
    /// Bids by price.
    pub bids: BTreeMap<i64, i64>,
    /// Asks by price.
    pub asks: BTreeMap<i64, i64>,
}

impl LevelBook {
    /// Sets a level (`qty <= 0` removes it). `side` is +1 or -1.
    pub fn set(&mut self, side: i64, price: i64, qty: i64) {
        let m = if side > 0 { &mut self.bids } else { &mut self.asks };
        if qty <= 0 {
            m.remove(&price);
        } else {
            m.insert(price, qty);
        }
    }

    /// Empties the book.
    pub fn clear(&mut self) {
        self.bids.clear();
        self.asks.clear();
    }

    /// Best bid and its quantity.
    pub fn best_bid(&self) -> Option<(i64, i64)> {
        self.bids.iter().next_back().map(|(&p, &q)| (p, q))
    }

    /// Best ask and its quantity.
    pub fn best_ask(&self) -> Option<(i64, i64)> {
        self.asks.iter().next().map(|(&p, &q)| (p, q))
    }

    /// The touch as the tape writes it: `[bid, bid_qty, ask, ask_qty]`, `-1` and `0` for an empty side.
    pub fn l1(&self) -> [i64; 4] {
        let (b, bq) = self.best_bid().unwrap_or((-1, 0));
        let (a, aq) = self.best_ask().unwrap_or((-1, 0));
        [b, bq, a, aq]
    }

    /// Number of levels.
    pub fn len(&self) -> usize {
        self.bids.len() + self.asks.len()
    }

    /// Whether the book has no level.
    pub fn is_empty(&self) -> bool {
        self.bids.is_empty() && self.asks.is_empty()
    }
}

/// The book rows of a tape, read as four parallel streams.
struct Rows<R: Read> {
    k: Cursor<R>,
    s: Cursor<R>,
    p: Cursor<R>,
    q: Cursor<R>,
    last_k: i64,
    read: u64,
}

impl<R: Read> Rows<R> {
    fn new(k: Cursor<R>, s: Cursor<R>, p: Cursor<R>, q: Cursor<R>) -> Result<Rows<R>> {
        let n = k.left();
        ensure!(
            s.left() == n && p.left() == n && q.left() == n,
            "the book columns of the tape have different lengths"
        );
        Ok(Rows {
            k,
            s,
            p,
            q,
            last_k: 0,
            read: 0,
        })
    }

    /// Applies to `book` every row labelled `<= step`; records the levels touched and whether the book was
    /// cleared. Returns the number of rows applied.
    fn apply_through(
        &mut self,
        step: i64,
        book: &mut LevelBook,
        touched: &mut Vec<(i64, i64)>,
        cleared: &mut bool,
    ) -> Result<u64> {
        let mut n = 0;
        while let Some(k) = self.k.peek()? {
            if k > step {
                break;
            }
            ensure!(k >= self.last_k, "the book rows of the tape are not ordered by step");
            self.last_k = k;
            self.k.next()?;
            let (s, p, q) = match (self.s.next()?, self.p.next()?, self.q.next()?) {
                (Some(s), Some(p), Some(q)) => (s, p, q),
                _ => bail!("the book columns of the tape end early"),
            };
            match s {
                0 => {
                    book.clear();
                    touched.clear();
                    *cleared = true;
                }
                1 | -1 => {
                    book.set(s, p, q);
                    touched.push((s, p));
                }
                other => bail!("book row with side {other}"),
            }
            n += 1;
        }
        self.read += n;
        Ok(n)
    }
}

/// Outcome of [`check_l1`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct L1Check {
    /// Steps compared (`n_steps + 1`).
    pub steps: u64,
    /// Book rows applied.
    pub rows: u64,
    /// Steps whose rebuilt touch differs from `l1`.
    pub mismatches: u64,
    /// The first of them: step, rebuilt touch, touch of the tape.
    pub first: Option<(u64, [i64; 4], [i64; 4])>,
    /// Largest number of levels the book held.
    pub max_levels: usize,
}

/// The touch rebuilt from the book rows of a tape against its `l1`, at every step: after the rows labelled
/// `<= k`, the best bid and ask and their quantities must be `l1[k]`.
///
/// # Errors
/// Fails if the tape cannot be read or its arrays are inconsistent.
pub fn check_l1(tape: &Tape) -> Result<L1Check> {
    let l1 = read_l1(tape)?;
    let (mut zk, mut zs, mut zp, mut zq) = (
        Npz::open(&tape.path)?,
        Npz::open(&tape.path)?,
        Npz::open(&tape.path)?,
        Npz::open(&tape.path)?,
    );
    let mut rows = Rows::new(
        Cursor::new(zk.column("bk_k")?),
        Cursor::new(zs.column("bk_s")?),
        Cursor::new(zp.column("bk_p")?),
        Cursor::new(zq.column("bk_q")?),
    )?;
    let mut book = LevelBook::default();
    let mut out = L1Check::default();
    let mut touched = Vec::new();
    for (k, want) in l1.iter().enumerate() {
        let mut cleared = false;
        touched.clear();
        rows.apply_through(k as i64, &mut book, &mut touched, &mut cleared)?;
        let got = book.l1();
        if got != *want {
            out.mismatches += 1;
            if out.first.is_none() {
                out.first = Some((k as u64, got, *want));
            }
        }
        out.max_levels = out.max_levels.max(book.len());
        out.steps += 1;
    }
    ensure!(
        rows.k.left() == 0,
        "{} book rows of the tape are labelled after its last step",
        rows.k.left()
    );
    out.rows = rows.read;
    Ok(out)
}

/// The `l1` array of a tape, one row per step.
///
/// # Errors
/// Fails if the array does not have `n_steps + 1` rows of 4.
pub fn read_l1(tape: &Tape) -> Result<Vec<[i64; 4]>> {
    let (h, v) = Npz::open(&tape.path)?.read_i64("l1")?;
    let n = tape.meta.n_steps as usize + 1;
    ensure!(h.shape == [n, 4], "l1 has shape {:?}, not ({n}, 4)", h.shape);
    Ok(v.as_chunks::<4>().0.to_vec())
}

/// How much of the book a conversion sends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Depth {
    /// Every level of the tape.
    Full,
    /// The levels within `bp` basis points of an anchor that follows the best price of each side (see the
    /// module documentation); the anchor moves when the best price is more than a quarter of the band away.
    Band {
        /// Width of the band in basis points.
        bp: f64,
    },
}

/// What to convert.
#[derive(Clone, Debug)]
pub struct ConvertOptions {
    /// First quantum, inclusive.
    pub from_q: u64,
    /// Last quantum, exclusive.
    pub to_q: u64,
    /// Book depth.
    pub depth: Depth,
    /// A key frame every this many quanta (on the grid `q % key_every_q == 0`), besides the first quantum
    /// and after every clear of the book.
    pub key_every_q: u64,
    /// Feed id of the frames.
    pub feed: u8,
}

impl ConvertOptions {
    /// The span `[from_s, to_s)` of a window with the default depth and key frames every 5 s.
    pub fn span(from_s: f64, to_s: f64) -> Result<ConvertOptions> {
        ensure!(
            from_s.is_finite() && to_s.is_finite() && from_s >= 0.0 && to_s > from_s,
            "the span must satisfy 0 <= from_s < to_s"
        );
        let q = |s: f64| (s * SECOND_NS as f64 / STEP_NS as f64).round() as u64;
        Ok(ConvertOptions {
            from_q: q(from_s),
            to_q: q(to_s),
            depth: Depth::Band { bp: DEFAULT_BAND_BP },
            key_every_q: 50,
            feed: 0,
        })
    }
}

/// Figures of a conversion.
#[derive(Clone, Debug, Default)]
pub struct ConvertStats {
    /// Quanta converted.
    pub quanta: u64,
    /// Book rows of the tape applied (from the start of the window to the end of the span).
    pub rows_read: u64,
    /// Book rows sent.
    pub rows_sent: u64,
    /// Key frames sent.
    pub key_frames: u64,
    /// Rows of the key frames.
    pub key_rows: u64,
    /// Recentring of a band anchor.
    pub recentres: u64,
    /// Levels of the book the tape held, largest.
    pub max_book_levels: usize,
    /// Levels sent (inside the band), mean and largest over the quanta.
    pub mean_sent_levels: f64,
    /// Largest number of levels sent.
    pub max_sent_levels: usize,
    /// Trades sent.
    pub trades: u64,
    /// Prints of the perpetual sent.
    pub prints: u64,
    /// Quanta whose rebuilt touch differs from `l1` (a conversion with any fails).
    pub l1_mismatches: u64,
    /// Width and recentring step of the band, in ticks (0 for the full book).
    pub band_ticks: i64,
    /// Recentring step, in ticks.
    pub recentre_ticks: i64,
}

/// The view of the book a client keeps: the levels sent.
struct View {
    depth: Depth,
    width: i64,
    recentre: i64,
    sent: LevelBook,
    anchor_b: Option<i64>,
    anchor_a: Option<i64>,
}

impl View {
    fn in_band(&self, side: i64, p: i64) -> bool {
        match self.depth {
            Depth::Full => true,
            Depth::Band { .. } => {
                if side > 0 {
                    self.anchor_b.is_some_and(|a| p >= a - self.width)
                } else {
                    self.anchor_a.is_some_and(|a| p <= a + self.width)
                }
            }
        }
    }

    /// The levels of `full` inside the band of `side`, as the anchors are now.
    fn band_levels<'a>(&self, full: &'a LevelBook, side: i64) -> Box<dyn Iterator<Item = (i64, i64)> + 'a> {
        match (self.depth, side > 0) {
            (Depth::Full, true) => Box::new(full.bids.iter().map(|(&p, &q)| (p, q))),
            (Depth::Full, false) => Box::new(full.asks.iter().map(|(&p, &q)| (p, q))),
            (Depth::Band { .. }, true) => match self.anchor_b {
                Some(a) => Box::new(full.bids.range(a - self.width..).map(|(&p, &q)| (p, q))),
                None => Box::new(std::iter::empty()),
            },
            (Depth::Band { .. }, false) => match self.anchor_a {
                Some(a) => Box::new(full.asks.range(..=a + self.width).map(|(&p, &q)| (p, q))),
                None => Box::new(std::iter::empty()),
            },
        }
    }
}

/// Converts the span of a tape into one frame per quantum, handed to `sink` in order. Returns the
/// description of the feed for `hello` and the figures of the conversion.
///
/// Each frame holds: `l1`, the touch of the tape at the end of the quantum; `book`, the rows of the levels
/// of the band that changed (a key frame lists the whole band); `tr`, the trades of the quantum (groups 255,
/// flags 0, and as the touch before each trade the touch at the start of the quantum: the tape does not
/// time the book within a step); `ref`, the prints of the perpetual. A quantum whose step clears the book
/// (a resynchronisation) starts a key frame.
///
/// # Errors
/// Fails if the span lies outside the window, the tape cannot be read, a price does not fit its column, or
/// the touch rebuilt from the rows sent differs from the `l1` of the tape at some quantum.
pub fn convert(
    tape: &Tape,
    opts: &ConvertOptions,
    sink: &mut dyn FnMut(Frame) -> Result<()>,
) -> Result<(Value, ConvertStats)> {
    let n = tape.meta.n_steps;
    ensure!(
        opts.from_q < opts.to_q && opts.to_q <= n,
        "the span [{}, {}) quanta is not inside the window of {n} quanta",
        opts.from_q,
        opts.to_q
    );
    ensure!(opts.key_every_q > 0, "key frames need a period");
    let l1 = read_l1(tape)?;
    let mut z = Npz::open(&tape.path)?;
    let (_, valid) = z.read_i64("valid")?;
    ensure!(
        valid.len() as u64 == n + 1,
        "valid has {} rows, not {}",
        valid.len(),
        n + 1
    );
    let from_ns = opts.from_q as i64 * STEP_NS;
    let to_ns = opts.to_q as i64 * STEP_NS;
    // trades and prints of the span
    let slice = |t: &[i64]| (t.partition_point(|&x| x < from_ns), t.partition_point(|&x| x < to_ns));
    let (_, tr_t) = z.read_i64("tr_t")?;
    let (ta, tb) = slice(&tr_t);
    let (_, tr_p) = z.read_i64("tr_p")?;
    let (_, tr_q) = z.read_i64("tr_q")?;
    let (_, tr_s) = z.read_i64("tr_s")?;
    ensure!(
        tr_p.len() == tr_t.len() && tr_q.len() == tr_t.len() && tr_s.len() == tr_t.len(),
        "the trade columns of the tape have different lengths"
    );
    ensure!(
        tr_t.windows(2).all(|w| w[0] <= w[1]),
        "the trades of the tape are not in time order"
    );
    let (_, pp_t) = z.read_i64("pp_t")?;
    let (pa, pb) = slice(&pp_t);
    let (_, pp_p) = z.read_i64("pp_p")?;
    let (_, pp_s) = z.read_i64("pp_s")?;
    ensure!(
        pp_p.len() == pp_t.len() && pp_s.len() == pp_t.len(),
        "the perpetual columns of the tape have different lengths"
    );
    ensure!(
        pp_t.windows(2).all(|w| w[0] <= w[1]),
        "the prints of the tape are not in time order"
    );
    drop(z);

    let price_base = price_base_of(l1[0], tr_p.first().copied());
    let off = |p: i64| -> Result<i32> {
        match i32::try_from(p - price_base) {
            Ok(v) if v != EMPTY_PRICE => Ok(v),
            _ => bail!("price {p} is too far from the price base {price_base}"),
        }
    };
    let (width, recentre) = band_of(opts.depth, price_base)?;
    let mut view = View {
        depth: opts.depth,
        width,
        recentre,
        sent: LevelBook::default(),
        anchor_b: None,
        anchor_a: None,
    };
    let mut stats = ConvertStats {
        band_ticks: width,
        recentre_ticks: recentre,
        ..ConvertStats::default()
    };

    let (mut zk, mut zs, mut zp, mut zq) = (
        Npz::open(&tape.path)?,
        Npz::open(&tape.path)?,
        Npz::open(&tape.path)?,
        Npz::open(&tape.path)?,
    );
    let mut rows = Rows::new(
        Cursor::new(zk.column("bk_k")?),
        Cursor::new(zs.column("bk_s")?),
        Cursor::new(zp.column("bk_p")?),
        Cursor::new(zq.column("bk_q")?),
    )?;
    let mut book = LevelBook::default();
    let mut touched: Vec<(i64, i64)> = Vec::new();
    // the book at the start of the span: every row up to step `from_q` (the end of quantum from_q - 1)
    let mut cleared = false;
    rows.apply_through(opts.from_q as i64, &mut book, &mut touched, &mut cleared)?;
    stats.max_book_levels = book.len();
    let mut prev_touch = book.l1();
    let (mut ti, mut pi) = (ta, pa);
    let mut sent_sum = 0f64;
    for q in opts.from_q..opts.to_q {
        let step = q as i64 + 1;
        touched.clear();
        cleared = false;
        rows.apply_through(step, &mut book, &mut touched, &mut cleared)?;
        stats.max_book_levels = stats.max_book_levels.max(book.len());
        let key = q == opts.from_q || q.is_multiple_of(opts.key_every_q) || cleared;
        let mut br = BookRows::default();
        let push_row = |br: &mut BookRows, side: i64, p: i64, qty: i64| -> Result<()> {
            wire::push(&mut br.k_u16, 0u16);
            wire::push(&mut br.s_i8, side as i8);
            wire::push(&mut br.p_i32, off(p)?);
            wire::push(&mut br.q_f64, qty as f64);
            Ok(())
        };
        let best_b = book.best_bid().map(|x| x.0);
        let best_a = book.best_ask().map(|x| x.0);
        if key {
            view.anchor_b = best_b.or(view.anchor_b);
            view.anchor_a = best_a.or(view.anchor_a);
            let mut sent = LevelBook::default();
            for side in [1i64, -1] {
                let levels: Vec<(i64, i64)> = view.band_levels(&book, side).collect();
                // bids from the best down, asks from the best up
                let ordered: Box<dyn Iterator<Item = &(i64, i64)>> = if side > 0 {
                    Box::new(levels.iter().rev())
                } else {
                    Box::new(levels.iter())
                };
                for &(p, qty) in ordered {
                    push_row(&mut br, side, p, qty)?;
                    sent.set(side, p, qty);
                }
            }
            view.sent = sent;
            stats.key_frames += 1;
            stats.key_rows += br.k_u16.0.len() as u64 / 2;
        } else {
            // the anchors follow the best prices; the levels the band gains or loses are rows
            for side in [1i64, -1] {
                let (best, anchor) = if side > 0 {
                    (best_b, view.anchor_b)
                } else {
                    (best_a, view.anchor_a)
                };
                let Some(b) = best else { continue };
                if view.depth == Depth::Full || anchor.is_some_and(|a| (b - a).abs() <= view.recentre) {
                    continue;
                }
                if side > 0 {
                    view.anchor_b = Some(b);
                } else {
                    view.anchor_a = Some(b);
                }
                stats.recentres += 1;
                // levels sent that left the band
                let sent_side = if side > 0 { &view.sent.bids } else { &view.sent.asks };
                let gone: Vec<i64> = sent_side.keys().copied().filter(|&p| !view.in_band(side, p)).collect();
                for p in gone {
                    push_row(&mut br, side, p, 0)?;
                    view.sent.set(side, p, 0);
                }
                // levels of the band not sent yet
                let new: Vec<(i64, i64)> = view
                    .band_levels(&book, side)
                    .filter(|&(p, qty)| {
                        let s = if side > 0 { &view.sent.bids } else { &view.sent.asks };
                        s.get(&p) != Some(&qty)
                    })
                    .collect();
                for (p, qty) in new {
                    push_row(&mut br, side, p, qty)?;
                    view.sent.set(side, p, qty);
                }
            }
            // the levels the quantum changed, inside the band
            touched.sort_unstable();
            touched.dedup();
            for &(side, p) in &touched {
                if !view.in_band(side, p) {
                    continue;
                }
                let now = if side > 0 { book.bids.get(&p) } else { book.asks.get(&p) }
                    .copied()
                    .unwrap_or(0);
                let was = if side > 0 {
                    view.sent.bids.get(&p)
                } else {
                    view.sent.asks.get(&p)
                }
                .copied()
                .unwrap_or(0);
                if now != was {
                    push_row(&mut br, side, p, now)?;
                    view.sent.set(side, p, now);
                }
            }
        }
        stats.rows_sent += br.k_u16.0.len() as u64 / 2;
        sent_sum += view.sent.len() as f64;
        stats.max_sent_levels = stats.max_sent_levels.max(view.sent.len());

        // the touch at the end of the quantum, from the levels sent, against the tape
        let touch = view.sent.l1();
        if touch != book.l1() || touch != l1[step as usize] {
            stats.l1_mismatches += 1;
        }
        let mut f = Frame {
            t: "f".into(),
            feed: opts.feed,
            q0: q,
            n: 1,
            ..Frame::default()
        };
        let enc = |p: i64| -> Result<i32> {
            if p < 0 {
                Ok(EMPTY_PRICE)
            } else {
                off(p)
            }
        };
        f.l1 = L1 {
            bb_i32: wire::bin([enc(touch[0])?]),
            bq_f64: wire::bin([touch[1] as f64]),
            ba_i32: wire::bin([enc(touch[2])?]),
            aq_f64: wire::bin([touch[3] as f64]),
        };
        if key {
            br.key = Some(true);
        }
        if key || !br.k_u16.is_empty() {
            f.book = Some(br);
        }
        let end_ns = (q as i64 + 1) * STEP_NS;
        let mut tr = Trades::default();
        while ti < tb && tr_t[ti] < end_ns {
            wire::push(&mut tr.ts_f64, tr_t[ti] as f64);
            wire::push(&mut tr.p_i32, off(tr_p[ti])?);
            wire::push(&mut tr.q_f64, tr_q[ti] as f64);
            wire::push(&mut tr.a_i8, if tr_s[ti] < 0 { -1i8 } else { 1i8 });
            wire::push(&mut tr.tg_u8, NO_GROUP);
            wire::push(&mut tr.mg_u8, NO_GROUP);
            wire::push(&mut tr.pb_i32, enc(prev_touch[0])?);
            wire::push(&mut tr.pa_i32, enc(prev_touch[2])?);
            wire::push(&mut tr.fl_u8, 0u8);
            ti += 1;
            stats.trades += 1;
        }
        if !tr.ts_f64.is_empty() {
            f.tr = Some(tr);
        }
        let mut refs = Refs::default();
        while pi < pb && pp_t[pi] < end_ns {
            wire::push(&mut refs.ts_f64, pp_t[pi] as f64);
            wire::push(&mut refs.p_i32, off(pp_p[pi])?);
            wire::push(&mut refs.s_i8, pp_s[pi].signum() as i8);
            pi += 1;
            stats.prints += 1;
        }
        if !refs.ts_f64.is_empty() {
            f.refs = Some(refs);
        }
        prev_touch = touch;
        stats.quanta += 1;
        sink(f)?;
    }
    stats.rows_read = rows.read;
    stats.mean_sent_levels = sent_sum / stats.quanta.max(1) as f64;
    ensure!(
        stats.l1_mismatches == 0,
        "the touch rebuilt from the rows sent differs from the l1 of tape {} at {} quanta",
        tape.token,
        stats.l1_mismatches
    );
    let feed = feed_json(tape, opts, price_base, &valid, &stats);
    Ok((feed, stats))
}

/// The `hello` of a recording of a converted span: one feed, the real one, and no simulation.
pub fn recording_hello(tape: &Tape, opts: &ConvertOptions, feed: Value) -> Value {
    let (from_ns, to_ns) = (opts.from_q as i64 * STEP_NS, opts.to_q as i64 * STEP_NS);
    json!({
        "t": "hello", "proto": wire::PROTO, "server": crate::engine::SERVER,
        "session": {
            "id": format!("real-{}-{}-{}", tape.token, opts.from_q, opts.to_q),
            "name": format!("{} · real · {}–{} s", window_label(&tape.token), from_ns / SECOND_NS, to_ns / SECOND_NS),
            "kind": "recording",
            "quantum_ns": STEP_NS,
            "horizon_ns": to_ns,
            "warmup_ns": 0,
            "spec": {
                "preset": "real", "window": tape.token, "seed": Value::Null, "seats": [], "overrides": {},
                "probes": false, "actions": [], "span": {"from_ns": from_ns, "to_ns": to_ns},
            },
            "feeds": [feed],
        }
    })
}

/// Converts a span into the recording `out` (through the part file `part`, removed afterwards). Returns the
/// `hello`, the figures and the size of the file.
///
/// # Errors
/// See [`convert`]; fails too if a file cannot be written.
pub fn convert_to_file(
    tape: &Tape,
    opts: &ConvertOptions,
    out: &Path,
    part: &Path,
) -> Result<(Value, ConvertStats, u64)> {
    let (mut w, _track) = crate::track::TrackWriter::create(part, Value::Null, 100)?;
    let converted = convert(tape, opts, &mut |f| w.push(&f));
    let (feed, stats) = match converted {
        Ok(x) => x,
        Err(e) => {
            w.fail(&format!("{e:#}"));
            return Err(e);
        }
    };
    let hello = recording_hello(tape, opts, feed);
    w.set_hello(hello.clone());
    let mut extra = serde_json::Map::new();
    extra.insert("track".into(), json!({"kind": "real", "converter": CONVERTER_VERSION}));
    let size = w.finish(out, extra)?;
    Ok((hello, stats, size))
}

/// Runs of `valid == 0` inside the quanta `[from_q, to_q)` as `[from_ns, to_ns)` (quantum `q` is invalid when
/// the book at its end, step `q + 1`, is).
pub fn invalid_intervals(valid: &[i64], from_q: u64, to_q: u64) -> Vec<[i64; 2]> {
    let mut out = Vec::new();
    let mut open: Option<u64> = None;
    for q in from_q..to_q {
        let bad = valid.get(q as usize + 1).is_some_and(|&v| v == 0);
        match (bad, open) {
            (true, None) => open = Some(q),
            (false, Some(a)) => {
                out.push([a as i64 * STEP_NS, q as i64 * STEP_NS]);
                open = None;
            }
            _ => {}
        }
    }
    if let Some(a) = open {
        out.push([a as i64 * STEP_NS, to_q as i64 * STEP_NS]);
    }
    out
}

/// The price base of a tape: the middle of the touch at the start of the window (one side when the other is
/// empty; the first trade when both are).
fn price_base_of(first: [i64; 4], first_trade: Option<i64>) -> i64 {
    match (first[0] >= 0, first[2] >= 0) {
        (true, true) => (first[0] + first[2]) / 2,
        (true, false) => first[0],
        (false, true) => first[2],
        (false, false) => first_trade.unwrap_or(0),
    }
}

/// Width and recentring step of the band, in ticks (`(0, 0)` for the full book).
fn band_of(depth: Depth, price_base: i64) -> Result<(i64, i64)> {
    Ok(match depth {
        Depth::Full => (0, 0),
        Depth::Band { bp } => {
            ensure!(bp.is_finite() && bp > 0.0, "the band must be positive");
            let w = ((bp * 1e-4 * price_base as f64).round() as i64).max(4);
            (w, (w / 4).max(1))
        }
    })
}

/// The feed description [`convert`] returns, computed without converting (it reads `l1`, `valid` and, if
/// the touch at the start is empty, the trades): what a session announces before the conversion ends.
///
/// # Errors
/// Fails if the span lies outside the window or the tape cannot be read.
pub fn describe(tape: &Tape, opts: &ConvertOptions) -> Result<Value> {
    let n = tape.meta.n_steps;
    ensure!(
        opts.from_q < opts.to_q && opts.to_q <= n,
        "the span [{}, {}) quanta is not inside the window of {n} quanta",
        opts.from_q,
        opts.to_q
    );
    let l1 = read_l1(tape)?;
    let mut z = Npz::open(&tape.path)?;
    let (_, valid) = z.read_i64("valid")?;
    ensure!(
        valid.len() as u64 == n + 1,
        "valid has {} rows, not {}",
        valid.len(),
        n + 1
    );
    let first = l1.first().copied().unwrap_or([-1, 0, -1, 0]);
    let first_trade = if first[0] < 0 && first[2] < 0 {
        z.read_i64("tr_p")?.1.first().copied()
    } else {
        None
    };
    let price_base = price_base_of(first, first_trade);
    let (band_ticks, recentre_ticks) = band_of(opts.depth, price_base)?;
    let stats = ConvertStats {
        band_ticks,
        recentre_ticks,
        ..ConvertStats::default()
    };
    Ok(feed_json(tape, opts, price_base, &valid, &stats))
}

/// The feed description of a converted span (`hello.session.feeds[]`).
fn feed_json(tape: &Tape, opts: &ConvertOptions, price_base: i64, valid: &[i64], stats: &ConvertStats) -> Value {
    let invalid = invalid_intervals(valid, opts.from_q, opts.to_q);
    let span_ns = (opts.to_q - opts.from_q) as i64 * STEP_NS;
    let bad_ns: i64 = invalid.iter().map(|[a, b]| b - a).sum();
    let prov = &tape.meta.provenance;
    let t0_ms = tape.start_ns / 1_000_000;
    let origin = match (prov["start"]["recv_ms"].as_i64(), prov["start"]["cold_ms"].as_i64()) {
        (Some(r), _) => json!({"kind": "snapshot", "age_ns": (t0_ms - r) * 1_000_000}),
        (None, Some(c)) => json!({"kind": "cold", "lead_ns": (t0_ms - c) * 1_000_000}),
        _ => json!({"kind": "unknown"}),
    };
    let depth = match opts.depth {
        Depth::Full => json!({"mode": "full"}),
        Depth::Band { bp } => json!({
            "mode": "band", "band_bp": bp, "band_ticks": stats.band_ticks, "recentre_ticks": stats.recentre_ticks,
        }),
    };
    let mut feed = json!({
        "feed": opts.feed,
        "label": "real",
        "source": "real",
        "symbol": guard::SYMBOL,
        "base": "BTC",
        "quote": "USDT",
        "tick_size": TICK_SIZE,
        "lot_size": LOT_SIZE,
        "price_base": price_base,
        "caps": {
            "interactive": false, "groups": false, "order_counts": false, "l3": false,
            "accounts": false, "reference": true, "hashes": false,
        },
        "groups": [],
        "window": {"label": window_label(&tape.token), "t0_abs_ns": tape.start_ns},
        "span": {"from_ns": opts.from_q as i64 * STEP_NS, "to_ns": opts.to_q as i64 * STEP_NS},
        "depth": depth,
        "invalid": invalid,
        "valid_fraction": if span_ns > 0 { 1.0 - bad_ns as f64 / span_ns as f64 } else { 1.0 },
        "origin": origin,
        "gaps": prov["gaps"].as_array().map_or(0, Vec::len),
        "resyncs": prov["resyncs"].as_array().map_or(0, Vec::len),
    });
    // the book of the tape and the perpetual of the same window (protocol draft 7)
    feed["instruments"] = crate::instrument::declare(&feed, Some(REFERENCE_SYMBOL));
    feed
}

/// Symbol of the perpetual whose prints a real feed carries as its reference (the name the configurations of
/// the study give it).
pub const REFERENCE_SYMBOL: &str = "BTCUSDT-PERP";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_checked_before_anything_is_opened() {
        assert!(check_token("20260921T12Z").is_ok());
        assert_eq!(check_token("20260921T12Z").unwrap().1, 7502);
        // the last window ends exactly at the seal
        assert!(check_token("20261107T18Z").is_ok());
        for bad in [
            "20261108T00Z", // sealed
            "20261201T00Z", // sealed
            "20260921T13Z", // not a window of the study
            "20260921T00Z", // excluded from the study
            "2026-09-21T12Z",
            "20260921T12",
            "../20260921T12Z",
            "20260921t12Z",
            "",
        ] {
            assert!(check_token(bad).is_err(), "{bad}");
        }
        // the refusal says which: sealed, or not a window of the study
        let code = |t: &str| Refused::of(&check_token(t).unwrap_err()).code;
        assert_eq!(code("20261108T00Z"), refusal::code::SEALED);
        assert_eq!(code("20261201T00Z"), refusal::code::SEALED);
        for t in ["20260921T13Z", "20260921T00Z", "../20260921T12Z", "ETHUSDT", ""] {
            assert_eq!(code(t), refusal::code::UNKNOWN_WINDOW, "{t}");
        }
        assert_eq!(window_label("20261102T12Z"), "2026-11-02 12:00 UTC");
    }

    #[test]
    fn invalid_runs_become_intervals() {
        // steps 0..=10; steps 3, 4 and 9, 10 invalid -> quanta 2, 3 and 8, 9
        let mut v = vec![1i64; 11];
        for k in [3, 4, 9, 10] {
            v[k] = 0;
        }
        assert_eq!(
            invalid_intervals(&v, 0, 10),
            vec![[2 * STEP_NS, 4 * STEP_NS], [8 * STEP_NS, 10 * STEP_NS]]
        );
        assert_eq!(
            invalid_intervals(&v, 3, 9),
            vec![[3 * STEP_NS, 4 * STEP_NS], [8 * STEP_NS, 9 * STEP_NS]]
        );
        assert!(invalid_intervals(&v, 4, 8).is_empty());
    }
}
