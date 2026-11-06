//! Diagnostic JSON of the resolved conversions, in the shape of the reference prototype's tool,
//! used by the parity tests and the `dump-config --resolve` mode.

use anyhow::Result;
use serde_json::{json, Map, Value};

use crate::config::Config;
use crate::resolve::{resolve, start_price, ResolvedParams};

/// JSON of the resolved start price and per-group conversions, in the reference tool's shape.
///
/// # Errors
/// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
pub fn resolve_json(cfg: &Config) -> Result<Value> {
    let symbol = cfg.load_symbol()?;
    let sp = start_price(cfg, &symbol)?;
    let r = resolve(cfg, &symbol, sp.ticks)?;
    let mut groups = Map::new();
    for g in &r.groups {
        let mut m = Map::new();
        m.insert(
            "balances".into(),
            json!({symbol.quote_asset.clone(): g.quote_balance_units, symbol.base_asset.clone(): g.base_balance_units}),
        );
        match &g.params {
            ResolvedParams::ZeroIntelligence(p) => {
                m.insert("inventory_limit_lots".into(), json!(p.inventory_limit_lots));
                m.insert("size_notional".into(), p.size_lots.to_json());
                if let Some(d) = &p.market_size_lots {
                    m.insert("market_size_notional".into(), d.to_json());
                }
            }
            ResolvedParams::Noise(p) => {
                m.insert("inventory_limit_lots".into(), json!(p.inventory_limit_lots));
                m.insert("size_notional".into(), p.size_lots.to_json());
            }
            ResolvedParams::Chartist(p) => {
                m.insert("inventory_limit_lots".into(), json!(p.inventory_limit_lots));
                m.insert("size_notional".into(), p.size_lots.to_json());
                m.insert("signal_scale_ticks".into(), json!(p.signal_scale_ticks));
            }
            ResolvedParams::Fundamentalist(p) => {
                m.insert("inventory_limit_lots".into(), json!(p.inventory_limit_lots));
                m.insert("size_notional".into(), p.size_lots.to_json());
                m.insert("mispricing_scale_ticks".into(), json!(p.mispricing_scale_ticks));
                if let Some(f) = p.position_target_full_ticks {
                    m.insert("position_target_full_ticks".into(), json!(f));
                }
                if let Some(b) = p.position_target_band_lots {
                    m.insert("position_target_band_lots".into(), json!(b));
                }
            }
            ResolvedParams::MarketMaker(p) => {
                m.insert("inventory_limit_lots".into(), json!(p.inventory_limit_lots));
                m.insert("quote_size_notional".into(), p.quote_size_lots.to_json());
                m.insert("kappa".into(), json!(p.kappa));
                m.insert("horizon_ns".into(), json!(p.horizon_ns));
            }
            _ => {}
        }
        groups.insert(g.name.clone(), Value::Object(m));
    }
    Ok(json!({
        "start_price": sp.manifest_value(),
        "min_notional_ticks": r.min_notional_ticks,
        "base_units_per_lot": r.base_units_per_lot,
        "quote_units_per_notional": r.quote_units_per_notional,
        "liquidity": {"spacing_ticks": r.liquidity.spacing_ticks, "qty": r.liquidity.qty_per_level_lots.to_json()},
        "groups": Value::Object(groups),
    }))
}
