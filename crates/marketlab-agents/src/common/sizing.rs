//! Order sizing: size distributions, inventory headroom, minimum notional and lot conversion.

use super::num::ceil_div;
use super::num::round_i64;
use super::rng::Draws;
use marketlab_config::Dist;
use marketlab_core::types::*;

/// `draw_grid_value(grid, u)`: linear interpolation on the quantile grid.
pub fn draw_grid_value(grid: &[f64], u: f64) -> f64 {
    let x = (grid.len() - 1) as f64 * u;
    let i = (x.floor() as usize).min(grid.len() - 2);
    grid[i] + (x - i as f64) * (grid[i + 1] - grid[i])
}

/// `sample_distribution`: constant 0 draws, the others exactly 1.
pub fn sample<R: Draws + ?Sized>(d: &Dist, rng: &mut R) -> f64 {
    match d {
        Dist::Constant(v) => *v,
        Dist::Uniform { low, high } => rng.uniform(*low, *high),
        Dist::Lognormal { median, sigma } => rng.lognormal(median.ln(), *sigma),
        Dist::Empirical { grid } => draw_grid_value(grid, rng.random()),
    }
}

/// `draw_base_size`: `floor(multiplier * sample)`, floored at `min_lots` for an empirical
/// distribution and at 1 lot otherwise.
pub fn draw_base_size<R: Draws + ?Sized>(d: &Dist, rng: &mut R, multiplier: f64, min_lots: i64) -> i64 {
    let size = (multiplier * sample(d, rng)).floor() as i64;
    match d {
        Dist::Empirical { .. } => size.max(min_lots),
        _ => size.max(1),
    }
}

/// `max(1, round(Exp(1/rate) * 1e9))` ns, with the `rate >= 1e-12` floor (one draw).
pub fn exp_delay_ns<R: Draws + ?Sized>(rate_per_s: f64, rng: &mut R) -> i64 {
    let rate = rate_per_s.max(1e-12);
    round_i64(rng.exponential(1.0 / rate) * 1e9).max(1)
}

/// Whole lots that can still be sent on `side`.
pub fn headroom_lots(side: Side, units: i64, net_open_lots: i64, limit_lots: i64, upl: i64) -> i64 {
    let (units, net, limit, upl) = (units as i128, net_open_lots as i128, limit_lots as i128, upl as i128);
    let limit_u = limit * upl;
    let open_u = net * upl;
    let room = match side {
        Side::Buy => limit_u - units.max(units + open_u),
        Side::Sell => units.min(units + open_u) + limit_u,
    };
    room.div_euclid(upl).max(0) as i64
}

/// `min_sendable_lots`: smallest quantity whose notional at `price` reaches the minimum.
pub fn min_sendable_lots(min_notional_ticks: i64, price: i64) -> i64 {
    if price <= 0 {
        1
    } else {
        ceil_div(min_notional_ticks, price).max(1)
    }
}

/// `clip_size`: `size` if it fits, else `room` if that still reaches `min_lots`, else 0.
pub fn clip_size(size: i64, room: i64, min_lots: i64) -> i64 {
    if room >= size {
        size
    } else if room >= min_lots {
        room
    } else {
        0
    }
}

/// `base_fee_units`: the fee paid in the base asset (signed), else 0.
pub fn base_fee_units(r: &ExecutionReport, base_asset: &str) -> i64 {
    match &r.fee_asset {
        Some(a) if r.fee_paid != 0 && &**a == base_asset => r.fee_paid,
        _ => 0,
    }
}

/// `floor(notional / (price * lot_value))` lots (`lot_value = tick_size * step_size`).
///
/// With `lot_ratio = Some((num, den))` (the exact `tick_size * step_size`) this is exact
/// integer arithmetic: the float draw enters through its exact binary ratio
/// (mantissa over a power of two), `floor = (n * den_lv) // (d * num_lv * price)`. Falls back to f64 when
/// there is no ratio, the notional is not a positive finite number, or u128 would overflow.
pub fn lots_for(notional: f64, price: i64, lot_value: f64, lot_ratio: Option<(u128, u128)>) -> i64 {
    if let Some(l) = lots_for_exact(notional, price, lot_ratio) {
        return l;
    }
    (notional / (price as f64 * lot_value)).floor() as i64
}

fn lots_for_exact(notional: f64, price: i64, lot_ratio: Option<(u128, u128)>) -> Option<i64> {
    let (lv_num, lv_den) = lot_ratio?;
    if !(notional.is_finite() && notional > 0.0 && price > 0) {
        return None;
    }
    let bits = notional.to_bits();
    let exp_bits = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (m, e) = if exp_bits == 0 {
        (frac, -1074)
    } else {
        (frac | (1u64 << 52), exp_bits - 1075)
    };
    // notional = m * 2^e
    let (n, d): (u128, u128) = if e >= 0 {
        (u128::from(m).checked_mul(1u128.checked_shl(e as u32)?)?, 1)
    } else {
        (u128::from(m), 1u128.checked_shl((-e) as u32)?)
    };
    let top = n.checked_mul(lv_den)?;
    let bot = d.checked_mul(lv_num)?.checked_mul(price as u128)?;
    if bot == 0 {
        return None;
    }
    i64::try_from(top / bot).ok()
}
