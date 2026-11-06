//! Exact conversions of the run's start price in ticks, and every
//! notional / bps parameter of the population in lots, ticks, balance units and ns.
//! Roundings are half to even and floors go through exact rationals, as in the reference prototype.

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

use crate::config::Config;
use crate::custom::CustomParams;
use crate::decimal::{Decimal, Ratio};
use crate::group::*;
use crate::model::*;
use crate::symbol::SymbolConfig;

// ---------------------------------------------------------------------------- start price

/// The run's resolved starting price.
#[derive(Clone, Debug)]
pub struct StartPrice {
    /// `manual`, `capture` or `fallback`.
    pub source: String,
    /// The configured price it was floored from.
    pub requested: Decimal,
    /// Start price in ticks (the requested price floored to the tick grid).
    pub ticks: i64,
    /// `format(ticks * tick_size, "f")`.
    pub value: String,
    /// Provenance recorded for a pinned price.
    pub provenance: Option<StartPriceProvenance>,
}

impl StartPrice {
    /// The manifest's `start_price_provenance` record.
    pub fn manifest_value(&self) -> Value {
        let mut m = Map::new();
        m.insert("source".into(), json!(self.source));
        m.insert("value".into(), json!(self.value));
        m.insert("ticks".into(), json!(self.ticks));
        m.insert("requested".into(), json!(self.requested.to_fixed_string()));
        if let Some(p) = &self.provenance {
            for (k, v) in p.dump_exclude_none() {
                m.insert(k, v);
            }
        }
        Value::Object(m)
    }
}

/// `floor(price / tick_size)` of the pinned price (or the fallback), error below 1 tick.
///
/// # Errors
/// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
pub fn start_price(cfg: &Config, symbol: &SymbolConfig) -> Result<StartPrice> {
    let run = &cfg.run;
    let (source, price, provenance) = match &run.start_price {
        Some(p) => {
            let src = run
                .start_price_provenance
                .as_ref()
                .map(|p| p.source.clone())
                .unwrap_or_else(|| "manual".into());
            (src, *p, run.start_price_provenance.clone())
        }
        None => ("fallback".to_string(), run.start_price_fallback, None),
    };
    let ticks = price.to_ratio()?.div(symbol.tick_size.to_ratio()?).floor();
    if ticks < 1 {
        bail!("start price {price} is below one tick ({})", symbol.tick_size);
    }
    let ticks = i64::try_from(ticks)?;
    let value = Decimal::new(ticks as i128 * symbol.tick_size.coef, symbol.tick_size.exp).to_fixed_string();
    Ok(StartPrice {
        source,
        requested: price,
        ticks,
        value,
        provenance,
    })
}

// ------------------------------------------------------------------------ distributions

/// A concrete distribution (numbers, with any empirical grid loaded).
#[derive(Clone, Debug, PartialEq)]
pub enum Dist {
    /// Always the value.
    Constant(f64),
    /// Uniform on `[low, high]`.
    Uniform {
        /// Lower bound.
        low: f64,
        /// Upper bound.
        high: f64,
    },
    /// Log-normal.
    Lognormal {
        /// Median.
        median: f64,
        /// Shape parameter.
        sigma: f64,
    },
    /// 1001-point quantile grid.
    Empirical {
        /// The quantile grid.
        grid: Vec<f64>,
    },
}

impl Dist {
    /// JSON in the shape of the reference tool.
    pub fn to_json(&self) -> Value {
        match self {
            Dist::Constant(v) => json!({"dist": "constant", "value": v}),
            Dist::Uniform { low, high } => json!({"dist": "uniform", "low": low, "high": high}),
            Dist::Lognormal { median, sigma } => json!({"dist": "lognormal", "median": median, "sigma": sigma}),
            Dist::Empirical { grid } => {
                json!({"dist": "empirical", "grid_head": &grid[..3], "grid_tail": &grid[grid.len() - 3..], "n": grid.len()})
            }
        }
    }

    /// `distribution_median`.
    pub fn median(&self) -> f64 {
        match self {
            Dist::Constant(v) => *v,
            Dist::Uniform { low, high } => (low + high) / 2.0,
            Dist::Lognormal { median, .. } => *median,
            Dist::Empirical { grid } => grid[(grid.len() - 1) / 2],
        }
    }

    /// `rescale_distribution`: samples multiplied by `factor` (sigma untouched).
    pub fn rescale(&self, factor: f64) -> Dist {
        match self {
            Dist::Constant(v) => Dist::Constant(v * factor),
            Dist::Uniform { low, high } => Dist::Uniform {
                low: low * factor,
                high: high * factor,
            },
            Dist::Lognormal { median, sigma } => Dist::Lognormal {
                median: median * factor,
                sigma: *sigma,
            },
            Dist::Empirical { grid } => Dist::Empirical {
                grid: grid.iter().map(|g| g * factor).collect(),
            },
        }
    }
}

