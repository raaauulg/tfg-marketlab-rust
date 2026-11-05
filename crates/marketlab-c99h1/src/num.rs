//! Exact arithmetic and parameter parsing shared by the three behaviours.
//!
//! The notional -> lots conversions and the inventory comparisons are exact i128/u128 rationals.
//! The lot value is the exact `tick_size * step_size` of `AgentEnv::lot_ratio`. The JSON getters
//! read sidecar values leniently (numbers, booleans and numeric strings).

use anyhow::{anyhow, bail, Result};
use marketlab_agents::AgentEnv;
use marketlab_config::{Decimal, Ratio};
use serde_json::Value;

/// A non-negative-denominator rational `(numerator, denominator)`.
pub type Q = (i128, i128);

fn gcd(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

/// The exact decimal value of the shortest representation of `x`, as a rational.
pub fn q_f64(x: f64) -> Result<Q> {
    let r = Ratio::from_f64_repr(x)?;
    Ok((r.num, r.den))
}

/// The exact rational of a JSON number (integers exact, floats by their shortest decimal
/// representation) or numeric string.
pub fn q_json(v: &Value) -> Result<Q> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok((i as i128, 1))
            } else if let Some(u) = n.as_u64() {
                Ok((u as i128, 1))
            } else {
                q_f64(n.as_f64().ok_or_else(|| anyhow!("not a number: {v}"))?)
            }
        }
        Value::String(s) => {
            let r = Decimal::parse(s.trim())?.to_ratio()?;
            Ok((r.num, r.den))
        }
        _ => bail!("not a number: {v}"),
    }
}

/// `n / d` rounded to the nearest integer, ties to even (`d > 0`).
pub fn round_div_half_even(n: i128, d: i128) -> i128 {
    debug_assert!(d > 0);
    let q = n.div_euclid(d);
    let r = n.rem_euclid(d);
    match (2 * r).cmp(&d) {
        std::cmp::Ordering::Less => q,
        std::cmp::Ordering::Greater => q + 1,
        std::cmp::Ordering::Equal => {
            if q % 2 == 0 {
                q
            } else {
                q + 1
            }
        }
    }
}

/// `a < b` for rationals with positive denominators (exact when the cross products fit).
pub fn q_lt(a: Q, b: Q) -> bool {
    match (a.0.checked_mul(b.1), b.0.checked_mul(a.1)) {
        (Some(x), Some(y)) => x < y,
        _ => (a.0 as f64 / a.1 as f64) < (b.0 as f64 / b.1 as f64),
    }
}

/// The exact value of a positive finite f64 as `(m, 2^k)`; `None` if it does not fit u128.
pub fn float_pair(x: f64) -> Option<(u128, u128)> {
    if !(x.is_finite() && x > 0.0) {
        return None;
    }
    let bits = x.to_bits();
    let exp_bits = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (m, e) = if exp_bits == 0 {
        (frac, -1074)
    } else {
        (frac | (1u64 << 52), exp_bits - 1075)
    };
    if e >= 0 {
        Some((u128::from(m).checked_mul(1u128.checked_shl(e as u32)?)?, 1))
    } else {
        Some((u128::from(m), 1u128.checked_shl((-e) as u32)?))
    }
}

/// Exact sum of two positive f64 draws as a `(num, den)` pair (exact).
pub fn float_sum(a: f64, b: f64) -> Option<(u128, u128)> {
    let (an, ad) = float_pair(a)?;
    let (bn, bd) = float_pair(b)?;
    let d = ad.max(bd); // powers of two: the larger is a multiple of the smaller
    let n = an.checked_mul(d / ad)?.checked_add(bn.checked_mul(d / bd)?)?;
    Some((n, d))
}

/// The exact `tick_size * step_size` of the run.
pub fn lot_of(env: &AgentEnv) -> Result<(u128, u128)> {
    env.lot_ratio
        .ok_or_else(|| anyhow!("AgentEnv has no exact lot_ratio (build it with AgentEnv::from_resolved)"))
}

/// `floor(n/d / (lot_notional * price))` for `n >= 0`: whole lots of `price` ticks the rational
/// notional buys. Exact; f64 only if the u128 products overflow (never with real values).
pub fn lots_floor(n: u128, d: u128, lot: (u128, u128), price: i64) -> i64 {
    let price = price as u128;
    let g = gcd(n, d).max(1);
    let (n, d) = (n / g, d / g);
    if let (Some(top), Some(bot)) = (
        n.checked_mul(lot.1),
        d.checked_mul(lot.0).and_then(|x| x.checked_mul(price)),
    ) {
        if let Some(q) = top.checked_div(bot) {
            return i64::try_from(q).unwrap_or(i64::MAX);
        }
    }
    ((n as f64 / d as f64) / ((lot.0 as f64 / lot.1 as f64) * price as f64)).floor() as i64
}

/// [`lots_floor`] for an i128 rational (non-negative).
pub fn lots_q(q: Q, lot: (u128, u128), price: i64) -> i64 {
    lots_floor(q.0.max(0) as u128, q.1 as u128, lot, price)
}

