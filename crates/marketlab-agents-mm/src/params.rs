//! [`MmParams`]: every market-maker parameter already resolved to the units the agent consumes,
//! plus the conversion from the typed configuration (`ResolvedMarketMaker`).

use anyhow::{bail, Result};
use marketlab_config::resolve::ResolvedMarketMaker;
use marketlab_config::{Dist, FlowSource, ImpactShape};
use std::sync::Arc;

/// Symbol constants a [`MmParams`] needs beyond the group configuration.
#[derive(Clone, Debug)]
pub struct SymbolConsts {
    /// Tick size as a float.
    pub tick_size: f64,
    /// Step size as a float.
    pub step_size: f64,
    /// Base asset of the symbol.
    pub base_asset: Arc<str>,
    /// Base-asset balance units per lot.
    pub base_units_per_lot: i64,
    /// Minimum notional in price ticks times lots.
    pub min_notional_ticks: i64,
}

/// All parameters of the market maker, resolved to the units the agent consumes (see `Default`
/// for the defaults).
/// `gamma` is the already drawn value (the one construction draw of the `"strategy"` stream).
#[derive(Clone, Debug)]
pub struct MmParams {
    /// Risk aversion (the drawn value).
    pub gamma: f64,
    /// Order-arrival decay `kappa`, in 1/USDT.
    pub kappa: f64,
    /// `float(tick_size)` / `float(step_size)` (the agent multiplies by them separately).
    pub tick_size: f64,
    /// Step size as a float.
    pub step_size: f64,
    /// Quoting horizon in ns.
    pub horizon_ns: i64,
    /// Volatility estimate in basis points per square-root second.
    pub sigma_bps_per_sqrt_s: f64,
    /// Quote size distribution in lots.
    pub quote_size_lots: Dist,
    /// Inventory limit in lots.
    pub inventory_limit_lots: i64,
    /// Periodic requote interval in ns.
    pub requote_interval_ns: i64,
    /// Mid move, in basis points, that triggers a requote.
    pub requote_on_mid_move_bps: f64,
    /// Clamp of the quote distance from the market, relative to the price.
    pub max_quote_distance_relative: f64,
    /// Base asset of the symbol.
    pub base_asset: Arc<str>,
    /// Base-asset balance units per lot.
    pub base_units_per_lot: i64,
    /// Minimum notional in price ticks times lots.
    pub min_notional_ticks: i64,
    // event-driven requoting and maker-only
    /// Post-only quoting.
    pub maker_only: bool,
    /// Event-driven requoting.
    pub event_requote: bool,
    /// Move, in ticks, that triggers an event requote.
    pub requote_threshold_ticks: i64,
    /// Minimum interval between event requotes in ns.
    pub min_requote_interval_ns: i64,
    /// Interval of the fallback requote timer in ns.
    pub fallback_interval_ns: i64,
    /// Inventory skew of prices and sizes.
    pub inventory_skew: bool,
    /// Skew in ticks per nominal quote of inventory.
    pub skew_coef: f64,
    /// Bound of the skew in ticks.
    pub max_skew_ticks: i64,
    /// Inventory ratio from which quote sizes taper off.
    pub size_taper_start: f64,
    /// Nominal quote size in lots (the skew's unit of inventory).
    pub nominal_quote_lots: f64,
    // flow-based fair value
    /// Flow-driven fair value.
    pub flow_fair: bool,
    /// Flow the fair value reacts to.
    pub flow_source: FlowSource,
    /// Impact, in ticks, of a reference-size trade.
    pub flow_impact_ticks: f64,
    /// Reference trade size in lots.
    pub flow_ref_lots: f64,
    /// Shape of the impact.
    pub flow_shape: ImpactShape,
    /// Cap on the size ratio entering the impact.
    pub flow_cap: f64,
    /// Half-life of the relaxation of the fair value towards the mid (`None`: none).
    pub fair_half_life_ns: Option<i64>,
    /// Maximum deviation of the fair value from the mid in ticks (`None`: unbounded).
    pub fair_max_dev_ticks: Option<f64>,
    /// Scale of the inventory term in the reservation price.
    pub inventory_scale: f64,
    // reference tape and level anchor
    /// Use of a reference (perpetual) tape.
    pub reference_tape: bool,
    /// Symbol of the reference tape.
    pub reference_symbol: Arc<str>,
    /// Fraction of the reference moves passed to the fair value.
    pub reference_pass_through: f64,
    /// Anchor the fair value to the reference level.
    pub level_anchor: bool,
    /// Base of the level anchor in ticks.
    pub level_anchor_base_ticks: i64,
    /// Reaction to reference moves in parts per million (`None`: off).
    pub reaction_ppm: Option<i64>,
    // quoting layer
    /// Quoting layer.
    pub quoting_layer: bool,
    /// Jump threshold in ticks.
    pub ql_theta_j: i64,
    /// Withdrawal threshold in ticks.
    pub ql_theta_w: i64,
    /// Return threshold in ticks.
    pub ql_theta_r: i64,
    /// Clause-2 expiry in ns (`None`: threats never expire).
    pub ql_clause2_expiry_ns: Option<i64>,
}