/// Read a `{quantiles: [1001 floats]}` JSON file, verifying its SHA-256 (hex, case-insensitive)
/// and the grid invariants (finite, > 0, non-decreasing). Path relative to the cwd.
///
/// # Errors
/// Returns an error if the file cannot be read or parsed, or if its content fails validation; the message names the offending path or key.
pub fn load_quantile_grid(path: &str, sha256: &str) -> Result<Vec<f64>> {
    let raw = std::fs::read(Path::new(path)).with_context(|| format!("empirical distribution: cannot read {path}"))?;
    let digest = hex::encode(Sha256::digest(&raw));
    if digest != sha256.to_lowercase() {
        bail!("empirical distribution: SHA-256 of {path} is {digest}, config says {sha256}");
    }
    let v: Value = serde_json::from_slice(&raw).with_context(|| format!("{path}: invalid JSON"))?;
    let q = v
        .get("quantiles")
        .and_then(|q| q.as_array())
        .ok_or_else(|| anyhow!("empirical distribution: {path} has no valid 'quantiles' list"))?;
    let grid: Vec<f64> = q
        .iter()
        .map(|x| x.as_f64().ok_or_else(|| anyhow!("{path}: non-numeric quantile")))
        .collect::<Result<_>>()?;
    if grid.len() != 1001 {
        bail!("empirical grid must have 1001 values, got {}", grid.len());
    }
    if !grid.iter().all(|g| g.is_finite() && *g > 0.0) {
        bail!("empirical grid values must be finite and > 0");
    }
    if grid.windows(2).any(|w| w[1] < w[0]) {
        bail!("empirical grid must be non-decreasing");
    }
    Ok(grid)
}

fn dist_plain(spec: &DistSpec) -> Result<Dist> {
    Ok(match spec {
        DistSpec::Constant { value } => Dist::Constant(*value),
        DistSpec::Uniform { low, high } => Dist::Uniform { low: *low, high: *high },
        DistSpec::Lognormal { median, sigma } => Dist::Lognormal {
            median: *median,
            sigma: *sigma,
        },
        DistSpec::Empirical { path, sha256 } => Dist::Empirical {
            grid: load_quantile_grid(path, sha256)?,
        },
    })
}

/// `float(Fraction(Decimal(str(x))) / divisor)`: one exact division, one rounding.
fn exact_div(x: f64, divisor: &Ratio) -> Result<f64> {
    Ok(Ratio::from_f64_repr(x)?.div(*divisor).to_f64())
}

/// `notional_distribution_in_lots`: USDT parameters divided by `P * step_size` (sigma untouched).
fn dist_in_lots(spec: &DistSpec, divisor: &Ratio) -> Result<Dist> {
    Ok(match spec {
        DistSpec::Constant { value } => Dist::Constant(exact_div(*value, divisor)?),
        DistSpec::Uniform { low, high } => Dist::Uniform {
            low: exact_div(*low, divisor)?,
            high: exact_div(*high, divisor)?,
        },
        DistSpec::Lognormal { median, sigma } => Dist::Lognormal {
            median: exact_div(*median, divisor)?,
            sigma: *sigma,
        },
        DistSpec::Empirical { path, sha256 } => {
            let grid = load_quantile_grid(path, sha256)?;
            Dist::Empirical {
                grid: grid.iter().map(|g| exact_div(*g, divisor)).collect::<Result<_>>()?,
            }
        }
    })
}

// ----------------------------------------------------------------------------- resolved

/// Initial-liquidity section after conversion to ticks and lots.
#[derive(Clone, Debug)]
pub struct ResolvedLiquidity {
    /// Number of levels seeded on each side.
    pub levels_per_side: i64,
    /// `max(1, round(start_ticks * level_spacing_bps / 10000))`.
    pub spacing_ticks: i64,
    /// Order size per level, in lots.
    pub qty_per_level_lots: Dist,
    /// Identifier of the pseudo-agent that owns the seeded orders.
    pub owner: String,
    /// Instant at which the seeded liquidity is withdrawn, if any.
    pub withdraw_at_ns: Option<i64>,
}

/// Zero-intelligence parameters after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedZi {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: Dist,
    /// Probability of a limit order on a wake-up.
    pub p_limit: f64,
    /// Probability of a market order on a wake-up.
    pub p_market: f64,
    /// Probability of a cancel on a wake-up.
    pub p_cancel: f64,
    /// bps, not rescaled (converted to ticks per order).
    pub price_offset_bps: Dist,
    /// Order size in lots.
    pub size_lots: Dist,
    /// Maximum number of open orders.
    pub max_open_orders: i64,
    /// Inventory limit in lots.
    pub inventory_limit_lots: i64,
    /// Do not leave limit orders resting.
    pub no_resting_limits: bool,
    /// Market-order size in lots, if different.
    pub market_size_lots: Option<Dist>,
    /// Intraday intensity profile, if any.
    pub intensity_coupling: Option<FileRef>,
    /// Metaorder behaviour, if enabled.
    pub metaorders: Option<MetaordersConfig>,
}