/// `a * mid * limit_den * lot_num > limit_num * lot_den`, i.e. `a * mid > limit / lot_notional`
/// (the inventory test), exact; f64 on overflow.
pub fn exceeds_limit(a: i128, mid: i64, limit: Q, lot: (u128, u128)) -> bool {
    let lhs = a
        .checked_mul(mid as i128)
        .and_then(|x| x.checked_mul(limit.1))
        .and_then(|x| x.checked_mul(lot.0 as i128));
    let rhs = limit.0.checked_mul(lot.1 as i128);
    match (lhs, rhs) {
        (Some(l), Some(r)) => l > r,
        _ => (a as f64 * mid as f64) > (limit.0 as f64 / limit.1 as f64) / (lot.0 as f64 / lot.1 as f64),
    }
}

// ----------------------------------------------------------------------- JSON parameter getters
// Lenient number getters for YAML/JSON values: a number, a boolean or a numeric string.

fn num_of(v: &Value, key: &str) -> Result<f64> {
    match v {
        Value::Number(n) => n.as_f64().ok_or_else(|| anyhow!("{key}: bad number {v}")),
        Value::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .map_err(|_| anyhow!("{key}: could not convert string to float: {s:?}")),
        _ => bail!("{key}: expected a number, got {v}"),
    }
}

/// The float at `key`, or `default` when absent.
pub fn get_f64(spec: &Value, key: &str, default: f64) -> Result<f64> {
    match spec.get(key) {
        None => Ok(default),
        Some(v) => num_of(v, key),
    }
}

/// The integer at `key`, or `default` when absent (a float truncates toward zero).
pub fn get_int(spec: &Value, key: &str, default: i64) -> Result<i64> {
    match spec.get(key) {
        None => Ok(default),
        Some(Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                Ok(i)
            } else {
                let f = n.as_f64().ok_or_else(|| anyhow!("{key}: bad number"))?;
                if !f.is_finite() {
                    bail!("{key}: cannot convert {f} to int");
                }
                Ok(f.trunc() as i64)
            }
        }
        Some(Value::Bool(b)) => Ok(*b as i64),
        Some(Value::String(s)) => s
            .trim()
            .parse::<i64>()
            .map_err(|_| anyhow!("{key}: invalid literal for int(): {s:?}")),
        Some(v) => bail!("{key}: expected an integer, got {v}"),
    }
}

/// The JSON object of a spec (error if it is not a mapping).
pub fn as_map<'a>(spec: &'a Value, what: &str) -> Result<&'a serde_json::Map<String, Value>> {
    spec.as_object()
        .ok_or_else(|| anyhow!("{what}: the sidecar entry must be a mapping"))
}

/// Rejects keys outside `allowed`.
pub fn check_keys(spec: &Value, allowed: &[&str], what: &str) -> Result<()> {
    let mut unknown: Vec<&String> = as_map(spec, what)?
        .keys()
        .filter(|k| !allowed.contains(&k.as_str()))
        .collect();
    if !unknown.is_empty() {
        unknown.sort();
        bail!("{what}: unknown parameter(s) {unknown:?}");
    }
    Ok(())
}

/// `round(x * factor)` to the nearest integer, ties to even.
pub fn round_ns(x: f64, factor: f64) -> i64 {
    marketlab_agents::common::round_i64(x * factor)
}

#[cfg(test)]
mod t {
    use super::*;

    #[test]
    fn half_even() {
        assert_eq!(round_div_half_even(5, 2), 2);
        assert_eq!(round_div_half_even(7, 2), 4);
        assert_eq!(round_div_half_even(-5, 2), -2);
        assert_eq!(round_div_half_even(10267, 1), 10267);
        // 0.308e6 / 30 = 10266.67 -> 10267; 0.15e6/30 = 5000; 0.36e6/30 = 12000
        let m = q_f64(0.308).unwrap();
        assert_eq!(round_div_half_even(m.0 * 1_000_000, m.1 * 30), 10267);
    }

    #[test]
    fn lots() {
        let lot = (1u128, 10_000_000u128); // tick 0.01 * step 1e-5
                                           // 3000 USDT at 85000.00 (8_500_000 ticks): 3000 / (85000 * 1e-5 ... ) = 3000 / (8_500_000 * 1e-7)
        assert_eq!(lots_floor(3000, 1, lot, 8_500_000), 3529);
        let (n, d) = float_sum(1500.5, 1500.25).unwrap();
        assert_eq!(lots_floor(n, d, lot, 8_500_000), 3530);
        assert!(q_lt((2999, 1), (3000, 1)));
        assert!(!q_lt((3000, 1), (3000, 1)));
        assert!(
            exceeds_limit(1_000_000, 8_500_000, (2_000_000, 1), lot)
                == (1_000_000i128 * 8_500_000 > 2_000_000 * 10_000_000)
        );
    }
}
