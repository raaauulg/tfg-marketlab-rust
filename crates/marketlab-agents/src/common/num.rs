//! Integer and floating-point helpers: floor/ceiling division, half-even rounding and an exactly
//! rounded sum.

use marketlab_core::types::Side;

/// Floor division `a // b` for `b > 0`.
#[inline]
pub fn floor_div(a: i64, b: i64) -> i64 {
    a.div_euclid(b)
}

/// Ceiling division for `b > 0`.
#[inline]
pub fn ceil_div(a: i64, b: i64) -> i64 {
    -((-a).div_euclid(b))
}

/// Rounds to the nearest integer, ties to even; saturating for out-of-range values.
#[inline]
pub fn round_i64(x: f64) -> i64 {
    x.round_ties_even() as i64
}

#[inline]
pub(crate) fn signed(side: Side, q: i64) -> i64 {
    if side == Side::Buy {
        q
    } else {
        -q
    }
}

/// Exactly rounded sum of `values` (Shewchuk's partials, as `math.fsum`).
pub fn fsum(values: impl IntoIterator<Item = f64>) -> f64 {
    let mut partials: Vec<f64> = Vec::new();
    for mut x in values {
        let mut i = 0;
        for j in 0..partials.len() {
            let mut y = partials[j];
            if x.abs() < y.abs() {
                std::mem::swap(&mut x, &mut y);
            }
            let hi = x + y;
            let lo = y - (hi - x);
            if lo != 0.0 {
                partials[i] = lo;
                i += 1;
            }
            x = hi;
        }
        partials.truncate(i);
        partials.push(x);
    }
    // sum from the top, stopping when the rounding is exact (the final pass of the classic algorithm, incl. the half-even fix)
    let mut n = partials.len();
    if n == 0 {
        return 0.0;
    }
    n -= 1;
    let mut hi = partials[n];
    let mut lo = 0.0;
    while n > 0 {
        let x = hi;
        n -= 1;
        let y = partials[n];
        hi = x + y;
        let yr = hi - x;
        lo = y - yr;
        if lo != 0.0 {
            break;
        }
    }
    if n > 0 && ((lo < 0.0 && partials[n - 1] < 0.0) || (lo > 0.0 && partials[n - 1] > 0.0)) {
        let y = lo * 2.0;
        let x = hi + y;
        if y == x - hi {
            hi = x;
        }
    }
    hi
}