/// Noise-trader parameters after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedNoise {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: Dist,
    /// Order size in lots.
    pub size_lots: Dist,
    /// Inventory limit in lots.
    pub inventory_limit_lots: i64,
    /// Reference price in ticks (the start price).
    pub reference_price_ticks: i64,
    /// Intraday intensity profile, if any.
    pub intensity_coupling: Option<FileRef>,
    /// Metaorder behaviour, if enabled.
    pub metaorders: Option<MetaordersConfig>,
}

/// Fundamentalist parameters after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedFundamentalist {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: Dist,
    /// In bps; multiply by `bps_to_ticks` (via [`Dist::rescale`]) to get ticks.
    pub perception_noise_bps: Dist,
    /// Mispricing needed to trade, in basis points (rescale with `bps_to_ticks`).
    pub threshold_bps: Dist,
    /// `float(Decimal(start_ticks) / 10000)`.
    pub bps_to_ticks: f64,
    /// Aggressiveness of the orders.
    pub aggressiveness: f64,
    /// `max(1, round(float(bps) * bps_to_ticks))`.
    pub mispricing_scale_ticks: i64,
    /// Order size in lots.
    pub size_lots: Dist,
    /// Inventory limit in lots.
    pub inventory_limit_lots: i64,
    /// Mispricing, in ticks, at which the target reaches the inventory limit.
    pub position_target_full_ticks: Option<i64>,
    /// Dead band of the position target, in lots.
    pub position_target_band_lots: Option<i64>,
}

/// Chartist parameters after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedChartist {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: Dist,
    /// Half-life distributions in seconds (the agent samples then `round(x * 1e9)`).
    pub fast_ema_s: Dist,
    /// Half-life distribution of the slow average, in seconds.
    pub slow_ema_s: Dist,
    /// `max(1, round(float(bps) * float(start_ticks / 10000)))`.
    pub signal_scale_ticks: i64,
    /// Order size in lots.
    pub size_lots: Dist,
    /// Inventory limit in lots.
    pub inventory_limit_lots: i64,
    /// Intraday intensity profile, if any.
    pub intensity_coupling: Option<FileRef>,
}

/// Event-driven requoting after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedEventRequote {
    /// Mid move, in ticks, that triggers a requote.
    pub threshold_ticks: i64,
    /// Minimum time between requotes, in nanoseconds.
    pub min_interval_ns: i64,
    /// Time after which the maker requotes anyway, in nanoseconds.
    pub fallback_interval_ns: i64,
}

/// Inventory skew after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedInventorySkew {
    /// Skew per unit of normalised inventory.
    pub skew_coef: f64,
    /// Maximum skew, in ticks.
    pub max_skew_ticks: i64,
    /// Inventory fraction from which the quote size tapers.
    pub size_taper_start: f64,
    /// Median of the quote size in lots.
    pub nominal_quote_lots: f64,
}

/// Flow-driven fair value after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedFlowFair {
    /// Flow the fair value reacts to.
    pub source: FlowSource,
    /// `float(impact_bps) * start_ticks / 10_000`.
    pub impact_ticks: f64,
    /// Reference trade size, in lots.
    pub ref_lots: f64,
    /// Impact shape.
    pub shape: ImpactShape,
    /// Cap on the size ratio entering the impact.
    pub cap: f64,
    /// Relaxation half-life of the fair value in nanoseconds (`None` = no relaxation).
    pub half_life_ns: Option<i64>,
    /// Maximum deviation of the fair value from the mid, in ticks.
    pub max_dev_ticks: Option<f64>,
    /// Scale of the inventory term.
    pub inventory_scale: f64,
}

/// Reference-tape use after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedReferenceTape {
    /// Perpetual symbol whose tape is used.
    pub symbol: String,
    /// Fraction of the tape's moves passed through.
    pub pass_through: f64,
    /// Level-anchor base price in ticks, if set.
    pub level_anchor_base_ticks: Option<i64>,
    /// Reaction in parts per million, if set.
    pub reaction_ppm: Option<i64>,
}

/// Quoting layer after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedQuotingLayer {
    /// Median quote distance in ticks.
    pub theta_j_median_ticks: i64,
    /// Shape parameter of the quote-distance draw.
    pub theta_j_sigma: f64,
    /// Quote lifetime in nanoseconds, if the expiry clause is on.
    pub clause2_expiry_ns: Option<i64>,
}

