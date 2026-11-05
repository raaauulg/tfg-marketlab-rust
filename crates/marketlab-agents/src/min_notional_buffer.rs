//! Per-order minimum-notional buffer.
//!
//! `b >= 0` is drawn once per order sent (after every other draw of that order): the order is
//! raised to the smallest lot count whose notional is at least `min_notional * (1 + b)`. A group
//! without the key draws nothing extra, so its random streams are unaffected.
//!
//! Accepted shapes: the inline quantile grid `{dist: empirical, quantiles: [...]}` (>= 2 finite,
//! non-negative, non-decreasing values; one uniform per draw, linear inversion as
//! [`draw_grid_value`]) and the parametric shapes `constant` / `uniform` / `lognormal`
//! (as [`sample`]: constant draws nothing). File-backed `empirical` is not supported.

use crate::common::{draw_grid_value, sample, Draws};
use anyhow::{anyhow, bail, Result};
use marketlab_config::{Dist, DistSpec};
use serde_json::Value;

const PPM: i64 = 1_000_000;

/// Distribution of the buffer `b >= 0` applied on top of the minimum notional.
#[derive(Clone, Debug, PartialEq)]
pub enum MinNotionalBuffer {
    /// `InlineQuantiles`: equally spaced quantile grid.
    InlineQuantiles(Vec<f64>),
    /// constant / uniform / lognormal.
    Parametric(Dist),
}

/// Parses the `min_notional_buffer` value of a group's parameters.
///
/// # Errors
/// Returns an error for a malformed or unsupported shape (e.g. a file-backed `empirical`).
pub fn parse_min_notional_buffer(value: &Value) -> Result<MinNotionalBuffer> {
    if let Value::Object(m) = value {
        if m.get("dist").and_then(|d| d.as_str()) == Some("empirical") && m.contains_key("quantiles") {
            let mut extra: Vec<&String> = m.keys().filter(|k| *k != "dist" && *k != "quantiles").collect();
            extra.sort();
            if !extra.is_empty() {
                bail!("min_notional_buffer: unknown keys {extra:?}");
            }
            let raw = match &m["quantiles"] {
                Value::Array(a) if a.len() >= 2 => a,
                _ => bail!("min_notional_buffer: 'quantiles' must be a list of >= 2 numbers"),
            };
            let mut grid = Vec::with_capacity(raw.len());
            for q in raw {
                match q {
                    Value::Number(n) => grid.push(
                        n.as_f64()
                            .ok_or_else(|| anyhow!("min_notional_buffer: 'quantiles' must be numbers"))?,
                    ),
                    Value::Bool(b) => grid.push(*b as i64 as f64),
                    _ => bail!("min_notional_buffer: 'quantiles' must be numbers"),
                }
            }
            if !grid.iter().all(|g| g.is_finite() && *g >= 0.0) {
                bail!("min_notional_buffer: quantiles must be finite and >= 0");
            }
            if grid.windows(2).any(|w| w[1] < w[0]) {
                bail!("min_notional_buffer: quantiles must be non-decreasing");
            }
            return Ok(MinNotionalBuffer::InlineQuantiles(grid));
        }
        if m.get("dist").and_then(|d| d.as_str()) == Some("empirical") {
            bail!("min_notional_buffer: file-backed empirical distributions are not supported (use inline quantiles)");
        }
    }
    let spec = DistSpec::parse_parametric(value, "min_notional_buffer")?;
    Ok(MinNotionalBuffer::Parametric(match spec {
        DistSpec::Constant { value } => Dist::Constant(value),
        DistSpec::Uniform { low, high } => Dist::Uniform { low, high },
        DistSpec::Lognormal { median, sigma } => Dist::Lognormal { median, sigma },
        DistSpec::Empirical { .. } => {
            bail!("min_notional_buffer: file-backed empirical distributions are not supported")
        }
    }))
}

