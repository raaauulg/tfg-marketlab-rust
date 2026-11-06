//! Pieces shared by the resting population and the event taker: names and indices of the input
//! cells, the pure helpers (queue bucket, age, sign of the reference move, grid and row draws,
//! order-size splitting) and the draw source.

pub use marketlab_agents::common::{draw_grid_value, fsum};
use rand::Rng as _;
use rand_xoshiro::Xoshiro256PlusPlus;
use std::sync::Arc;

/// Index of the bid side.
pub const BID: usize = 0;
/// Index of the ask side.
pub const ASK: usize = 1;
/// Side names, indexed by [`BID`] / [`ASK`].
pub const SIDES: [&str; 2] = ["bid", "ask"];
/// Names of the reference-move signs (the last one, `all`, means unconditioned).
pub const SIGNS: [&str; 4] = ["up", "down", "none", "all"];
/// Index of the `up` sign.
pub const SIGN_UP: usize = 0;
/// Index of the `down` sign.
pub const SIGN_DOWN: usize = 1;
/// Index of the `none` sign.
pub const SIGN_NONE: usize = 2;
/// Index of the unconditioned sign.
pub const SIGN_ALL: usize = 3;
/// Age classes of the best price.
pub const AGES: [&str; 2] = ["new", "old"];
/// Names of the queue-size buckets (in multiples of the queue unit, powers of four).
pub const BUCKETS: [&str; 8] = [
    "0_1",
    "1_4",
    "4_16",
    "16_64",
    "64_256",
    "256_1024",
    "1024_4096",
    "4096_inf",
];
/// Names of the size classes of a reference-price move, in basis points.
pub const MOVES: [&str; 3] = ["lt1", "1_3", "ge3"];
/// Names of the trade flag (a trade hit the previous best price or not).
pub const TRS: [&str; 2] = ["t0", "t1"];

/// `u`: the queue unit of the measured inputs, in lots.
pub const U_LOTS: i64 = 184;
/// Period of the agent's step in ns.
pub const STEP_NS: i64 = 100_000_000;
pub(crate) const PHASE_RANGE_NS: i64 = 100_000_000;
/// Nanoseconds per second.
pub const SEC_NS: i64 = 1_000_000_000;
pub(crate) const V_DENOMINATOR: i64 = 20_000;
/// Number of points of a quantile grid.
pub const GRID_POINTS: usize = 1001;

/// A quantile grid of 1001 points.
pub type Grid = Arc<[f64]>;
/// Renewal rows `(x ticks, queue u, weight)`.
pub type Rows = Arc<[(i64, f64, f64)]>;

/// The opposite side index.
#[inline]
pub fn other(side: usize) -> usize {
    1 - side
}

pub(crate) fn index_of(names: &[&str], s: &str) -> Option<usize> {
    names.iter().position(|n| *n == s)
}

/// Index of the queue bucket of `q`: number of edges `184 * 4**k` (k = 0..6) that are `<= q`.
pub fn bucket_of(q: i64) -> usize {
    let mut index = 0;
    let mut edge = U_LOTS;
    for _ in 0..7 {
        if q >= edge {
            index += 1;
        } else {
            break;
        }
        edge *= 4;
    }
    index
}

/// Age class: 0 (`new`) iff the best price changed less than one second before `now`.
pub fn age_of(now: i64, last_change: Option<i64>) -> usize {
    match last_change {
        Some(c) if now - c < SEC_NS => 0,
        _ => 1,
    }
}

/// Sign of the reference move over the last second, from `(time, price)` in time order: index into [`SIGNS`] (never `all`).
pub fn v_sign<'a>(series: impl DoubleEndedIterator<Item = &'a (i64, i64)>, t: i64) -> usize {
    let cutoff = t - SEC_NS;
    let mut now: Option<i64> = None;
    for &(time, price) in series.rev() {
        if time > t {
            continue;
        }
        let n = *now.get_or_insert(price);
        if time <= cutoff {
            let diff = (n as i128 - price as i128) * V_DENOMINATOR as i128;
            let p = price as i128;
            if diff >= p {
                return SIGN_UP;
            }
            if diff <= -p {
                return SIGN_DOWN;
            }
            return SIGN_NONE;
        }
    }
    SIGN_NONE
}