/// Market-maker parameters after conversion.
#[derive(Clone, Debug)]
pub struct ResolvedMarketMaker {
    /// Risk aversion.
    pub gamma: Dist,
    /// 1/USDT: `float(kappa_per_bps * 1e4 / P)`.
    pub kappa: f64,
    /// Quoting horizon in nanoseconds.
    pub horizon_ns: i64,
    /// Volatility estimate, in basis points per square-root second.
    pub sigma_bps_per_sqrt_s: f64,
    /// Quote size in lots.
    pub quote_size_lots: Dist,
    /// Inventory limit in lots.
    pub inventory_limit_lots: i64,
    /// Periodic requote interval in nanoseconds.
    pub requote_interval_ns: i64,
    /// Mid move, in basis points, that triggers a requote.
    pub requote_on_mid_move_bps: f64,
    /// Clamp band of quote distance, relative to the price.
    pub max_quote_distance_relative: f64,
    /// Post-only quoting.
    pub maker_only: bool,
    /// Event-driven requoting, if enabled.
    pub event_requote: Option<ResolvedEventRequote>,
    /// Inventory skew, if enabled.
    pub inventory_skew: Option<ResolvedInventorySkew>,
    /// Flow-driven fair value, if enabled.
    pub flow_fair: Option<ResolvedFlowFair>,
    /// Reference tape, if enabled.
    pub reference_tape: Option<ResolvedReferenceTape>,
    /// Quoting layer, if enabled.
    pub quoting_layer: Option<ResolvedQuotingLayer>,
}

/// Converted parameters of a group, by agent type.
#[derive(Clone, Debug)]
pub enum ResolvedParams {
    /// Zero-intelligence trader.
    ZeroIntelligence(ResolvedZi),
    /// Noise trader.
    Noise(ResolvedNoise),
    /// Market maker.
    MarketMaker(ResolvedMarketMaker),
    /// Fundamentalist.
    Fundamentalist(ResolvedFundamentalist),
    /// Chartist.
    Chartist(ResolvedChartist),
    /// Files are read by the agent itself; the typed config passes through.
    RestingPopulation(RestingParams),
    /// Event taker (typed config passes through).
    EventTaker(EventTakerParams),
    /// A registered custom type: raw params, interpreted by its builder.
    Custom(CustomParams),
}

/// A population group after conversion to the engine's integer units.
#[derive(Clone, Debug)]
pub struct ResolvedGroup {
    /// Group name.
    pub name: String,
    /// Agent kind.
    pub kind: AgentKind,
    /// The `type:` string (`kind.name()` for the built-ins).
    pub type_name: String,
    /// Number of agents.
    pub count: i64,
    /// Name of the latency profile.
    pub latency: String,
    /// `int(quote.scaleb(quote_asset_precision))`.
    pub quote_balance_units: i64,
    /// `floor(base_notional * 10^base_precision / P)` in base balance units.
    pub base_balance_units: i64,
    /// Fee override, if any.
    pub fees: Option<GroupFee>,
    /// `l1_min_interval_ms * 1e6`.
    pub l1_min_interval_ns: i64,
    /// Deliver L1 only when a best price changed.
    pub l1_price_changes_only: bool,
    /// Keep market data in FIFO order.
    pub ordered_market_data: bool,
    /// Perpetual symbol whose prints the group consumes, if any.
    pub reference_feed_symbol: Option<String>,
    /// Converted parameters.
    pub params: ResolvedParams,
}

/// Every conversion of a configuration at one start price.
#[derive(Clone, Debug)]
pub struct Resolved {
    /// Start price in ticks.
    pub start_price_ticks: i64,
    /// Base balance units per lot.
    pub base_units_per_lot: i64,
    /// Quote balance units per one price tick times one lot.
    pub quote_units_per_notional: i64,
    /// `ceil(min_notional / (tick * step))` in price_ticks x lots.
    pub min_notional_ticks: i64,
    /// Initial-liquidity section.
    pub liquidity: ResolvedLiquidity,
    /// Population groups, in declaration order.
    pub groups: Vec<ResolvedGroup>,
}

fn round_half_even_i64(x: f64) -> Result<i64> {
    let r = x.round_ties_even();
    if !r.is_finite() || r.abs() > 9.0e18 {
        bail!("rounded value {x} does not fit an integer");
    }
    Ok(r as i64)
}

fn clamp_i128(v: i128, what: &str) -> Result<i64> {
    i64::try_from(v).map_err(|_| anyhow!("{what}: {v} overflows i64"))
}

