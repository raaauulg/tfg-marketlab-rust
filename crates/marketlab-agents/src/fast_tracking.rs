//! Shared integer primitives of the quote fast-tracking rules (basis tracking, herd thinning and
//! stochastic reaction delays), used by agents that cancel or relocate stale quotes.
//! Everything that decides is an integer: the basis EMA in 1/65536 tick fixed
//! point, the herd threshold as an exact rational, the Bernoulli draw as an integer comparison on
//! a 64-bit uniform.

use crate::common::Draws;
use anyhow::{bail, Result};
use std::collections::VecDeque;

/// Nanoseconds per millisecond.
pub const NS_PER_MS: i64 = 1_000_000;
/// Fixed point of F and bhat: 1/65536 tick.
pub const FRAC_BITS: u32 = 16;
/// Fixed-point scale of the basis (`1 << FRAC_BITS`).
pub const SC: i64 = 1 << FRAC_BITS;
/// Bits of precision of the EMA weight.
pub const ALPHA_BITS: u32 = 20;

/// One time-based EMA step of the basis (fixed point); `bhat_q == None` initialises it to the
/// sample; a non-positive `dt` leaves the state untouched. Products are computed in i128.
pub fn basis_step(bhat_q: Option<i64>, bhat_ns: i64, sample_q: i64, t: i64, half_life_ns: i64) -> (i64, i64) {
    let Some(b) = bhat_q else { return (sample_q, t) };
    let dt = t - bhat_ns;
    if dt <= 0 {
        return (b, bhat_ns);
    }
    let alpha_q = ((1.0 - 0.5f64.powf(dt as f64 / half_life_ns as f64)) * (1u64 << ALPHA_BITS) as f64) as i64;
    let step = ((sample_q - b) as i128 * alpha_q as i128) >> ALPHA_BITS;
    (b + step as i64, t)
}

/// `fair_q >> FRAC_BITS` (floor).
#[inline]
pub fn floor_ticks(fair_q: i64) -> i64 {
    fair_q >> FRAC_BITS
}

/// `-((-fair_q) >> FRAC_BITS)` (ceil).
#[inline]
pub fn ceil_ticks(fair_q: i64) -> i64 {
    -((-fair_q) >> FRAC_BITS)
}

/// One draw `round(median * exp(sigma z))` ms (z standard normal), returned in ns.
pub fn draw_delay_ns<R: Draws + ?Sized>(rng: &mut R, median_ms: f64, sigma: f64) -> i64 {
    let z = rng.standard_normal();
    let ms = (median_ms * (sigma * z).exp()).round_ties_even() as i64;
    ms.max(0) * NS_PER_MS
}

/// `u < p_milli / 1000` as `(u * 1000) >> 64 < p_milli` on one raw 64-bit draw.
pub fn bernoulli_milli<R: Draws + ?Sized>(rng: &mut R, p_milli: i64) -> bool {
    let u = rng.next_u64();
    (((u as u128) * 1000) >> 64) < p_milli as u128
}

/// An exact non-negative rational `num/den` in lowest terms (like a `Fraction`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Frac {
    /// Numerator.
    pub num: i64,
    /// Denominator (positive).
    pub den: i64,
}

fn gcd(mut a: i64, mut b: i64) -> i64 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a.abs()
}

impl Frac {
    /// `Fraction(str(x))` for a finite float: the shortest decimal repr of `x` as an exact rational
    /// (the shortest round-trip decimal representation).
    ///
    /// # Errors
    /// Returns an error if `x` is not finite.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn from_f64_repr(x: f64) -> Result<Frac> {
        if !x.is_finite() {
            bail!("not a finite number: {x}");
        }
        let s = format!("{x:e}"); // d.ddddde±N, shortest digits
        let (mant, exp) = s.split_once('e').unwrap();
        let exp: i32 = exp.parse()?;
        let neg = mant.starts_with('-');
        let mant = mant.trim_start_matches('-');
        let (ip, fp) = mant.split_once('.').unwrap_or((mant, ""));
        let digits: i128 = format!("{ip}{fp}").parse()?;
        let scale = exp - fp.len() as i32;
        let (mut num, mut den): (i128, i128) = if scale >= 0 {
            (digits * 10i128.pow(scale as u32), 1)
        } else {
            (digits, 10i128.pow((-scale) as u32))
        };
        if neg {
            num = -num;
        }
        let mut a = num.abs();
        let mut b = den;
        while b != 0 {
            (a, b) = (b, a % b);
        }
        if a > 1 {
            num /= a;
            den /= a;
        }
        Ok(Frac {
            num: num as i64,
            den: den as i64,
        })
    }

    /// Builds `num/den` reduced to lowest terms.
    pub fn new(num: i64, den: i64) -> Frac {
        let g = gcd(num, den).max(1);
        Frac {
            num: num / g,
            den: den / g,
        }
    }

    /// Whether the value is zero.
    pub fn is_zero(&self) -> bool {
        self.num == 0
    }
}