/// Movement bucket of `|p1 - p0|` (index into [`MOVES`]).
pub fn move_of(p0: i64, p1: i64) -> usize {
    let d = (p1 as i128 - p0 as i128).abs();
    let p0 = p0 as i128;
    if d * 10_000 < p0 {
        0
    } else if d * 10_000 < 3 * p0 {
        1
    } else {
        2
    }
}

/// The candidate trigger `|p1 - p0| * 20000 >= p0`.
pub fn is_candidate(p0: i64, p1: i64) -> bool {
    (p1 as i128 - p0 as i128).abs() * V_DENOMINATOR as i128 >= p0 as i128
}

/// Net change in lots: the drawn value times `s_d` if positive, then `floor(v * 184 + 0.5)`.
pub fn draw_net_change(grid: &[f64], u: f64, s_d: f64) -> i64 {
    let mut v = draw_grid_value(grid, u);
    if v > 0.0 {
        v *= s_d;
    }
    (v * U_LOTS as f64 + 0.5).floor() as i64
}

/// Gap-closing quantity in lots: `max(0, floor(v * 184 * s_d + 0.5))`.
pub fn draw_q2_lots(grid: &[f64], u: f64, s_d: f64) -> i64 {
    ((draw_grid_value(grid, u) * U_LOTS as f64 * s_d + 0.5).floor() as i64).max(0)
}

/// Renewal queue in lots: `max(0, floor(q_u * 184 * s_d + 0.5))`.
pub fn renewal_queue_lots(q_u: f64, s_d: f64) -> i64 {
    ((q_u * U_LOTS as f64 * s_d + 0.5).floor() as i64).max(0)
}

/// The renewal row whose cumulative weight first exceeds `u * fsum(w)`.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn draw_renewal_row(rows: &[(i64, f64, f64)], u: f64) -> (i64, f64, f64) {
    let total = fsum(rows.iter().map(|r| r.2));
    let threshold = u * total;
    let mut cumulative = 0.0;
    for r in rows {
        cumulative += r.2;
        if cumulative > threshold {
            return *r;
        }
    }
    *rows.last().expect("non-empty rows")
}

/// USDT at probability `u`, linear in log-notional between grid points.
pub fn e2_size_quantile(u: f64, grid: &[(f64, f64)]) -> f64 {
    for w in grid.windows(2) {
        let (p0, v0) = w[0];
        let (p1, v1) = w[1];
        if u <= p1 {
            let t = (u - p0) / (p1 - p0);
            return (v0.ln() + t * (v1.ln() - v0.ln())).exp();
        }
    }
    grid[grid.len() - 1].1
}

/// Smallest quantity in lots whose notional at `price` reaches the minimum notional.
#[inline]
pub fn min_lots(min_notional_ticks: i64, price: i64) -> i64 {
    marketlab_agents::common::min_sendable_lots(min_notional_ticks, price)
}

// ------------------------------------------------------------------------------ draw source

#[derive(Clone, Debug)]
enum Src {
    Rng(Box<Xoshiro256PlusPlus>),
    Script(Arc<[f64]>),
}

/// The agent's generator: the per-entity `"strategy"` stream in a run, or a scripted sequence
/// of values in exact-replay tests. `n` counts
/// the draws taken.
#[derive(Clone, Debug)]
pub struct Draws {
    src: Src,
    /// Number of draws taken so far.
    pub n: usize,
}