/// Replicates `population._validate_funded_capacity`: `L <= 0.9 * base_notional` and `<= 0.9 * quote`.
fn check_funded_capacity(g: &AgentGroupConfig, limit: Option<&Decimal>) -> Result<()> {
    let Some(limit) = limit else { return Ok(()) };
    let l = limit.to_ratio()?;
    let nine_tenths = Ratio::new(9, 10);
    let base_bound = nine_tenths.mul(g.initial_balance.base_notional.to_ratio()?);
    let quote_bound = nine_tenths.mul(g.initial_balance.quote.to_ratio()?);
    if l > base_bound {
        bail!(
            "population group {:?}: inventory_limit_notional ({limit} USDT) exceeds 0.9x of its funded base value (base_notional {} USDT)",
            g.kind.name(), g.initial_balance.base_notional
        );
    }
    if l > quote_bound {
        bail!(
            "population group {:?}: inventory_limit_notional ({limit} USDT) exceeds 0.9x of its funded quote balance ({} USDT)",
            g.kind.name(), g.initial_balance.quote
        );
    }
    Ok(())
}

/// Maker/clamp coherence: worst-case reservation skew + half-spread must stay inside the clamp band.
fn check_maker_clamp(
    m: &MarketMakerParams,
    symbol: &SymbolConfig,
    start_price: &Ratio,
    kappa: f64,
    horizon_ns: i64,
    gamma: &Dist,
    kind: &str,
) -> Result<()> {
    let gamma_max = match gamma {
        Dist::Constant(v) => *v,
        Dist::Uniform { high, .. } => *high,
        _ => bail!("MarketMaker gamma distribution shape has no finite upper bound for the maker/clamp coherence check; use 'constant' or 'uniform'"),
    };
    let p = start_price.to_f64();
    let tau = horizon_ns as f64 / 1_000_000_000.0;
    let sigma = p * m.sigma_bps_per_sqrt_s / 10_000.0;
    let inv_base = m.inventory_limit_notional.to_f64() / p;
    let skew = gamma_max * sigma.powi(2) * tau * inv_base;
    let tick = symbol.tick_size.to_f64();
    let step = symbol.step_size.to_f64();
    let gamma_int = gamma_max * tick * step;
    let kappa_int = kappa * tick;
    let sigma_ticks = sigma / tick;
    let spread = gamma_int * sigma_ticks.powi(2) * tau + (2.0 / gamma_int) * (1.0 + gamma_int / kappa_int).ln();
    let base_half_spread = spread / 2.0 * tick;
    let total = skew + base_half_spread;
    let band = m.max_quote_distance_relative * p;
    if total > band {
        bail!(
            "population group {kind:?}: worst-case skew ({skew:.4}) + base half-spread ({base_half_spread:.4}) = {total:.4} quote units exceeds the max_quote_distance_relative clamp band ({band:.4})"
        );
    }
    Ok(())
}

/// Shared inputs of the conversions: the symbol, the start price and the derived factors.
struct Conv<'a> {
    symbol: &'a SymbolConfig,
    start_price_ticks: i64,
    /// Start price in quote units.
    price: Ratio,
    /// Quote value of one lot at the start price (`price * step`).
    divisor: Ratio,
    /// Ticks per basis point of the start price.
    bps_to_ticks: f64,
}