/// `phi` in [0, 1) as an exact rational (0 = rule off).
///
/// # Errors
/// Returns an error unless `phi` is in `[0, 1)`.
pub fn herd_fraction(phi: f64) -> Result<Frac> {
    let f = Frac::from_f64_repr(phi)?;
    if !(f.num >= 0 && f.num < f.den) {
        bail!("herd_phi must be in [0, 1)");
    }
    Ok(f)
}

/// `qty <= (1 - phi) * peak` with `peak > 0` (exact integer arithmetic).
#[inline]
pub fn is_thinned(qty: i64, peak: i64, phi: Frac) -> bool {
    peak > 0 && (qty as i128) * (phi.den as i128) <= ((phi.den - phi.num) as i128) * (peak as i128)
}

/// Maximum of the integer values pushed in the last `window_ns` (monotonic deque). A `push` with
/// a different `key` (the touch price) restarts the window.
#[derive(Clone, Debug)]
pub struct SlidingMax {
    window_ns: i64,
    dq: VecDeque<(i64, i64)>,
    key: Option<i64>,
}

impl SlidingMax {
    /// Creates an empty window of `window_ns` nanoseconds.
    pub fn new(window_ns: i64) -> Self {
        SlidingMax {
            window_ns,
            dq: VecDeque::new(),
            key: None,
        }
    }

    /// Forgets all recorded values and the current key.
    pub fn clear(&mut self) {
        self.dq.clear();
        self.key = None;
    }

    /// Record `value` at `t` for level `key`; return the maximum over the window (incl. `value`).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn push(&mut self, t: i64, key: i64, value: i64) -> i64 {
        if self.key != Some(key) {
            self.dq.clear();
            self.key = Some(key);
        }
        let horizon = t - self.window_ns;
        while matches!(self.dq.front(), Some(&(t0, _)) if t0 <= horizon) {
            self.dq.pop_front();
        }
        while matches!(self.dq.back(), Some(&(_, v)) if v <= value) {
            self.dq.pop_back();
        }
        self.dq.push_back((t, value));
        self.dq.front().unwrap().1
    }
}

#[cfg(test)]
mod t {
    use super::*;

    #[test]
    fn fractions() {
        assert_eq!(herd_fraction(0.35).unwrap(), Frac { num: 7, den: 20 });
        assert_eq!(herd_fraction(0.9).unwrap(), Frac { num: 9, den: 10 });
        assert_eq!(herd_fraction(0.0).unwrap(), Frac { num: 0, den: 1 });
        assert_eq!(Frac::from_f64_repr(0.056).unwrap(), Frac { num: 7, den: 125 });
        assert_eq!(Frac::from_f64_repr(1e-4).unwrap(), Frac { num: 1, den: 10000 });
        assert_eq!(Frac::from_f64_repr(300.0).unwrap(), Frac { num: 300, den: 1 });
        assert!(herd_fraction(1.0).is_err());
    }

    #[test]
    fn ticks_and_thinning() {
        assert_eq!(floor_ticks(-1), -1);
        assert_eq!(ceil_ticks(-1), 0);
        assert_eq!(ceil_ticks(SC + 1), 2);
        assert!(is_thinned(65, 100, Frac::new(7, 20)));
        assert!(!is_thinned(66, 100, Frac::new(7, 20)));
        assert!(!is_thinned(0, 0, Frac::new(7, 20)));
    }

    #[test]
    fn sliding_max() {
        let mut m = SlidingMax::new(100);
        assert_eq!(m.push(0, 5, 10), 10);
        assert_eq!(m.push(50, 5, 3), 10);
        assert_eq!(m.push(100, 5, 4), 4);
        assert_eq!(m.push(101, 6, 1), 1);
    }
}