impl Default for MmParams {
    fn default() -> Self {
        MmParams {
            gamma: 0.0,
            kappa: 0.0,
            tick_size: 0.01,
            step_size: 0.00001,
            horizon_ns: 0,
            sigma_bps_per_sqrt_s: 0.0,
            quote_size_lots: Dist::Constant(1.0),
            inventory_limit_lots: 0,
            requote_interval_ns: 0,
            requote_on_mid_move_bps: 0.0,
            max_quote_distance_relative: 0.05,
            base_asset: Arc::from(""),
            base_units_per_lot: 1,
            min_notional_ticks: 0,
            maker_only: false,
            event_requote: false,
            requote_threshold_ticks: 1,
            min_requote_interval_ns: 0,
            fallback_interval_ns: 1_000_000_000,
            inventory_skew: false,
            skew_coef: 0.0,
            max_skew_ticks: 0,
            size_taper_start: 0.5,
            nominal_quote_lots: 1.0,
            flow_fair: false,
            flow_source: FlowSource::PublicTape,
            flow_impact_ticks: 0.0,
            flow_ref_lots: 1.0,
            flow_shape: ImpactShape::Sqrt,
            flow_cap: 2.0,
            fair_half_life_ns: None,
            fair_max_dev_ticks: None,
            inventory_scale: 1.0,
            reference_tape: false,
            reference_symbol: Arc::from(""),
            reference_pass_through: 1.0,
            level_anchor: false,
            level_anchor_base_ticks: 0,
            reaction_ppm: None,
            quoting_layer: false,
            ql_theta_j: 0,
            ql_theta_w: 0,
            ql_theta_r: 0,
            ql_clause2_expiry_ns: None,
        }
    }
}

impl MmParams {
    /// Checks the combination of options and the quoting-layer thresholds.
    ///
    /// # Errors
    /// Returns an error naming the first incompatible or missing option.
    pub fn validate(&self) -> Result<()> {
        if self.level_anchor && !self.reference_tape {
            bail!("level_anchor requires reference_tape");
        }
        if let Some(ppm) = self.reaction_ppm {
            if !self.reference_tape {
                bail!("reaction_ppm requires reference_tape");
            }
            if self.level_anchor {
                bail!("reaction_ppm and level_anchor are incompatible");
            }
            if !(1..=1_000_000).contains(&ppm) {
                bail!("reaction_ppm must be an integer in [1, 1000000]: {ppm}");
            }
        }
        if self.reference_tape && !self.flow_fair {
            bail!("reference_tape requires flow_fair");
        }
        if self.quoting_layer && !self.flow_fair {
            bail!("quoting_layer requires flow_fair");
        }
        if self.flow_fair {
            if !self.event_requote {
                bail!("flow_fair requires event_requote");
            }
            if !self.maker_only {
                bail!("flow_fair requires maker_only");
            }
            if self.inventory_skew {
                bail!("flow_fair is incompatible with inventory_skew");
            }
        }
        if self.quoting_layer && self.ql_theta_j.min(self.ql_theta_w).min(self.ql_theta_r) < 1 {
            bail!("quoting_layer needs ql_theta_j, ql_theta_w and ql_theta_r >= 1");
        }
        Ok(())
    }

    /// Resolves a group configuration given the drawn `gamma`, the symbol constants and (with the
    /// quoting layer) the thresholds `(theta_J, theta_W, theta_R)`.
    pub fn from_resolved(
        m: &ResolvedMarketMaker,
        gamma: f64,
        symbol: SymbolConsts,
        thetas: Option<(i64, i64, i64)>,
    ) -> MmParams {
        let SymbolConsts {
            tick_size,
            step_size,
            base_asset,
            base_units_per_lot,
            min_notional_ticks,
        } = symbol;
        let mut p = MmParams {
            gamma,
            kappa: m.kappa,
            tick_size,
            step_size,
            horizon_ns: m.horizon_ns,
            sigma_bps_per_sqrt_s: m.sigma_bps_per_sqrt_s,
            quote_size_lots: m.quote_size_lots.clone(),
            inventory_limit_lots: m.inventory_limit_lots,
            requote_interval_ns: m.requote_interval_ns,
            requote_on_mid_move_bps: m.requote_on_mid_move_bps,
            max_quote_distance_relative: m.max_quote_distance_relative,
            base_asset,
            base_units_per_lot,
            min_notional_ticks,
            maker_only: m.maker_only,
            ..MmParams::default()
        };
        if let Some(e) = &m.event_requote {
            p.event_requote = true;
            p.requote_threshold_ticks = e.threshold_ticks;
            p.min_requote_interval_ns = e.min_interval_ns;
            p.fallback_interval_ns = e.fallback_interval_ns;
        }
        if let Some(s) = &m.inventory_skew {
            p.inventory_skew = true;
            p.skew_coef = s.skew_coef;
            p.max_skew_ticks = s.max_skew_ticks;
            p.size_taper_start = s.size_taper_start;
            p.nominal_quote_lots = s.nominal_quote_lots;
        }
        if let Some(f) = &m.flow_fair {
            p.flow_fair = true;
            p.flow_source = f.source;
            p.flow_impact_ticks = f.impact_ticks;
            p.flow_ref_lots = f.ref_lots;
            p.flow_shape = f.shape;
            p.flow_cap = f.cap;
            p.fair_half_life_ns = f.half_life_ns;
            p.fair_max_dev_ticks = f.max_dev_ticks;
            p.inventory_scale = f.inventory_scale;
        }
        if let Some(r) = &m.reference_tape {
            p.reference_tape = true;
            p.reference_symbol = Arc::from(r.symbol.as_str());
            p.reference_pass_through = r.pass_through;
            if let Some(b) = r.level_anchor_base_ticks {
                p.level_anchor = true;
                p.level_anchor_base_ticks = b;
            }
            p.reaction_ppm = r.reaction_ppm;
        }
        if let Some(q) = &m.quoting_layer {
            p.quoting_layer = true;
            p.ql_clause2_expiry_ns = q.clause2_expiry_ns;
            if let Some((j, w, r)) = thetas {
                p.ql_theta_j = j;
                p.ql_theta_w = w;
                p.ql_theta_r = r;
            }
        }
        p
    }
}