impl Conv<'_> {
    /// Inventory limit (a quote notional) in lots.
    fn inv_lots(&self, limit: &Decimal) -> Result<i64> {
        clamp_i128(limit.to_ratio()?.div(self.divisor).floor(), "inventory_limit_lots")
    }

    /// Resolves the initial-liquidity section.
    fn liquidity(&self, il: &InitialLiquidityConfig) -> Result<ResolvedLiquidity> {
        let spacing = round_half_even_i64(self.start_price_ticks as f64 * il.level_spacing_bps / 10_000.0)?.max(1);
        Ok(ResolvedLiquidity {
            levels_per_side: il.levels_per_side,
            spacing_ticks: spacing,
            qty_per_level_lots: dist_in_lots(&il.qty_per_level_notional, &self.divisor)?,
            owner: il.owner.clone(),
            withdraw_at_ns: il.withdraw_at(),
        })
    }

    /// Resolves one population group: balances, build-time checks and the type-specific params.
    fn group(&self, g: &AgentGroupConfig) -> Result<ResolvedGroup> {
        let symbol = self.symbol;
        let quote_units = clamp_i128(
            g.initial_balance
                .quote
                .scaleb(symbol.quote_asset_precision as i32)
                .to_ratio()?
                .num
                / g.initial_balance
                    .quote
                    .scaleb(symbol.quote_asset_precision as i32)
                    .to_ratio()?
                    .den,
            "quote_balance_units",
        )?;
        let base_units = clamp_i128(
            g.initial_balance
                .base_notional
                .to_ratio()?
                .mul(Ratio::new(10i128.pow(symbol.base_asset_precision as u32), 1))
                .div(self.price)
                .floor(),
            "base_balance_units",
        )?;
        let limit = match &g.params {
            GroupParams::ZeroIntelligence(p) => Some(&p.inventory_limit_notional),
            GroupParams::Noise(p) => Some(&p.inventory_limit_notional),
            GroupParams::MarketMaker(p) => Some(&p.inventory_limit_notional),
            GroupParams::Fundamentalist(p) => Some(&p.inventory_limit_notional),
            GroupParams::Chartist(p) => Some(&p.inventory_limit_notional),
            _ => None,
        };
        check_funded_capacity(g, limit)?;
        let params = match &g.params {
            GroupParams::ZeroIntelligence(p) => ResolvedParams::ZeroIntelligence(self.zero_intelligence(g, p)?),
            GroupParams::Noise(p) => ResolvedParams::Noise(self.noise(g, p)?),
            GroupParams::Fundamentalist(p) => ResolvedParams::Fundamentalist(self.fundamentalist(g, p)?),
            GroupParams::Chartist(p) => ResolvedParams::Chartist(self.chartist(g, p)?),
            GroupParams::MarketMaker(p) => ResolvedParams::MarketMaker(self.market_maker(g, p)?),
            GroupParams::RestingPopulation(p) => ResolvedParams::RestingPopulation(p.clone()),
            GroupParams::EventTaker(p) => ResolvedParams::EventTaker(p.clone()),
            GroupParams::Custom(p) => ResolvedParams::Custom(p.clone()),
        };
        Ok(ResolvedGroup {
            name: g.name.clone(),
            kind: g.kind,
            type_name: g.type_name.clone(),
            count: g.count,
            latency: g.latency.clone(),
            quote_balance_units: quote_units,
            base_balance_units: base_units,
            fees: g.fees,
            l1_min_interval_ns: g.l1_min_interval_ms * 1_000_000,
            l1_price_changes_only: g.l1_price_changes_only,
            ordered_market_data: g.ordered_market_data,
            reference_feed_symbol: g.reference_feed_symbol(),
            params,
        })
    }

    fn zero_intelligence(&self, g: &AgentGroupConfig, p: &ZiParams) -> Result<ResolvedZi> {
        let divisor = self.divisor;
        let ctx = |e: anyhow::Error| anyhow!("population group {:?}: {e:#}", g.name);
        let inv_lots = |l: &Decimal| self.inv_lots(l);
        Ok(ResolvedZi {
            wakeup_rate_per_s: dist_plain(&p.wakeup_rate_per_s).map_err(ctx)?,
            p_limit: p.p_limit,
            p_market: p.p_market,
            p_cancel: p.p_cancel,
            price_offset_bps: dist_plain(&p.price_offset_bps).map_err(ctx)?,
            size_lots: dist_in_lots(&p.size_notional, &divisor).map_err(ctx)?,
            max_open_orders: p.max_open_orders,
            inventory_limit_lots: inv_lots(&p.inventory_limit_notional)?,
            no_resting_limits: p.no_resting_limits,
            market_size_lots: p
                .market_size_notional
                .as_ref()
                .map(|d| dist_in_lots(d, &divisor))
                .transpose()
                .map_err(ctx)?,
            intensity_coupling: p.intensity_coupling.clone(),
            metaorders: p.metaorders.clone(),
        })
    }

    fn noise(&self, g: &AgentGroupConfig, p: &NoiseParams) -> Result<ResolvedNoise> {
        let (divisor, start_price_ticks) = (self.divisor, self.start_price_ticks);
        let ctx = |e: anyhow::Error| anyhow!("population group {:?}: {e:#}", g.name);
        let inv_lots = |l: &Decimal| self.inv_lots(l);
        Ok(ResolvedNoise {
            wakeup_rate_per_s: dist_plain(&p.wakeup_rate_per_s).map_err(ctx)?,
            size_lots: dist_in_lots(&p.size_notional, &divisor).map_err(ctx)?,
            inventory_limit_lots: inv_lots(&p.inventory_limit_notional)?,
            reference_price_ticks: start_price_ticks,
            intensity_coupling: p.intensity_coupling.clone(),
            metaorders: p.metaorders.clone(),
        })
    }

    fn fundamentalist(&self, g: &AgentGroupConfig, p: &FundamentalistParams) -> Result<ResolvedFundamentalist> {
        let (divisor, start_price_ticks, bps_to_ticks) = (self.divisor, self.start_price_ticks, self.bps_to_ticks);
        let ctx = |e: anyhow::Error| anyhow!("population group {:?}: {e:#}", g.name);
        let inv_lots = |l: &Decimal| self.inv_lots(l);
        let limit_lots = inv_lots(&p.inventory_limit_notional)?;
        let (full, band) = match &p.position_target {
            None => (None, None),
            Some(pt) => {
                let ticks = Ratio::from_int(start_price_ticks as i128);
                let full_ticks = clamp_i128(
                    pt.full_limit_at_bps
                        .to_ratio()?
                        .mul(ticks)
                        .div(Ratio::from_int(10_000))
                        .floor(),
                    "full_ticks",
                )?
                .max(1);
                let band_ticks = match &pt.dead_band_bps {
                    None => None,
                    Some(b) => Some(clamp_i128(
                        b.to_ratio()?.mul(ticks).div(Ratio::from_int(10_000)).floor(),
                        "band_ticks",
                    )?),
                };
                let band_lots = band_ticks.map(|bt| {
                    // ceil(L * band_ticks / full_ticks), integer division toward +inf
                    let num = -(limit_lots as i128) * bt as i128;
                    -num.div_euclid(full_ticks as i128)
                });
                let band_lots = band_lots.map(|b| clamp_i128(b, "band_lots")).transpose()?;
                (Some(full_ticks), band_lots)
            }
        };
        Ok(ResolvedFundamentalist {
            wakeup_rate_per_s: dist_plain(&p.wakeup_rate_per_s).map_err(ctx)?,
            perception_noise_bps: dist_plain(&p.perception_noise_bps).map_err(ctx)?,
            threshold_bps: dist_plain(&p.threshold_bps).map_err(ctx)?,
            bps_to_ticks,
            aggressiveness: p.aggressiveness,
            mispricing_scale_ticks: round_half_even_i64(p.mispricing_scale_bps * bps_to_ticks)?.max(1),
            size_lots: dist_in_lots(&p.size_notional, &divisor).map_err(ctx)?,
            inventory_limit_lots: limit_lots,
            position_target_full_ticks: full,
            position_target_band_lots: band,
        })
    }

    fn chartist(&self, g: &AgentGroupConfig, p: &ChartistParams) -> Result<ResolvedChartist> {
        let (divisor, bps_to_ticks) = (self.divisor, self.bps_to_ticks);
        let ctx = |e: anyhow::Error| anyhow!("population group {:?}: {e:#}", g.name);
        let inv_lots = |l: &Decimal| self.inv_lots(l);
        Ok(ResolvedChartist {
            wakeup_rate_per_s: dist_plain(&p.wakeup_rate_per_s).map_err(ctx)?,
            fast_ema_s: dist_plain(&p.fast_ema_s).map_err(ctx)?,
            slow_ema_s: dist_plain(&p.slow_ema_s).map_err(ctx)?,
            signal_scale_ticks: round_half_even_i64(p.signal_scale_bps * bps_to_ticks)?.max(1),
            size_lots: dist_in_lots(&p.size_notional, &divisor).map_err(ctx)?,
            inventory_limit_lots: inv_lots(&p.inventory_limit_notional)?,
            intensity_coupling: p.intensity_coupling.clone(),
        })
    }

    fn market_maker(&self, g: &AgentGroupConfig, p: &MarketMakerParams) -> Result<ResolvedMarketMaker> {
        let (divisor, price, start_price_ticks, symbol) =
            (self.divisor, self.price, self.start_price_ticks, self.symbol);
        let ctx = |e: anyhow::Error| anyhow!("population group {:?}: {e:#}", g.name);
        let inv_lots = |l: &Decimal| self.inv_lots(l);
        let per_bps = p.kappa_per_bps.to_ratio()?;
        if per_bps.num <= 0 {
            bail!(
                "population group {:?}: kappa_per_bps must be positive, got {}",
                g.name,
                p.kappa_per_bps
            );
        }
        let kappa = per_bps.mul(Ratio::from_int(10_000)).div(price).to_f64();
        let horizon_ns = {
            let r = p.horizon_s.to_ratio()?.mul(Ratio::from_int(1_000_000_000));
            clamp_i128(r.num / r.den, "horizon_ns")?
        };
        let gamma = dist_plain(&p.gamma).map_err(ctx)?;
        let quote_size = dist_in_lots(&p.quote_size_notional, &divisor).map_err(ctx)?;
        check_maker_clamp(p, symbol, &price, kappa, horizon_ns, &gamma, g.kind.name())?;
        let event_requote = p
            .event_requote
            .as_ref()
            .filter(|b| b.enabled)
            .map(|b| ResolvedEventRequote {
                threshold_ticks: b.requote_threshold_ticks.unwrap_or(1),
                min_interval_ns: b.min_requote_interval_ms.unwrap_or(0) * 1_000_000,
                fallback_interval_ns: b.fallback_interval_ms.unwrap_or(1000) * 1_000_000,
            });
        let inventory_skew = p
            .inventory_skew
            .as_ref()
            .filter(|b| b.enabled)
            .map(|b| ResolvedInventorySkew {
                skew_coef: b.skew_coef.unwrap_or(0.0),
                max_skew_ticks: b.max_skew_ticks.unwrap_or(0),
                size_taper_start: b.size_taper_start.unwrap_or(0.5),
                nominal_quote_lots: quote_size.median(),
            });
        let flow_fair = match p.flow_fair.as_ref().filter(|b| b.enabled) {
            None => None,
            Some(b) => {
                let reference = Ratio::from_f64_repr(b.reference_size_notional.unwrap())?;
                Some(ResolvedFlowFair {
                    source: b.flow_source.unwrap(),
                    impact_ticks: b.impact_bps.unwrap() * start_price_ticks as f64 / 10_000.0,
                    ref_lots: reference.div(divisor).to_f64(),
                    shape: b.impact_shape.unwrap(),
                    cap: b.impact_cap.unwrap(),
                    half_life_ns: b.fair_half_life_ms.map(|ms| ms * 1_000_000),
                    max_dev_ticks: b.fair_max_dev_bps.map(|x| x * start_price_ticks as f64 / 10_000.0),
                    inventory_scale: b.inventory_scale.unwrap(),
                })
            }
        };
        let reference_tape = p
            .reference_tape
            .as_ref()
            .filter(|b| b.enabled)
            .map(|b| ResolvedReferenceTape {
                symbol: b.symbol.clone().unwrap(),
                pass_through: b.pass_through.unwrap(),
                level_anchor_base_ticks: b.level_anchor_base_ticks,
                reaction_ppm: b.reaction_ppm,
            });
        let quoting_layer = p
            .quoting_layer
            .as_ref()
            .filter(|b| b.enabled)
            .map(|b| ResolvedQuotingLayer {
                theta_j_median_ticks: b.theta_j_median_ticks.unwrap(),
                theta_j_sigma: b.theta_j_sigma.unwrap(),
                clause2_expiry_ns: b
                    .clause2_expiry
                    .as_ref()
                    .filter(|c| c.enabled)
                    .map(|c| c.expiry_ms.unwrap() * 1_000_000),
            });
        Ok(ResolvedMarketMaker {
            gamma,
            kappa,
            horizon_ns,
            sigma_bps_per_sqrt_s: p.sigma_bps_per_sqrt_s,
            quote_size_lots: quote_size,
            inventory_limit_lots: inv_lots(&p.inventory_limit_notional)?,
            requote_interval_ns: p.requote_interval_ms * 1_000_000,
            requote_on_mid_move_bps: p.requote_on_mid_move_bps,
            max_quote_distance_relative: p.max_quote_distance_relative,
            maker_only: p.maker_only_enabled(),
            event_requote,
            inventory_skew,
            flow_fair,
            reference_tape,
            quoting_layer,
        })
    }
}