/// Draws the buffer once, as integer ppm (`>= 0`). An inline grid consumes one
/// uniform; a constant none.
pub fn draw_buffer_ppm<R: Draws + ?Sized>(spec: &MinNotionalBuffer, rng: &mut R) -> i64 {
    let b = match spec {
        MinNotionalBuffer::InlineQuantiles(grid) => draw_grid_value(grid, rng.random()),
        MinNotionalBuffer::Parametric(d) => sample(d, rng),
    };
    ((b * PPM as f64).round_ties_even() as i64).max(0)
}

/// `ceil(min_notional * (1e6 + b_ppm) / (price * 1e6))` in exact integer arithmetic (1 for a
/// non-positive price), at least 1.
pub fn buffered_min_lots(min_notional_ticks: i64, price_ticks: i64, b_ppm: i64) -> i64 {
    if price_ticks <= 0 {
        return 1;
    }
    let num = min_notional_ticks as i128 * (PPM + b_ppm) as i128;
    let den = price_ticks as i128 * PPM as i128;
    let ceil = -((-num).div_euclid(den));
    (ceil.max(1)) as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_and_errors() {
        let ok = parse_min_notional_buffer(&json!({"dist": "empirical", "quantiles": [0, 0.01, 0.1]})).unwrap();
        assert_eq!(ok, MinNotionalBuffer::InlineQuantiles(vec![0.0, 0.01, 0.1]));
        for bad in [
            json!({"dist": "empirical", "quantiles": [0.1]}),
            json!({"dist": "empirical", "quantiles": [0.2, 0.1]}),
            json!({"dist": "empirical", "quantiles": [-1, 0.1]}),
            json!({"dist": "empirical", "quantiles": [0, 0.1], "x": 1}),
            json!({"dist": "empirical", "path": "f", "sha256": "x"}),
        ] {
            assert!(parse_min_notional_buffer(&bad).is_err(), "{bad}");
        }
        assert!(parse_min_notional_buffer(&json!({"dist": "constant", "value": 0.02})).is_ok());
    }

    #[test]
    fn lots_ceiling() {
        // 50_000_000 * 1.02 / 2_000_000 = 25.5 -> 26
        assert_eq!(buffered_min_lots(50_000_000, 2_000_000, 20_000), 26);
        assert_eq!(buffered_min_lots(50_000_000, 2_000_000, 0), 25);
        assert_eq!(buffered_min_lots(50_000_000, 0, 0), 1);
        assert_eq!(buffered_min_lots(1, 1_000_000_000, 0), 1);
    }

    #[test]
    fn draw_matches_grid_inversion() {
        struct Fixed(f64);
        impl Draws for Fixed {
            fn random(&mut self) -> f64 {
                self.0
            }
            fn standard_normal(&mut self) -> f64 {
                0.0
            }
            fn standard_exponential(&mut self) -> f64 {
                0.0
            }
            fn integers(&mut self, _n: usize) -> usize {
                0
            }
            fn next_u64(&mut self) -> u64 {
                0
            }
        }
        // 3 points [0, 0.02, 0.1]: u=0.75 -> x=1.5 -> 0.02 + 0.5*0.08 = 0.06 -> 60000 ppm
        let b = MinNotionalBuffer::InlineQuantiles(vec![0.0, 0.02, 0.1]);
        assert_eq!(draw_buffer_ppm(&b, &mut Fixed(0.75)), 60_000);
        assert_eq!(draw_buffer_ppm(&b, &mut Fixed(0.0)), 0);
        // u close to 1: index clamps to len-2
        assert_eq!(draw_buffer_ppm(&b, &mut Fixed(0.9999999999999999)), 100_000);
    }

    // ---- exact draw order in the agents (ScriptedRng: panics on any mismatch)

    use crate::common::{AgentRng, Consts, RngCall, ScriptedRng};
    use crate::{NoiseTrader, ZeroIntelligenceAgent};
    use marketlab_config::resolve::{ResolvedNoise, ResolvedZi};
    use marketlab_core::kernel::Action;
    use std::sync::Arc;

    fn consts() -> Consts {
        Consts {
            agent_id: 3,
            symbol: Arc::from("BTCUSDT"),
            base_asset: Arc::from("BTC"),
            upl: 1000,
            min_notional_ticks: 50_000_000,
            start_price_ticks: 1_000_000,
            lot_value: 1e-6,
            lot_ratio: Some((1, 1_000_000)),
        }
    }

    fn call(method: &str, args: &[f64], value: f64) -> RngCall {
        RngCall {
            method: method.into(),
            args: args.to_vec(),
            value,
            raw: None,
        }
    }

    fn qty(a: &Action) -> i64 {
        match a {
            Action::Submit(s) => s.quantity,
            o => panic!("not a submit: {o:?}"),
        }
    }

    fn grid() -> Arc<MinNotionalBuffer> {
        Arc::new(MinNotionalBuffer::InlineQuantiles(vec![0.0, 0.02, 0.1]))
    }

    #[test]
    fn noise_draws_side_then_buffer_at_start_price() {
        let p = ResolvedNoise {
            wakeup_rate_per_s: Dist::Constant(1.0),
            size_lots: Dist::Constant(5.0),
            inventory_limit_lots: 100_000,
            reference_price_ticks: 1_000_000,
            intensity_coupling: None,
            metaorders: None,
        };
        let s = ScriptedRng::new();
        let mut a = NoiseTrader::new(consts(), Arc::new(p.clone()), AgentRng::Scripted(s.clone()), None, None)
            .with_min_notional_buffer(Some(grid()));
        s.load(
            "noise+buffer",
            vec![call("random", &[], 0.3), call("random", &[], 0.75)],
        );
        let mut out = Vec::new();
        a.decide(&mut out);
        assert_eq!(s.remaining(), 0);
        // 60_000 ppm: ceil(50e6 * 1.06 / 1e6) = 53 > the drawn 5 lots
        assert_eq!(out.len(), 1);
        assert_eq!(qty(&out[0]), 53);
        // without the key: only the side draw, size untouched by the buffer (min lots 50 applies)
        let s2 = ScriptedRng::new();
        let mut b = NoiseTrader::new(consts(), Arc::new(p), AgentRng::Scripted(s2.clone()), None, None);
        s2.load("noise plain", vec![call("random", &[], 0.3)]);
        let mut out = Vec::new();
        b.decide(&mut out);
        assert_eq!(s2.remaining(), 0);
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn zi_limit_draws_buffer_after_offset_at_the_order_price() {
        let p = ResolvedZi {
            wakeup_rate_per_s: Dist::Constant(2.0),
            p_limit: 1.0,
            p_market: 0.0,
            p_cancel: 0.0,
            price_offset_bps: Dist::Constant(10.0),
            size_lots: Dist::Constant(5.0),
            max_open_orders: 3,
            inventory_limit_lots: 100_000,
            no_resting_limits: false,
            market_size_lots: None,
            intensity_coupling: None,
            metaorders: None,
        };
        let s = ScriptedRng::new();
        let mut a = ZeroIntelligenceAgent::new(consts(), Arc::new(p), AgentRng::Scripted(s.clone()), None, None)
            .with_min_notional_buffer(Some(grid()));
        a.set_l1(Some(1_000_000 - 50), Some(1_000_000 + 50));
        // u, side (Buy), buffer: price = 999_950 - 1000 = 998_950; 60_000 ppm -> ceil(53e6 / 998_950) = 54
        s.load(
            "zi+buffer",
            vec![
                call("random", &[], 0.5),
                call("random", &[], 0.2),
                call("random", &[], 0.75),
            ],
        );
        let mut out = Vec::new();
        a.decide(&mut out);
        assert_eq!(s.remaining(), 0);
        assert_eq!(out.len(), 1);
        assert_eq!(qty(&out[0]), 54);
    }
}