impl Draws {
    /// Draws from a real generator.
    pub fn from_rng(rng: Xoshiro256PlusPlus) -> Self {
        Draws {
            src: Src::Rng(Box::new(rng)),
            n: 0,
        }
    }
    /// Scripted values, consumed in order (`integers` returns the value as an integer). Panics
    /// when exhausted.
    pub fn scripted(values: Vec<f64>) -> Self {
        Draws {
            src: Src::Script(values.into()),
            n: 0,
        }
    }
    fn next_scripted(values: &[f64], n: usize) -> f64 {
        *values
            .get(n)
            .unwrap_or_else(|| panic!("scripted draws exhausted at draw {n}"))
    }
    /// `rng.random()`: uniform in `[0, 1)`.
    pub fn random(&mut self) -> f64 {
        let v = match &mut self.src {
            Src::Rng(r) => r.random::<f64>(),
            Src::Script(v) => Self::next_scripted(v, self.n),
        };
        self.n += 1;
        v
    }
    /// `rng.integers(lo, hi)`: uniform integer in `[lo, hi)`.
    pub fn integers(&mut self, lo: i64, hi: i64) -> i64 {
        let v = match &mut self.src {
            Src::Rng(r) => r.random_range(lo..hi),
            Src::Script(v) => Self::next_scripted(v, self.n) as i64,
        };
        self.n += 1;
        v
    }
}

/// Splits `lots` into order sizes, one uniform per order created.
pub fn e2_sizes_for(
    lots: i64,
    price: i64,
    draws: &mut Draws,
    grid: &[(f64, f64)],
    inverse: f64,
    min_lots: i64,
) -> Vec<i64> {
    let mut sizes = Vec::new();
    let mut remaining = lots;
    while remaining >= min_lots {
        let usdt = e2_size_quantile(draws.random(), grid);
        let mut size = min_lots.max((usdt * inverse / price as f64).floor() as i64);
        if size >= remaining || remaining - size < min_lots {
            size = remaining;
        }
        sizes.push(size);
        remaining -= size;
    }
    sizes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buckets() {
        assert_eq!(bucket_of(0), 0);
        assert_eq!(bucket_of(183), 0);
        assert_eq!(bucket_of(184), 1);
        assert_eq!(bucket_of(184 * 4 - 1), 1);
        assert_eq!(bucket_of(184 * 4), 2);
        assert_eq!(bucket_of(184 * 4096), 7);
        assert_eq!(bucket_of(i64::MAX / 8), 7);
    }

    #[test]
    fn fsum_exact() {
        assert_eq!(fsum([0.1; 10]), 1.0);
        assert_eq!(fsum([1e100, 1.0, -1e100, 1e-100, 1e50, -1.0, -1e50]), 1e-100);
        assert_eq!(fsum(Vec::<f64>::new()), 0.0);
        assert_eq!(fsum([1.0, 2.0, 3.0]), 6.0);
    }

    #[test]
    fn signs() {
        let s = [(0i64, 10_000i64), (2 * SEC_NS, 10_001)];
        // (10001 - 10000) * 20000 = 20000 >= 10000 -> up
        assert_eq!(v_sign(s.iter(), 2 * SEC_NS), SIGN_UP);
        assert_eq!(v_sign(s.iter(), SEC_NS / 2), SIGN_NONE);
        let s = [(0i64, 1_000_000i64), (SEC_NS, 999_950)];
        assert_eq!(v_sign(s.iter(), SEC_NS), SIGN_DOWN);
        assert_eq!(move_of(1_000_000, 1_000_050), 0);
        assert_eq!(move_of(1_000_000, 1_000_100), 1);
        assert_eq!(move_of(1_000_000, 1_000_300), 2);
    }

    #[test]
    fn renewal_row() {
        let rows = [(1, 0.5, 1.0), (2, 1.5, 1.0), (3, 2.5, 2.0)];
        assert_eq!(draw_renewal_row(&rows, 0.0).0, 1);
        assert_eq!(draw_renewal_row(&rows, 0.25).0, 2);
        assert_eq!(draw_renewal_row(&rows, 0.5).0, 3);
        assert_eq!(draw_renewal_row(&rows, 0.999).0, 3);
    }
}