/// Resolves every unit conversion of the configuration at `start_price_ticks` (use
/// [`start_price`] to obtain it), and runs the build-time validations (funded capacity,
/// maker/clamp coherence). Empirical grids named in the params are read (paths relative to the
/// working directory) and their SHA-256 checked.
///
/// # Errors
/// If `start_price_ticks` is not positive, a conversion does not fit its integer type, a group
/// is not funded for its inventory limit, a maker's clamp band is too narrow, or an empirical
/// grid cannot be read or does not match its hash.
pub fn resolve(cfg: &Config, symbol: &SymbolConfig, start_price_ticks: i64) -> Result<Resolved> {
    if start_price_ticks <= 0 {
        bail!("start_price_ticks must be positive, got {start_price_ticks}");
    }
    let tick = symbol.tick_size.to_ratio()?;
    let step = symbol.step_size.to_ratio()?;
    let price = Ratio::from_int(start_price_ticks as i128).mul(tick);
    let divisor = price.mul(step);
    let lot_value = tick.mul(step);
    let min_notional_ticks = clamp_i128(
        symbol.min_notional.to_ratio()?.div(lot_value).ceil(),
        "min_notional_ticks",
    )?;
    let bps_to_ticks = Ratio::new(start_price_ticks as i128, 10_000).to_f64();
    let conv = Conv {
        symbol,
        start_price_ticks,
        price,
        divisor,
        bps_to_ticks,
    };

    let liquidity = conv.liquidity(&cfg.initial_liquidity)?;
    let mut groups = Vec::new();
    for g in &cfg.population {
        groups.push(conv.group(g)?);
    }
    Ok(Resolved {
        start_price_ticks,
        base_units_per_lot: symbol.base_units_per_lot(),
        quote_units_per_notional: symbol.quote_units_per_notional(),
        min_notional_ticks,
        liquidity,
        groups,
    })
}
