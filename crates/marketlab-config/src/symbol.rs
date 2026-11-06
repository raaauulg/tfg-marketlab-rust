//! `SymbolConfig` (exchangeInfo filters) and its per-run overrides.

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::path::Path;

use crate::decimal::{Decimal, Ratio};
use crate::model::{StpMode, SymbolOverrides};
use crate::yamlx::*;

/// Trading rules of a symbol, as read from its exchange-info YAML (tick, lot and notional filters).
#[derive(Clone, Debug, PartialEq)]
pub struct SymbolConfig {
    /// Symbol name, for example `BTCUSDT`.
    pub symbol: String,
    /// Base asset.
    pub base_asset: String,
    /// Quote asset.
    pub quote_asset: String,
    /// Trading status reported by the exchange.
    pub status: String,
    /// Decimal places of the base balance unit.
    pub base_asset_precision: i64,
    /// Decimal places of the quote balance unit.
    pub quote_asset_precision: i64,
    /// Price tick size, in quote currency.
    pub tick_size: Decimal,
    /// Lot step size, in base currency.
    pub step_size: Decimal,
    /// Minimum order quantity.
    pub min_qty: Decimal,
    /// Maximum order quantity.
    pub max_qty: Decimal,
    /// Minimum order notional.
    pub min_notional: Decimal,
    /// Order types the exchange allows.
    pub order_types: Vec<String>,
    /// Time-in-force values the exchange allows.
    pub time_in_force: Vec<String>,
    /// Self-trade-prevention modes the exchange allows.
    pub allowed_stp_modes: Vec<String>,
    /// Default self-trade-prevention mode.
    pub default_stp_mode: StpMode,
    /// Whether in-place amend is allowed.
    pub amend_allowed: bool,
    /// Whether OCO orders are allowed.
    pub oco_allowed: bool,
    /// URL the rules were retrieved from.
    pub source_url: String,
    /// File the rules were taken from.
    pub source_file: String,
    /// Retrieval time, as text.
    pub retrieved_at: String,
}

fn pow10_ratio(exp: i64) -> Result<Ratio> {
    if exp.abs() > 30 {
        bail!("precision {exp} out of range");
    }
    let p = 10i128.pow(exp.unsigned_abs() as u32);
    Ok(if exp >= 0 { Ratio::new(p, 1) } else { Ratio::new(1, p) })
}

impl SymbolConfig {
    /// Parses and validates a symbol configuration.
    ///
    /// # Errors
    /// If the mapping is malformed or the filters are inconsistent (for example a tick that does not divide the quote balance unit).
    pub fn parse(v: &Value, path: &str) -> Result<SymbolConfig> {
        let o = obj(v, path)?;
        let s = |k: &str| str_strict(o.req(k)?, &o.p(k));
        let strs = |k: &str| -> Result<Vec<String>> {
            list(o.req(k)?, &o.p(k))?
                .iter()
                .map(|x| str_strict(x, &o.p(k)))
                .collect()
        };
        let boolean = |k: &str| bool_strict(o.req(k)?, &o.p(k));
        let cfg = SymbolConfig {
            symbol: s("symbol")?,
            base_asset: s("base_asset")?,
            quote_asset: s("quote_asset")?,
            status: s("status")?,
            base_asset_precision: i64_lax(o.req("base_asset_precision")?, &o.p("base_asset_precision"))?,
            quote_asset_precision: i64_lax(o.req("quote_asset_precision")?, &o.p("quote_asset_precision"))?,
            tick_size: decimal(o.req("tick_size")?, &o.p("tick_size"))?,
            step_size: decimal(o.req("step_size")?, &o.p("step_size"))?,
            min_qty: decimal(o.req("min_qty")?, &o.p("min_qty"))?,
            max_qty: decimal(o.req("max_qty")?, &o.p("max_qty"))?,
            min_notional: decimal(o.req("min_notional")?, &o.p("min_notional"))?,
            order_types: strs("order_types")?,
            time_in_force: strs("time_in_force")?,
            allowed_stp_modes: strs("allowed_stp_modes")?,
            default_stp_mode: StpMode::parse(o.req("default_stp_mode")?, &o.p("default_stp_mode"))?,
            amend_allowed: boolean("amend_allowed")?,
            oco_allowed: boolean("oco_allowed")?,
            source_url: s("source_url")?,
            source_file: s("source_file")?,
            retrieved_at: s("retrieved_at")?,
        };
        o.finish()?;
        cfg.validate()?;
        Ok(cfg)
    }

    fn validate(&self) -> Result<()> {
        if !self.tick_size.gt_zero() || !self.step_size.gt_zero() {
            bail!("tick_size and step_size must be > 0");
        }
        if !self.min_qty.ge_zero() || !self.min_notional.ge_zero() {
            bail!("min_qty and min_notional must be >= 0");
        }
        if self.max_qty.cmp_value(&self.min_qty) == std::cmp::Ordering::Less {
            bail!("max_qty must not be below min_qty");
        }
        let base_units = self.step_size.to_ratio()?.mul(pow10_ratio(self.base_asset_precision)?);
        if !base_units.is_integer() {
            bail!(
                "step_size {} is not an integer multiple of the base balance unit 10**-{}",
                self.step_size,
                self.base_asset_precision
            );
        }
        let notional_unit = self.tick_size.to_ratio()?.mul(self.step_size.to_ratio()?);
        if !notional_unit.mul(pow10_ratio(self.quote_asset_precision)?).is_integer() {
            bail!(
                "tick_size * step_size is not an integer multiple of the quote balance unit 10**-{}",
                self.quote_asset_precision
            );
        }
        Ok(())
    }

    /// Loads a symbol configuration from a YAML file.
    ///
    /// # Errors
    /// If the file cannot be read or is invalid.
    pub fn from_yaml(path: &Path) -> Result<SymbolConfig> {
        let v = load_yaml_file(path)?;
        SymbolConfig::parse(&v, "symbol").with_context(|| format!("symbol config {}", path.display()))
    }

    /// A new, fully revalidated config with the overridden fields replaced.
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    pub fn with_overrides(&self, ov: &SymbolOverrides) -> Result<SymbolConfig> {
        let mut c = self.clone();
        if let Some(d) = ov.tick_size {
            c.tick_size = d;
        }
        if let Some(d) = ov.step_size {
            c.step_size = d;
        }
        if let Some(d) = ov.min_qty {
            c.min_qty = d;
        }
        if let Some(d) = ov.max_qty {
            c.max_qty = d;
        }
        if let Some(d) = ov.min_notional {
            c.min_notional = d;
        }
        c.validate().map_err(|e| anyhow!("symbol_overrides: {e}"))?;
        Ok(c)
    }

    /// Base-asset balance units per lot (`step_size * 10^base_asset_precision`).
    ///
    /// # Panics
    /// Only on a configuration that was not validated (it cannot be built through the public
    /// constructors).
    pub fn base_units_per_lot(&self) -> i64 {
        self.step_size
            .to_ratio()
            .unwrap()
            .mul(pow10_ratio(self.base_asset_precision).unwrap())
            .floor() as i64
    }

    /// Quote-asset balance units per one price tick times one lot.
    ///
    /// # Panics
    /// Only on a configuration that was not validated (it cannot be built through the public
    /// constructors).
    pub fn quote_units_per_notional(&self) -> i64 {
        self.tick_size
            .to_ratio()
            .unwrap()
            .mul(self.step_size.to_ratio().unwrap())
            .mul(pow10_ratio(self.quote_asset_precision).unwrap())
            .floor() as i64
    }

    /// `model_dump(mode="json")` of the resolved symbol (manifest `symbol_config`).
    pub fn dump(&self) -> Value {
        json!({
            "symbol": self.symbol,
            "base_asset": self.base_asset,
            "quote_asset": self.quote_asset,
            "status": self.status,
            "base_asset_precision": self.base_asset_precision,
            "quote_asset_precision": self.quote_asset_precision,
            "tick_size": self.tick_size.to_canonical_string(),
            "step_size": self.step_size.to_canonical_string(),
            "min_qty": self.min_qty.to_canonical_string(),
            "max_qty": self.max_qty.to_canonical_string(),
            "min_notional": self.min_notional.to_canonical_string(),
            "order_types": self.order_types,
            "time_in_force": self.time_in_force,
            "allowed_stp_modes": self.allowed_stp_modes,
            "default_stp_mode": self.default_stp_mode.as_str(),
            "amend_allowed": self.amend_allowed,
            "oco_allowed": self.oco_allowed,
            "source_url": self.source_url,
            "source_file": self.source_file,
            "retrieved_at": self.retrieved_at,
        })
    }
}
