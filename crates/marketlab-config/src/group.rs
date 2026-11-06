//! Population groups and their typed `params`: the per-type validation plus the reads the agents
//! need.

use anyhow::{anyhow, bail, Result};
use serde_json::{json, Map, Value};

use crate::custom::{CustomAgentTypes, CustomParams};
use crate::decimal::Decimal;
use crate::model::DistSpec;
use crate::yamlx::*;

/// `{path, sha256}` reference to an external file (read and checked by the consumer).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileRef {
    /// Path of the file.
    pub path: String,
    /// Expected SHA-256 of the file, as lower-case hex.
    pub sha256: String,
}

impl FileRef {
    /// Exactly the keys `path` and `sha256`, both non-empty strings.
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    pub fn parse(v: &Value, path: &str) -> Result<FileRef> {
        let o = obj(v, path)?;
        let p = non_empty_str(o.req("path")?, &o.p("path"))?;
        let s = non_empty_str(o.req("sha256")?, &o.p("sha256"))?;
        o.finish()?;
        Ok(FileRef { path: p, sha256: s })
    }
}

/// Built-in agent types a population group can have (plus `Custom`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentKind {
    /// Zero-intelligence trader (random limit, market and cancel orders).
    ZeroIntelligence,
    /// Noise trader (random market flow).
    Noise,
    /// Inventory-aware market maker.
    MarketMaker,
    /// Trader reacting to the gap between price and fundamental value.
    Fundamentalist,
    /// Trend follower using two exponential moving averages.
    Chartist,
    /// Resting-order population driven by recorded inputs.
    RestingPopulation,
    /// Taker driven by recorded aggressor events.
    EventTaker,
    /// A registered non-built-in type (see [`crate::custom`]); its name is in
    /// `AgentGroupConfig::type_name` / `CustomParams::type_name`.
    Custom,
}

impl AgentKind {
    /// The built-in kinds, in declaration order.
    pub const ALL: [AgentKind; 7] = [
        AgentKind::ZeroIntelligence,
        AgentKind::Noise,
        AgentKind::MarketMaker,
        AgentKind::Fundamentalist,
        AgentKind::Chartist,
        AgentKind::RestingPopulation,
        AgentKind::EventTaker,
    ];

    /// The `type:` spelling of the YAML.
    pub fn name(&self) -> &'static str {
        match self {
            AgentKind::ZeroIntelligence => "ZeroIntelligenceAgent",
            AgentKind::Noise => "NoiseTrader",
            AgentKind::MarketMaker => "MarketMaker",
            AgentKind::Fundamentalist => "Fundamentalist",
            AgentKind::Chartist => "Chartist",
            AgentKind::RestingPopulation => "RestingPopulation",
            AgentKind::EventTaker => "event_taker",
            AgentKind::Custom => "<custom>",
        }
    }

    /// The built-in kind with this `type:` spelling.
    pub fn from_name(s: &str) -> Option<AgentKind> {
        AgentKind::ALL.into_iter().find(|k| k.name() == s)
    }

    /// Every `params` key the type accepts (required and optional).
    pub fn accepted_params(&self) -> &'static [&'static str] {
        match self {
            AgentKind::ZeroIntelligence => &[
                "size_notional",
                "inventory_limit_notional",
                "wakeup_rate_per_s",
                "p_limit",
                "p_market",
                "p_cancel",
                "price_offset_bps",
                "max_open_orders",
                "no_resting_limits",
                "market_size_notional",
                "intensity_coupling",
                "metaorders",
            ],
            AgentKind::Noise => &[
                "size_notional",
                "inventory_limit_notional",
                "wakeup_rate_per_s",
                "intensity_coupling",
                "metaorders",
            ],
            AgentKind::MarketMaker => &[
                "gamma",
                "kappa_per_bps",
                "horizon_s",
                "sigma_bps_per_sqrt_s",
                "quote_size_notional",
                "inventory_limit_notional",
                "requote_interval_ms",
                "requote_on_mid_move_bps",
                "max_quote_distance_relative",
                "maker_only",
                "event_requote",
                "inventory_skew",
                "flow_fair",
                "reference_tape",
                "quoting_layer",
            ],
            AgentKind::Fundamentalist => &[
                "size_notional",
                "inventory_limit_notional",
                "wakeup_rate_per_s",
                "perception_noise_bps",
                "threshold_bps",
                "aggressiveness",
                "mispricing_scale_bps",
                "position_target",
            ],
            AgentKind::Chartist => &[
                "size_notional",
                "inventory_limit_notional",
                "wakeup_rate_per_s",
                "fast_ema_s",
                "slow_ema_s",
                "signal_scale_bps",
                "intensity_coupling",
            ],
            AgentKind::RestingPopulation => &[
                "inputs",
                "v_conditioning",
                "v_feed_symbol",
                "deposit_scale",
                "event_response",
                "trade_conditioning",
                "renewal_source",
                "queue_granularity",
                "v_anchor",
                "gap_conditioning",
                "renewal_by_move",
            ],
            AgentKind::EventTaker => &["mode", "inputs", "aggressor_sizes", "arb_conditional"],
            AgentKind::Custom => &[],
        }
    }
}

/// Initial balance of each agent of a group.
#[derive(Clone, Debug, PartialEq)]
pub struct BalanceConfig {
    /// USDT.
    pub quote: Decimal,
    /// USDT *value* of the initial base holding.
    pub base_notional: Decimal,
}

/// Per-group fee override, in units of 10^-8 of the received amount.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GroupFee {
    /// Maker rate (negative is a rebate).
    pub maker_rate_e8: i64,
    /// Taker rate.
    pub taker_rate_e8: i64,
}

// ------------------------------------------------------------------------------ blocks

/// Metaorder (parent order split in children) behaviour of a noise-like group.
#[derive(Clone, Debug, PartialEq)]
pub struct MetaordersConfig {
    /// Tail exponent of the metaorder length.
    pub alpha: f64,
    /// Maximum number of children per metaorder.
    pub l_max: i64,
    /// Child-order rate per second.
    pub child_rate_per_s: f64,
    /// File with the empirical aggressor-size distribution.
    pub aggressor_sizes: FileRef,
}

/// Position-target rule of a fundamentalist.
#[derive(Clone, Debug, PartialEq)]
pub struct PositionTarget {
    /// Mispricing, in basis points, at which the target reaches the inventory limit.
    pub full_limit_at_bps: Decimal,
    /// Mispricing, in basis points, below which no position is taken.
    pub dead_band_bps: Option<Decimal>,
}

/// Event-driven requoting of a market maker.
#[derive(Clone, Debug, PartialEq)]
pub struct EventRequoteConfig {
    /// Whether the block is active.
    pub enabled: bool,
    /// Mid move, in ticks, that triggers a requote.
    pub requote_threshold_ticks: Option<i64>,
    /// Minimum time between requotes, in milliseconds.
    pub min_requote_interval_ms: Option<i64>,
    /// Time after which the maker requotes even without a trigger, in milliseconds.
    pub fallback_interval_ms: Option<i64>,
}

/// Inventory skew of a market maker's quotes.
#[derive(Clone, Debug, PartialEq)]
pub struct InventorySkewConfig {
    /// Whether the block is active.
    pub enabled: bool,
    /// Skew per unit of normalised inventory.
    pub skew_coef: Option<f64>,
    /// Maximum skew, in ticks.
    pub max_skew_ticks: Option<i64>,
    /// Inventory fraction from which the quote size tapers.
    pub size_taper_start: Option<f64>,
}

/// Source of the order flow a market maker uses to move its fair value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlowSource {
    /// The public trade tape.
    PublicTape,
    /// The maker's own fills.
    OwnFills,
}

/// Shape of the price impact of the observed flow.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImpactShape {
    /// Square-root impact.
    Sqrt,
    /// Linear impact.
    Linear,
}

/// Flow-driven fair value of a market maker.
#[derive(Clone, Debug, PartialEq)]
pub struct FlowFairConfig {
    /// Whether the block is active.
    pub enabled: bool,
    /// Flow the fair value reacts to.
    pub flow_source: Option<FlowSource>,
    /// Impact, in basis points, of a reference-size trade.
    pub impact_bps: Option<f64>,
    /// Reference trade size (quote notional) for `impact_bps`.
    pub reference_size_notional: Option<f64>,
    /// Shape of the impact.
    pub impact_shape: Option<ImpactShape>,
    /// Cap on the size ratio entering the impact.
    pub impact_cap: Option<f64>,
    /// `None` = null or absent (both mean "no relaxation").
    pub fair_half_life_ms: Option<i64>,
    /// Maximum deviation of the fair value from the mid, in basis points (`None` = unbounded).
    pub fair_max_dev_bps: Option<f64>,
    /// Scale of the inventory term in the fair value.
    pub inventory_scale: Option<f64>,
}

/// Use of the perpetual's public tape by a market maker.
#[derive(Clone, Debug, PartialEq)]
pub struct ReferenceTapeConfig {
    /// Whether the block is active.
    pub enabled: bool,
    /// Perpetual symbol whose tape is used.
    pub symbol: Option<String>,
    /// Fraction of the tape's moves passed through to the fair value.
    pub pass_through: Option<f64>,
    /// `level_anchor.base_ticks`; presence = on.
    pub level_anchor_base_ticks: Option<i64>,
    /// `reaction_ppm` in `[1, 1e6]`; presence = on.
    pub reaction_ppm: Option<i64>,
}

/// Quote-expiry clause of a quoting layer.
#[derive(Clone, Debug, PartialEq)]
pub struct Clause2ExpiryConfig {
    /// Whether the clause is active.
    pub enabled: bool,
    /// Quote lifetime in milliseconds.
    pub expiry_ms: Option<i64>,
}

/// Quoting layer of a market maker.
#[derive(Clone, Debug, PartialEq)]
pub struct QuotingLayerConfig {
    /// Whether the layer is active.
    pub enabled: bool,
    /// Median of the quote-distance draw, in ticks.
    pub theta_j_median_ticks: Option<i64>,
    /// Shape parameter of the quote-distance draw.
    pub theta_j_sigma: Option<f64>,
    /// Optional quote-expiry clause.
    pub clause2_expiry: Option<Clause2ExpiryConfig>,
}

// ------------------------------------------------------------------------ typed params

/// Parameters of a zero-intelligence group.
#[derive(Clone, Debug, PartialEq)]
pub struct ZiParams {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: DistSpec,
    /// Probability of placing a limit order on a wake-up.
    pub p_limit: f64,
    /// Probability of placing a market order on a wake-up.
    pub p_market: f64,
    /// Probability of cancelling an order on a wake-up.
    pub p_cancel: f64,
    /// Distance of limit prices from the reference, in basis points.
    pub price_offset_bps: DistSpec,
    /// Order size as a quote notional.
    pub size_notional: DistSpec,
    /// Maximum number of open orders.
    pub max_open_orders: i64,
    /// Inventory limit as a quote notional.
    pub inventory_limit_notional: Decimal,
    /// Do not leave limit orders resting.
    pub no_resting_limits: bool,
    /// Size distribution for market orders, if different.
    pub market_size_notional: Option<DistSpec>,
    /// Intraday intensity profile scaling the wake-up rate.
    pub intensity_coupling: Option<FileRef>,
    /// Metaorder behaviour, if enabled.
    pub metaorders: Option<MetaordersConfig>,
}

/// Parameters of a noise-trader group.
#[derive(Clone, Debug, PartialEq)]
pub struct NoiseParams {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: DistSpec,
    /// Order size as a quote notional.
    pub size_notional: DistSpec,
    /// Inventory limit as a quote notional.
    pub inventory_limit_notional: Decimal,
    /// Intraday intensity profile scaling the wake-up rate.
    pub intensity_coupling: Option<FileRef>,
    /// Metaorder behaviour, if enabled.
    pub metaorders: Option<MetaordersConfig>,
}

/// Parameters of a fundamentalist group.
#[derive(Clone, Debug, PartialEq)]
pub struct FundamentalistParams {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: DistSpec,
    /// Noise of the perceived fundamental value, in basis points.
    pub perception_noise_bps: DistSpec,
    /// Mispricing, in basis points, needed to trade.
    pub threshold_bps: DistSpec,
    /// Aggressiveness of the orders.
    pub aggressiveness: f64,
    /// Mispricing scale, in basis points.
    pub mispricing_scale_bps: f64,
    /// Order size as a quote notional.
    pub size_notional: DistSpec,
    /// Inventory limit as a quote notional.
    pub inventory_limit_notional: Decimal,
    /// Position-target rule, if any.
    pub position_target: Option<PositionTarget>,
}

/// Parameters of a chartist group.
#[derive(Clone, Debug, PartialEq)]
pub struct ChartistParams {
    /// Wake-up rate per second.
    pub wakeup_rate_per_s: DistSpec,
    /// Half-lives in seconds (despite the name).
    pub fast_ema_s: DistSpec,
    /// Half-life of the slow average, in seconds.
    pub slow_ema_s: DistSpec,
    /// Signal scale, in basis points.
    pub signal_scale_bps: f64,
    /// Order size as a quote notional.
    pub size_notional: DistSpec,
    /// Inventory limit as a quote notional.
    pub inventory_limit_notional: Decimal,
    /// Intraday intensity profile scaling the wake-up rate.
    pub intensity_coupling: Option<FileRef>,
}

/// Parameters of a market-maker group.
#[derive(Clone, Debug, PartialEq)]
pub struct MarketMakerParams {
    /// Risk aversion.
    pub gamma: DistSpec,
    /// Order-arrival decay per basis point of distance.
    pub kappa_per_bps: Decimal,
    /// Quoting horizon in seconds.
    pub horizon_s: Decimal,
    /// Volatility estimate, in basis points per square-root second.
    pub sigma_bps_per_sqrt_s: f64,
    /// Quote size as a quote notional.
    pub quote_size_notional: DistSpec,
    /// Inventory limit as a quote notional.
    pub inventory_limit_notional: Decimal,
    /// Periodic requote interval, in milliseconds.
    pub requote_interval_ms: i64,
    /// Mid move, in basis points, that triggers a requote.
    pub requote_on_mid_move_bps: f64,
    /// Default 0.05.
    pub max_quote_distance_relative: f64,
    /// Post-only quoting, if the block is present (`Some(enabled)`).
    pub maker_only: Option<bool>,
    /// Event-driven requoting block.
    pub event_requote: Option<EventRequoteConfig>,
    /// Inventory-skew block.
    pub inventory_skew: Option<InventorySkewConfig>,
    /// Flow-driven fair-value block.
    pub flow_fair: Option<FlowFairConfig>,
    /// Reference-tape block.
    pub reference_tape: Option<ReferenceTapeConfig>,
    /// Quoting-layer block.
    pub quoting_layer: Option<QuotingLayerConfig>,
}

impl MarketMakerParams {
    /// Whether `maker_only` is present and enabled.
    pub fn maker_only_enabled(&self) -> bool {
        self.maker_only == Some(true)
    }
    /// Whether `event_requote` is present and enabled.
    pub fn event_requote_enabled(&self) -> bool {
        self.event_requote.as_ref().is_some_and(|b| b.enabled)
    }
    /// Whether `inventory_skew` is present and enabled.
    pub fn inventory_skew_enabled(&self) -> bool {
        self.inventory_skew.as_ref().is_some_and(|b| b.enabled)
    }
    /// Whether `flow_fair` is present and enabled.
    pub fn flow_fair_enabled(&self) -> bool {
        self.flow_fair.as_ref().is_some_and(|b| b.enabled)
    }
    /// Whether `reference_tape` is present and enabled.
    pub fn reference_tape_enabled(&self) -> bool {
        self.reference_tape.as_ref().is_some_and(|b| b.enabled)
    }
    /// Whether `quoting_layer` is present and enabled.
    pub fn quoting_layer_enabled(&self) -> bool {
        self.quoting_layer.as_ref().is_some_and(|b| b.enabled)
    }
}

/// Renewal rule of a RestingPopulation group (YAML `renewal_source`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenewalSource {
    /// `new_level`.
    NewLevel,
    /// `observed`.
    Observed,
    /// `observed_by_move`.
    ObservedByMove,
}

/// Queue-granularity rule of a RestingPopulation group (YAML `queue_granularity.mode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueueGranularity {
    /// `largest_reduce`: candidate orders are taken largest first.
    LargestReduce,
    /// `largest_fit`: the largest candidate that fits is taken.
    LargestFit,
}

/// Anchor of a RestingPopulation group's perpetual conditioning (YAML `v_anchor`).
#[derive(Clone, Debug, PartialEq)]
pub struct VAnchor {
    /// Bound of the deviation, in parts per million.
    pub bound_ppm: i64,
    /// Anchor price, in ticks.
    pub base_ticks: i64,
}

/// Gap conditioning of a RestingPopulation group (YAML `gap_conditioning`).
#[derive(Clone, Debug, PartialEq)]
pub struct GapConditioning {
    /// File with the conditioning data.
    pub file: FileRef,
    /// Anchor price, in ticks.
    pub base_ticks: i64,
}

/// Parameters of a RestingPopulation group.
#[derive(Clone, Debug, PartialEq)]
pub struct RestingParams {
    /// File with the recorded inputs the population is built from.
    pub inputs: FileRef,
    /// Whether the population conditions on the perpetual's public channel.
    pub v_conditioning: bool,
    /// Perpetual symbol of that channel.
    pub v_feed_symbol: Option<String>,
    /// Scale applied to the recorded deposit sizes.
    pub deposit_scale: f64,
    /// `event_response.enabled` (`None` = block absent).
    pub event_response: Option<bool>,
    /// `trade_conditioning.enabled`.
    pub trade_conditioning: Option<bool>,
    /// Renewal rule.
    pub renewal_source: RenewalSource,
    /// Queue-granularity rule, if set.
    pub queue_granularity: Option<QueueGranularity>,
    /// Perpetual anchor, if set.
    pub v_anchor: Option<VAnchor>,
    /// Gap conditioning, if set.
    pub gap_conditioning: Option<GapConditioning>,
    /// File with the data used by `observed_by_move` renewals, if any.
    pub renewal_by_move: Option<FileRef>,
}

impl RestingParams {
    /// Whether the `event_response` block is present and enabled.
    pub fn event_response_enabled(&self) -> bool {
        self.event_response == Some(true)
    }
}

/// Execution mode of an event-taker group (YAML `mode`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventTakerMode {
    /// `children`.
    Children,
    /// `block`.
    Block,
    /// `conditional`.
    Conditional,
}

/// Parameters of an event-taker group.
#[derive(Clone, Debug, PartialEq)]
pub struct EventTakerParams {
    /// Execution mode.
    pub mode: EventTakerMode,
    /// File with the recorded inputs.
    pub inputs: FileRef,
    /// File with the aggressor-size distribution, if used.
    pub aggressor_sizes: Option<FileRef>,
    /// File with the conditional table, if used.
    pub arb_conditional: Option<FileRef>,
}

/// Typed `params` of a group, by agent type.
#[derive(Clone, Debug, PartialEq)]
#[allow(clippy::large_enum_variant)] // built once at load; boxing would change the public field types
pub enum GroupParams {
    /// Zero-intelligence trader.
    ZeroIntelligence(ZiParams),
    /// Noise trader.
    Noise(NoiseParams),
    /// Market maker.
    MarketMaker(MarketMakerParams),
    /// Fundamentalist.
    Fundamentalist(FundamentalistParams),
    /// Chartist.
    Chartist(ChartistParams),
    /// Resting-order population.
    RestingPopulation(RestingParams),
    /// Event taker.
    EventTaker(EventTakerParams),
    /// A custom type validated by its own validator.
    Custom(CustomParams),
}

// ----------------------------------------------------------------------------- the group

/// One entry of the `population` list: a named group of identical agents.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentGroupConfig {
    /// Group name (unique, lower-case).
    pub name: String,
    /// Agent kind.
    pub kind: AgentKind,
    /// The `type:` string as written (`kind.name()` for the built-ins).
    pub type_name: String,
    /// Number of agents in the group.
    pub count: i64,
    /// Name of the latency profile.
    pub latency: String,
    /// Initial balance of each agent.
    pub initial_balance: BalanceConfig,
    /// The `params` mapping exactly as written (this is what the manifest dumps).
    pub params_raw: Value,
    /// Typed parameters.
    pub params: GroupParams,
    /// Minimum interval between L1 deliveries, in milliseconds (0 = every change).
    pub l1_min_interval_ms: i64,
    /// Deliver L1 only when a best price changed.
    pub l1_price_changes_only: bool,
    /// Keep market data in FIFO order despite random latency.
    pub ordered_market_data: bool,
    /// Fee override for this group, if any.
    pub fees: Option<GroupFee>,
    /// Perpetual feed symbol of an `event_taker` group, set by the configuration-level validation.
    pub event_taker_feed: Option<String>,
}

fn valid_group_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// Integer of a config number (floats truncate toward zero).
fn trunc_int(v: &Value, path: &str) -> Result<i64> {
    match v {
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap();
            if !f.is_finite() || f.abs() > 9.0e18 {
                bail!("{path}: cannot convert {f} to int");
            }
            Ok(f.trunc() as i64)
        }
        other => i64_lax(other, path),
    }
}

fn opt_real(o: &Obj, key: &str) -> Result<Option<f64>> {
    match o.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(f64_real(v, &o.p(key))?)),
    }
}

fn opt_strict_int(o: &Obj, key: &str) -> Result<Option<i64>> {
    match o.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(i64_strict(v, &o.p(key))?)),
    }
}

fn in_range(x: f64, lo: f64, hi: f64, lo_incl: bool, hi_incl: bool, path: &str) -> Result<()> {
    let ok_lo = if lo_incl { x >= lo } else { x > lo };
    let ok_hi = if hi_incl { x <= hi } else { x < hi };
    if ok_lo && ok_hi {
        Ok(())
    } else {
        bail!(
            "{path}: {x} is out of range ({}{lo}, {hi}{})",
            if lo_incl { "[" } else { "(" },
            if hi_incl { "]" } else { ")" }
        )
    }
}

fn int_range(x: i64, lo: Option<i64>, hi: Option<i64>, path: &str) -> Result<()> {
    if lo.is_some_and(|l| x < l) || hi.is_some_and(|h| x > h) {
        bail!("{path}: {x} is out of range");
    }
    Ok(())
}

impl MetaordersConfig {
    fn parse(v: &Value, path: &str) -> Result<MetaordersConfig> {
        let o = obj(v, path).map_err(|e| anyhow!("{e}; params.metaorders must be a mapping with exactly the keys alpha, aggressor_sizes, child_rate_per_s, l_max"))?;
        let alpha = f64_real(o.req("alpha")?, &o.p("alpha"))?;
        if alpha.is_nan() || alpha <= 0.0 {
            bail!("params.metaorders.alpha must be a finite number > 0, got {alpha}");
        }
        let l_max = i64_strict(o.req("l_max")?, &o.p("l_max"))?;
        if l_max < 1 {
            bail!("params.metaorders.l_max must be an integer >= 1, got {l_max}");
        }
        let rate = f64_real(o.req("child_rate_per_s")?, &o.p("child_rate_per_s"))?;
        if rate.is_nan() || rate <= 0.0 {
            bail!("params.metaorders.child_rate_per_s must be a finite number > 0, got {rate}");
        }
        let aggressor_sizes = FileRef::parse(o.req("aggressor_sizes")?, &o.p("aggressor_sizes"))?;
        o.finish()?;
        Ok(MetaordersConfig {
            alpha,
            l_max,
            child_rate_per_s: rate,
            aggressor_sizes,
        })
    }
}

fn parse_decimal_param(v: &Value, path: &str) -> Result<Decimal> {
    match v {
        Value::Bool(_) => bail!("{path}: a bool is not a number"),
        other => decimal(other, path),
    }
}

/// Params common reads: a required key.
struct P<'a> {
    o: Obj<'a>,
}

impl<'a> P<'a> {
    fn dist(&self, k: &str) -> Result<DistSpec> {
        DistSpec::parse(self.o.req(k)?, &self.o.p(k))
    }
    fn opt_dist(&self, k: &str) -> Result<Option<DistSpec>> {
        self.o.get(k).map(|v| DistSpec::parse(v, &self.o.p(k))).transpose()
    }
    fn f(&self, k: &str) -> Result<f64> {
        f64_lax(self.o.req(k)?, &self.o.p(k))
    }
    fn dec(&self, k: &str) -> Result<Decimal> {
        parse_decimal_param(self.o.req(k)?, &self.o.p(k))
    }
    fn intensity(&self) -> Result<Option<FileRef>> {
        self.o
            .get("intensity_coupling")
            .map(|v| FileRef::parse(v, "params.intensity_coupling"))
            .transpose()
    }
    fn metaorders(&self) -> Result<Option<MetaordersConfig>> {
        self.o
            .get("metaorders")
            .map(|v| MetaordersConfig::parse(v, "params.metaorders"))
            .transpose()
    }
}

fn enabled_block(raw: &Value, where_: &str) -> Result<bool> {
    let o = obj(raw, where_)?;
    let e = bool_strict(o.req("enabled")?, &o.p("enabled"))?;
    o.finish()?;
    Ok(e)
}

/// Parses the `initial_balance` block of a group: `(quote, base_notional)`, both non-negative.
fn parse_initial_balance(o: &Obj, name: &str) -> Result<(Decimal, Decimal)> {
    let ib = obj(o.req("initial_balance")?, &o.p("initial_balance"))?;
    if let Some(old) = ib.get("base") {
        bail!("initial_balance.base (a base-asset amount) was replaced by base_notional, the USDT value of the initial base holding: write base_notional: <USDT> instead of base: {old}");
    }
    let quote = decimal(ib.req("quote")?, &ib.p("quote"))?;
    let base_notional = decimal(ib.req("base_notional")?, &ib.p("base_notional"))?;
    ib.finish()?;
    if !quote.ge_zero() || !base_notional.ge_zero() {
        bail!("population group {name:?}: initial_balance values must be >= 0");
    }
    Ok((quote, base_notional))
}

/// Parses the optional per-group `fees` override (rates in 1e-8 units).
fn parse_group_fees(o: &Obj) -> Result<Option<GroupFee>> {
    let Some(v) = o.opt("fees") else {
        return Ok(None);
    };
    let fo = obj(v, &o.p("fees"))?;
    let m = i64_lax(fo.req("maker_rate_e8")?, &fo.p("maker_rate_e8"))?;
    let t = i64_lax(fo.req("taker_rate_e8")?, &fo.p("taker_rate_e8"))?;
    fo.finish()?;
    int_range(m, Some(-100_000), Some(100_000_000), &fo.p("maker_rate_e8"))?;
    int_range(t, Some(0), Some(100_000_000), &fo.p("taker_rate_e8"))?;
    if m + t < 0 {
        bail!("maker_rate_e8 ({m}) + taker_rate_e8 ({t}) must not be negative: the maker rebate cannot exceed the taker fee");
    }
    Ok(Some(GroupFee {
        maker_rate_e8: m,
        taker_rate_e8: t,
    }))
}

/// Rejects `params` keys that were replaced by notional-based ones, with a specific message.
fn reject_retired_params(praw: &Map<String, Value>, name: &str) -> Result<()> {
    if praw.contains_key("inventory_limit") {
        bail!("population group {name:?}: params.inventory_limit (a base-asset amount) was replaced by params.inventory_limit_notional, the limit's value in USDT: write inventory_limit_notional: <USDT> instead");
    }
    for (old, new) in [
        ("size", "size_notional"),
        ("quote_size", "quote_size_notional"),
        ("kappa", "kappa_per_bps"),
    ] {
        if praw.contains_key(old) {
            bail!("population group {name:?}: params.{old} was replaced by params.{new}: write {new}: <value in the new unit> instead of {old}");
        }
    }
    Ok(())
}

/// Rejects `params` keys the agent type does not accept.
fn reject_unknown_params(kind: AgentKind, praw: &Map<String, Value>, name: &str, type_s: &str) -> Result<()> {
    let accepted = kind.accepted_params();
    let mut unknown: Vec<&str> = praw
        .keys()
        .map(|k| k.as_str())
        .filter(|k| !accepted.contains(k))
        .collect();
    unknown.sort();
    if !unknown.is_empty() {
        let mut acc: Vec<&str> = accepted.to_vec();
        acc.sort();
        bail!("population group {name:?} (type {type_s:?}): unknown params key(s) {unknown:?}; accepted keys: {acc:?}");
    }
    Ok(())
}

/// `ordered_market_data` is only admitted on RestingPopulation groups and on market makers with an
/// enabled quoting layer, and the quoting layer requires it.
fn check_ordered_market_data(
    kind: AgentKind,
    params: &GroupParams,
    ordered_market_data: bool,
    name: &str,
    type_s: &str,
) -> Result<()> {
    if ordered_market_data {
        let ql = matches!(params, GroupParams::MarketMaker(m) if m.quoting_layer_enabled());
        if kind != AgentKind::RestingPopulation && !ql {
            bail!("population group {name:?} (type {type_s:?}): ordered_market_data: true is only admitted on RestingPopulation groups and on MarketMaker groups with an enabled params.quoting_layer");
        }
    }
    if let GroupParams::MarketMaker(m) = params {
        if m.quoting_layer_enabled() && !ordered_market_data {
            bail!("population group {name:?}: params.quoting_layer requires ordered_market_data: true on the group");
        }
    }
    Ok(())
}

/// Parses the `position_target` block of a fundamentalist.
fn parse_position_target(v: &Value) -> Result<PositionTarget> {
    let w = "params.position_target";
    let b = v.as_object().filter(|m| {
        m.contains_key("full_limit_at_bps") && m.keys().all(|k| k == "full_limit_at_bps" || k == "dead_band_bps")
    });
    let b = b.ok_or_else(|| {
        anyhow!("{w} must be a mapping with the key 'full_limit_at_bps' and, optionally, 'dead_band_bps', got {v}")
    })?;
    let full = parse_decimal_param(&b["full_limit_at_bps"], &format!("{w}.full_limit_at_bps"))?;
    if !full.gt_zero() {
        bail!("{w}.full_limit_at_bps must be a finite number > 0");
    }
    let band = match b.get("dead_band_bps") {
        None => None,
        Some(x) => {
            let d = parse_decimal_param(x, &format!("{w}.dead_band_bps"))?;
            if d.is_negative() {
                bail!("{w}.dead_band_bps must be a finite number >= 0");
            }
            Some(d)
        }
    };
    Ok(PositionTarget {
        full_limit_at_bps: full,
        dead_band_bps: band,
    })
}

/// Reads the `params` of a zero-intelligence group.
fn parse_zi_params(p: &P) -> Result<ZiParams> {
    let no_resting_limits = match p.o.get("no_resting_limits") {
        None => false,
        Some(v) => enabled_block(v, "params.no_resting_limits")?,
    };
    Ok(ZiParams {
        wakeup_rate_per_s: p.dist("wakeup_rate_per_s")?,
        p_limit: p.f("p_limit")?,
        p_market: p.f("p_market")?,
        p_cancel: p.f("p_cancel")?,
        price_offset_bps: p.dist("price_offset_bps")?,
        size_notional: p.dist("size_notional")?,
        max_open_orders: trunc_int(p.o.req("max_open_orders")?, "params.max_open_orders")?,
        inventory_limit_notional: p.dec("inventory_limit_notional")?,
        no_resting_limits,
        market_size_notional: p.opt_dist("market_size_notional")?,
        intensity_coupling: p.intensity()?,
        metaorders: p.metaorders()?,
    })
}

/// Reads the `params` of a noise-trader group.
fn parse_noise_params(p: &P) -> Result<NoiseParams> {
    Ok(NoiseParams {
        wakeup_rate_per_s: p.dist("wakeup_rate_per_s")?,
        size_notional: p.dist("size_notional")?,
        inventory_limit_notional: p.dec("inventory_limit_notional")?,
        intensity_coupling: p.intensity()?,
        metaorders: p.metaorders()?,
    })
}

/// Reads the `params` of a fundamentalist group.
fn parse_fundamentalist_params(p: &P) -> Result<FundamentalistParams> {
    let position_target = p.o.get("position_target").map(parse_position_target).transpose()?;
    Ok(FundamentalistParams {
        wakeup_rate_per_s: p.dist("wakeup_rate_per_s")?,
        perception_noise_bps: p.dist("perception_noise_bps")?,
        threshold_bps: p.dist("threshold_bps")?,
        aggressiveness: p.f("aggressiveness")?,
        mispricing_scale_bps: p.f("mispricing_scale_bps")?,
        size_notional: p.dist("size_notional")?,
        inventory_limit_notional: p.dec("inventory_limit_notional")?,
        position_target,
    })
}

/// Reads the `params` of a chartist group.
fn parse_chartist_params(p: &P) -> Result<ChartistParams> {
    Ok(ChartistParams {
        wakeup_rate_per_s: p.dist("wakeup_rate_per_s")?,
        fast_ema_s: p.dist("fast_ema_s")?,
        slow_ema_s: p.dist("slow_ema_s")?,
        signal_scale_bps: p.f("signal_scale_bps")?,
        size_notional: p.dist("size_notional")?,
        inventory_limit_notional: p.dec("inventory_limit_notional")?,
        intensity_coupling: p.intensity()?,
    })
}

/// Parses and validates the `event_requote` block of a market maker; `w` is the path used in messages.
fn parse_mm_event_requote(v: &Value, w: &str) -> Result<EventRequoteConfig> {
    let b = obj(v, w)?;
    let enabled = bool_strict(b.req("enabled")?, &b.p("enabled"))?;
    let thr = opt_strict_int(&b, "requote_threshold_ticks")?;
    let minr = opt_strict_int(&b, "min_requote_interval_ms")?;
    let fb = opt_strict_int(&b, "fallback_interval_ms")?;
    b.finish()?;
    if let Some(x) = thr {
        int_range(x, Some(1), None, &format!("{w}.requote_threshold_ticks"))?;
    }
    if let Some(x) = minr {
        int_range(x, Some(0), None, &format!("{w}.min_requote_interval_ms"))?;
    }
    if let Some(x) = fb {
        int_range(x, Some(1), None, &format!("{w}.fallback_interval_ms"))?;
    }
    if enabled {
        for (k, x) in [
            ("requote_threshold_ticks", thr),
            ("min_requote_interval_ms", minr),
            ("fallback_interval_ms", fb),
        ] {
            if x.is_none() {
                bail!("{w} is invalid: {k} is required when enabled is true");
            }
        }
    }
    if let (Some(f), Some(m)) = (fb, minr) {
        if f < m {
            bail!("{w} is invalid: fallback_interval_ms ({f}) must be >= min_requote_interval_ms ({m})");
        }
    }
    Ok(EventRequoteConfig {
        enabled,
        requote_threshold_ticks: thr,
        min_requote_interval_ms: minr,
        fallback_interval_ms: fb,
    })
}

/// Parses and validates the `inventory_skew` block of a market maker; `w` is the path used in messages.
fn parse_mm_inventory_skew(v: &Value, w: &str) -> Result<InventorySkewConfig> {
    let b = obj(v, w)?;
    let enabled = bool_strict(b.req("enabled")?, &b.p("enabled"))?;
    let skew_coef = opt_real(&b, "skew_coef")?;
    let max_skew_ticks = opt_strict_int(&b, "max_skew_ticks")?;
    let taper = opt_real(&b, "size_taper_start")?;
    b.finish()?;
    if let Some(x) = skew_coef {
        in_range(x, 0.0, 1000.0, true, true, &format!("{w}.skew_coef"))?;
    }
    if let Some(x) = max_skew_ticks {
        int_range(x, Some(0), None, &format!("{w}.max_skew_ticks"))?;
    }
    if let Some(x) = taper {
        in_range(x, 0.0, 1.0, true, false, &format!("{w}.size_taper_start"))?;
    }
    if enabled && (skew_coef.is_none() || max_skew_ticks.is_none() || taper.is_none()) {
        bail!("{w} is invalid: skew_coef, max_skew_ticks and size_taper_start are required when enabled is true");
    }
    Ok(InventorySkewConfig {
        enabled,
        skew_coef,
        max_skew_ticks,
        size_taper_start: taper,
    })
}

/// Parses and validates the `flow_fair` block of a market maker; `w` is the path used in messages.
fn parse_mm_flow_fair(v: &Value, w: &str) -> Result<FlowFairConfig> {
    let b = obj(v, w)?;
    let enabled = bool_strict(b.req("enabled")?, &b.p("enabled"))?;
    let flow_source = match b.opt("flow_source") {
        None => None,
        Some(v) => Some(match str_strict(v, &b.p("flow_source"))?.as_str() {
            "public_tape" => FlowSource::PublicTape,
            "own_fills" => FlowSource::OwnFills,
            other => bail!("{w}.flow_source: invalid {other:?}"),
        }),
    };
    let impact_bps = opt_real(&b, "impact_bps")?;
    let reference_size_notional = opt_real(&b, "reference_size_notional")?;
    let impact_shape = match b.opt("impact_shape") {
        None => None,
        Some(v) => Some(match str_strict(v, &b.p("impact_shape"))?.as_str() {
            "sqrt" => ImpactShape::Sqrt,
            "linear" => ImpactShape::Linear,
            other => bail!("{w}.impact_shape: invalid {other:?}"),
        }),
    };
    let impact_cap = opt_real(&b, "impact_cap")?;
    let half_life_present = b.has("fair_half_life_ms");
    let fair_half_life_ms = opt_strict_int(&b, "fair_half_life_ms")?;
    let max_dev_present = b.has("fair_max_dev_bps");
    let fair_max_dev_bps = opt_real(&b, "fair_max_dev_bps")?;
    let inventory_scale = opt_real(&b, "inventory_scale")?;
    b.finish()?;
    if let Some(x) = impact_bps {
        in_range(x, 0.0, 100.0, true, true, &format!("{w}.impact_bps"))?;
    }
    if let Some(x) = reference_size_notional {
        in_range(
            x,
            1.0,
            f64::INFINITY,
            true,
            true,
            &format!("{w}.reference_size_notional"),
        )?;
    }
    if let Some(x) = impact_cap {
        in_range(x, 1.0, f64::INFINITY, true, true, &format!("{w}.impact_cap"))?;
    }
    if let Some(x) = fair_half_life_ms {
        int_range(x, Some(1), None, &format!("{w}.fair_half_life_ms"))?;
    }
    if let Some(x) = fair_max_dev_bps {
        in_range(x, 0.0, f64::INFINITY, false, true, &format!("{w}.fair_max_dev_bps"))?;
    }
    if let Some(x) = inventory_scale {
        in_range(x, 0.0, 10.0, true, true, &format!("{w}.inventory_scale"))?;
    }
    if enabled {
        for (k, missing) in [
            ("flow_source", flow_source.is_none()),
            ("impact_bps", impact_bps.is_none()),
            ("reference_size_notional", reference_size_notional.is_none()),
            ("impact_shape", impact_shape.is_none()),
            ("impact_cap", impact_cap.is_none()),
            ("inventory_scale", inventory_scale.is_none()),
            ("fair_half_life_ms", !half_life_present),
            ("fair_max_dev_bps", !max_dev_present),
        ] {
            if missing {
                bail!("{w} is invalid: {k} is required when enabled is true (null allowed for the two nullable ones)");
            }
        }
    }
    Ok(FlowFairConfig {
        enabled,
        flow_source,
        impact_bps,
        reference_size_notional,
        impact_shape,
        impact_cap,
        fair_half_life_ms,
        fair_max_dev_bps,
        inventory_scale,
    })
}

/// Parses and validates the `reference_tape` block of a market maker; `w` is the path used in messages.
fn parse_mm_reference_tape(v: &Value, w: &str) -> Result<ReferenceTapeConfig> {
    let b = obj(v, w)?;
    let enabled = bool_strict(b.req("enabled")?, &b.p("enabled"))?;
    let symbol = match b.opt("symbol") {
        None => None,
        Some(v) => Some(non_empty_str(v, &b.p("symbol"))?),
    };
    let pass_through = opt_real(&b, "pass_through")?;
    let level_anchor = match b.get("level_anchor") {
        None => None,
        Some(v) => {
            let lo = obj(v, &format!("{w}.level_anchor"))
                .map_err(|e| anyhow!("{e}; must be a mapping {{base_ticks: int}}"))?;
            let bt = i64_strict(lo.req("base_ticks")?, &lo.p("base_ticks"))?;
            lo.finish()?;
            Some(bt)
        }
    };
    let reaction_ppm = match b.get("reaction_ppm") {
        None => None,
        Some(Value::Null) => {
            bail!("{w}.reaction_ppm: must be an integer in [1, 1000000], got null")
        }
        Some(v) => Some(i64_strict(v, &b.p("reaction_ppm"))?),
    };
    b.finish()?;
    if let Some(x) = pass_through {
        in_range(x, 0.0, 2.0, true, true, &format!("{w}.pass_through"))?;
    }
    if let Some(x) = reaction_ppm {
        int_range(x, Some(1), Some(1_000_000), &format!("{w}.reaction_ppm"))?;
    }
    if enabled {
        if symbol.is_none() {
            bail!("{w} is invalid: symbol is required when enabled is true");
        }
        if pass_through.is_none() {
            bail!("{w} is invalid: pass_through is required when enabled is true");
        }
    } else if level_anchor.is_some() {
        bail!("{w} is invalid: level_anchor requires enabled: true");
    }
    if reaction_ppm.is_some() && level_anchor.is_some() {
        bail!("{w} is invalid: reaction_ppm and level_anchor are incompatible");
    }
    Ok(ReferenceTapeConfig {
        enabled,
        symbol,
        pass_through,
        level_anchor_base_ticks: level_anchor,
        reaction_ppm,
    })
}

/// Parses and validates the `quoting_layer` block of a market maker; `w` is the path used in messages.
fn parse_mm_quoting_layer(v: &Value, w: &str) -> Result<QuotingLayerConfig> {
    let b = obj(v, w)?;
    let enabled = bool_strict(b.req("enabled")?, &b.p("enabled"))?;
    let theta_j_median_ticks = opt_strict_int(&b, "theta_j_median_ticks")?;
    let theta_j_sigma = opt_real(&b, "theta_j_sigma")?;
    let clause2 = match b.get("clause2_expiry") {
        None => None,
        Some(Value::Null) => bail!("{w}.clause2_expiry: must be a mapping (omit the key to leave it off)"),
        Some(v) => {
            let co = obj(v, &format!("{w}.clause2_expiry"))?;
            let ce = bool_strict(co.req("enabled")?, &co.p("enabled"))?;
            let ms = opt_strict_int(&co, "expiry_ms")?;
            co.finish()?;
            if let Some(x) = ms {
                int_range(x, Some(1), None, &format!("{w}.clause2_expiry.expiry_ms"))?;
            }
            if ce && ms.is_none() {
                bail!("{w}.clause2_expiry: expiry_ms is required when enabled is true");
            }
            Some(Clause2ExpiryConfig {
                enabled: ce,
                expiry_ms: ms,
            })
        }
    };
    b.finish()?;
    if let Some(x) = theta_j_median_ticks {
        int_range(x, Some(1), None, &format!("{w}.theta_j_median_ticks"))?;
    }
    if let Some(x) = theta_j_sigma {
        in_range(x, 0.0, f64::INFINITY, true, true, &format!("{w}.theta_j_sigma"))?;
    }
    if enabled {
        if theta_j_median_ticks.is_none() || theta_j_sigma.is_none() {
            bail!("{w} is invalid: theta_j_median_ticks and theta_j_sigma are required when enabled is true");
        }
    } else if clause2.as_ref().is_some_and(|c| c.enabled) {
        bail!("{w} is invalid: clause2_expiry.enabled requires quoting_layer.enabled: true");
    }
    Ok(QuotingLayerConfig {
        enabled,
        theta_j_median_ticks,
        theta_j_sigma,
        clause2_expiry: clause2,
    })
}

/// Cross-block rules of a market maker: `flow_fair`, `reference_tape` and `quoting_layer` need
/// the blocks they build on to be present and enabled.
fn check_mm_coherence(mm: &MarketMakerParams, name: &str) -> Result<()> {
    let wh = |b: &str| format!("population group {name:?}: params.{b}");
    if mm.flow_fair_enabled() {
        let w = wh("flow_fair");
        for (b, on) in [
            ("maker_only", mm.maker_only_enabled()),
            ("event_requote", mm.event_requote_enabled()),
        ] {
            if !on {
                bail!("{w} requires params.{b} to be present and enabled");
            }
        }
        if mm.inventory_skew_enabled() {
            bail!("{w} requires params.inventory_skew to be absent or disabled");
        }
    }
    if mm.reference_tape_enabled() && !mm.flow_fair_enabled() {
        bail!(
            "{} requires params.flow_fair to be present and enabled",
            wh("reference_tape")
        );
    }
    if mm.quoting_layer_enabled() {
        for (b, on) in [
            ("maker_only", mm.maker_only_enabled()),
            ("event_requote", mm.event_requote_enabled()),
            ("flow_fair", mm.flow_fair_enabled()),
        ] {
            if !on {
                bail!("{} requires params.{b} to be present and enabled", wh("quoting_layer"));
            }
        }
    }
    Ok(())
}

/// Parses the optional blocks and the scalar parameters of a market maker, then checks the rules
/// that tie the blocks together. Blocks are read in a fixed order, so the first error reported is
/// stable.
fn parse_mm_blocks(p: &P, name: &str) -> Result<MarketMakerParams> {
    let o = &p.o;
    let wh = |b: &str| format!("population group {name:?}: params.{b}");
    let maker_only = o
        .get("maker_only")
        .map(|v| enabled_block(v, &wh("maker_only")))
        .transpose()?;

    let event_requote = o
        .get("event_requote")
        .map(|v| parse_mm_event_requote(v, &wh("event_requote")))
        .transpose()?;

    let inventory_skew = o
        .get("inventory_skew")
        .map(|v| parse_mm_inventory_skew(v, &wh("inventory_skew")))
        .transpose()?;

    let flow_fair = o
        .get("flow_fair")
        .map(|v| parse_mm_flow_fair(v, &wh("flow_fair")))
        .transpose()?;

    let reference_tape = o
        .get("reference_tape")
        .map(|v| parse_mm_reference_tape(v, &wh("reference_tape")))
        .transpose()?;

    let quoting_layer = o
        .get("quoting_layer")
        .map(|v| parse_mm_quoting_layer(v, &wh("quoting_layer")))
        .transpose()?;

    let mm = MarketMakerParams {
        gamma: p.dist("gamma")?,
        kappa_per_bps: p.dec("kappa_per_bps")?,
        horizon_s: p.dec("horizon_s")?,
        sigma_bps_per_sqrt_s: p.f("sigma_bps_per_sqrt_s")?,
        quote_size_notional: p.dist("quote_size_notional")?,
        inventory_limit_notional: p.dec("inventory_limit_notional")?,
        requote_interval_ms: trunc_int(o.req("requote_interval_ms")?, &o.p("requote_interval_ms"))?,
        requote_on_mid_move_bps: p.f("requote_on_mid_move_bps")?,
        max_quote_distance_relative: match o.get("max_quote_distance_relative") {
            None => 0.05,
            Some(v) => f64_lax(v, &o.p("max_quote_distance_relative"))?,
        },
        maker_only,
        event_requote,
        inventory_skew,
        flow_fair,
        reference_tape,
        quoting_layer,
    };

    check_mm_coherence(&mm, name)?;
    Ok(mm)
}

/// Reads a key that must be a mapping if present (`hint` documents the expected shape).
fn optional_mapping<'a>(o: &'a Obj, pre: &str, k: &str, hint: &str) -> Result<Option<&'a Value>> {
    match o.get(k) {
        None => Ok(None),
        Some(v @ Value::Object(_)) => Ok(Some(v)),
        Some(other) => bail!("{pre}: {k}: must be a mapping {hint}, got {}", describe(other)),
    }
}

/// Parses `params.queue_granularity` of a RestingPopulation group.
fn parse_queue_granularity(v: &Value, pre: &str) -> Result<QueueGranularity> {
    let q = obj(v, "params.queue_granularity")?;
    let m = match str_strict(q.req("mode")?, "params.queue_granularity.mode")?.as_str() {
        "largest_reduce" => QueueGranularity::LargestReduce,
        "largest_fit" => QueueGranularity::LargestFit,
        other => bail!("{pre}: queue_granularity.mode invalid {other:?}"),
    };
    q.finish()?;
    Ok(m)
}

/// Parses `params.v_anchor` of a RestingPopulation group.
fn parse_v_anchor(v: &Value, pre: &str) -> Result<VAnchor> {
    let a = obj(v, "params.v_anchor")?;
    let bound_ppm = i64_strict(a.req("bound_ppm")?, "params.v_anchor.bound_ppm")?;
    if bound_ppm <= 0 {
        bail!("{pre}: v_anchor.bound_ppm must be > 0");
    }
    let base_ticks = i64_strict(a.req("base_ticks")?, "params.v_anchor.base_ticks")?;
    a.finish()?;
    Ok(VAnchor { bound_ppm, base_ticks })
}

/// Parses `params.gap_conditioning` of a RestingPopulation group.
fn parse_gap_conditioning(v: &Value) -> Result<GapConditioning> {
    let g = obj(v, "params.gap_conditioning")?;
    let path = non_empty_str(g.req("path")?, "params.gap_conditioning.path")?;
    let sha256 = non_empty_str(g.req("sha256")?, "params.gap_conditioning.sha256")?;
    let base_ticks = i64_strict(g.req("base_ticks")?, "params.gap_conditioning.base_ticks")?;
    g.finish()?;
    Ok(GapConditioning {
        file: FileRef { path, sha256 },
        base_ticks,
    })
}

/// Which optional blocks of a RestingPopulation group are present, for the cross-block rules.
struct RestingCoherence {
    v_conditioning: bool,
    v_feed_present: bool,
    v_feed_symbol_set: bool,
    v_anchor: bool,
    event_response: Option<bool>,
    gap_conditioning: bool,
    trade_conditioning: Option<bool>,
    renewal_source: RenewalSource,
    renewal_by_move: bool,
}

/// Cross-block rules of a RestingPopulation group.
fn check_resting_coherence(c: &RestingCoherence, pre: &str) -> Result<()> {
    if c.v_conditioning && !c.v_feed_symbol_set {
        bail!("{pre}: v_feed_symbol is required when v_conditioning is true");
    }
    if !c.v_conditioning && c.v_feed_present {
        bail!("{pre}: v_feed_symbol is forbidden when v_conditioning is false");
    }
    if c.v_anchor && !c.v_conditioning {
        bail!("{pre}: v_anchor requires v_conditioning: true (the public perpetual channel)");
    }
    let ev_on = c.event_response == Some(true);
    if ev_on && !c.v_conditioning {
        bail!("{pre}: event_response.enabled requires v_conditioning: true");
    }
    if c.gap_conditioning {
        if !c.v_conditioning {
            bail!("{pre}: gap_conditioning requires v_conditioning: true");
        }
        if !ev_on {
            bail!("{pre}: gap_conditioning requires event_response.enabled: true");
        }
        if c.trade_conditioning == Some(true) {
            bail!("{pre}: gap_conditioning does not admit trade_conditioning.enabled: true in the same group");
        }
    }
    let by_move = c.renewal_source == RenewalSource::ObservedByMove;
    if by_move && !c.renewal_by_move {
        bail!("{pre}: renewal_by_move is required with renewal_source: observed_by_move");
    }
    if !by_move && c.renewal_by_move {
        bail!("{pre}: renewal_by_move is forbidden unless renewal_source: observed_by_move");
    }
    if by_move && !ev_on {
        bail!("{pre}: renewal_source: observed_by_move requires event_response.enabled: true");
    }
    Ok(())
}

/// Parses and validates the `params` of a RestingPopulation group; cross-block rules are checked
/// after every block was read.
fn parse_resting(p: &P, name: &str) -> Result<RestingParams> {
    let o = &p.o;
    let pre = format!("population group {name:?}: params is invalid");
    let inputs = FileRef::parse(o.req("inputs")?, &o.p("inputs")).map_err(|e| anyhow!("{pre}: {e}"))?;
    let v_conditioning = bool_strict(o.req("v_conditioning")?, &o.p("v_conditioning"))?;
    let v_feed_present = o.has("v_feed_symbol");
    let v_feed_symbol = match o.get("v_feed_symbol") {
        None | Some(Value::Null) => None,
        Some(v) => Some(non_empty_str(v, &o.p("v_feed_symbol"))?),
    };
    let deposit_scale = f64_real(o.req("deposit_scale")?, &o.p("deposit_scale"))?;
    if deposit_scale.is_nan() || deposit_scale <= 0.0 {
        bail!("{pre}: deposit_scale must be > 0");
    }
    let event_response = match o.get("event_response") {
        None | Some(Value::Null) => None,
        Some(v) => Some(enabled_block(v, "params.event_response")?),
    };
    let mapping = |k: &str, hint: &str| optional_mapping(o, &pre, k, hint);
    let trade_conditioning = mapping("trade_conditioning", "{enabled: bool}")?
        .map(|v| enabled_block(v, "params.trade_conditioning"))
        .transpose()?;
    let renewal_source = match o.get("renewal_source") {
        None => RenewalSource::NewLevel,
        Some(v) => match str_strict(v, &o.p("renewal_source"))?.as_str() {
            "new_level" => RenewalSource::NewLevel,
            "observed" => RenewalSource::Observed,
            "observed_by_move" => RenewalSource::ObservedByMove,
            other => bail!("{pre}: renewal_source: invalid {other:?}"),
        },
    };
    let queue_granularity = mapping("queue_granularity", "{mode: largest_reduce | largest_fit}")?
        .map(|v| parse_queue_granularity(v, &pre))
        .transpose()?;
    let v_anchor = mapping("v_anchor", "{bound_ppm: int > 0, base_ticks: int}")?
        .map(|v| parse_v_anchor(v, &pre))
        .transpose()?;
    let gap_conditioning = mapping("gap_conditioning", "{path: str, sha256: str, base_ticks: int}")?
        .map(parse_gap_conditioning)
        .transpose()?;
    let renewal_by_move = match mapping("renewal_by_move", "{path: str, sha256: str}")? {
        None => None,
        Some(v) => Some(FileRef::parse(v, "params.renewal_by_move")?),
    };

    let coherence = RestingCoherence {
        v_conditioning,
        v_feed_present,
        v_feed_symbol_set: v_feed_symbol.is_some(),
        v_anchor: v_anchor.is_some(),
        event_response,
        gap_conditioning: gap_conditioning.is_some(),
        trade_conditioning,
        renewal_source,
        renewal_by_move: renewal_by_move.is_some(),
    };
    check_resting_coherence(&coherence, &pre)?;
    Ok(RestingParams {
        inputs,
        v_conditioning,
        v_feed_symbol,
        deposit_scale,
        event_response,
        trade_conditioning,
        renewal_source,
        queue_granularity,
        v_anchor,
        gap_conditioning,
        renewal_by_move,
    })
}

fn parse_event_taker(p: &P, name: &str) -> Result<EventTakerParams> {
    let o = &p.o;
    let pre = format!("population group {name:?}: params is invalid");
    let mode = match str_strict(o.req("mode")?, &o.p("mode"))?.as_str() {
        "children" => EventTakerMode::Children,
        "block" => EventTakerMode::Block,
        "conditional" => EventTakerMode::Conditional,
        other => bail!("{pre}: mode: invalid {other:?}"),
    };
    let inputs = FileRef::parse(o.req("inputs")?, &o.p("inputs")).map_err(|e| anyhow!("{pre}: {e}"))?;
    let aggressor_sizes = match o.opt("aggressor_sizes") {
        None => None,
        Some(v) => Some(FileRef::parse(v, "params.aggressor_sizes")?),
    };
    let arb_present = o.has("arb_conditional");
    let arb_conditional = match o.opt("arb_conditional") {
        None => None,
        Some(v) => Some(FileRef::parse(v, "params.arb_conditional")?),
    };
    if mode == EventTakerMode::Children && aggressor_sizes.is_none() {
        bail!("{pre}: aggressor_sizes is required with mode: children");
    }
    if mode != EventTakerMode::Children && aggressor_sizes.is_some() {
        bail!("{pre}: aggressor_sizes is forbidden with mode: block/conditional");
    }
    if mode == EventTakerMode::Conditional && arb_conditional.is_none() {
        bail!("{pre}: arb_conditional is required with mode: conditional");
    }
    if mode != EventTakerMode::Conditional && arb_present {
        bail!("{pre}: arb_conditional is forbidden with mode: children/block");
    }
    Ok(EventTakerParams {
        mode,
        inputs,
        aggressor_sizes,
        arb_conditional,
    })
}

impl AgentGroupConfig {
    /// Parses one group of the population.
    ///
    /// # Errors
    /// If the mapping is malformed, uses a retired or unknown key, or breaks a rule of its type.
    pub fn parse(v: &Value, path: &str) -> Result<AgentGroupConfig> {
        Self::parse_with(v, path, None)
    }

    /// [`AgentGroupConfig::parse`] that also accepts the custom types of `types`.
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn parse_with(v: &Value, path: &str, types: Option<&dyn CustomAgentTypes>) -> Result<AgentGroupConfig> {
        let o = obj(v, path)?;
        let name = str_strict(o.req("name")?, &o.p("name"))?;
        if !valid_group_name(&name) {
            bail!("{path}.name {name:?} must match ^[a-z0-9][a-z0-9_-]*$");
        }
        let type_s = str_strict(o.req("type")?, &o.p("type"))?;
        let count = i64_lax(o.req("count")?, &o.p("count"))?;
        if count <= 0 {
            bail!("population group {name:?}: count must be > 0, got {count}");
        }
        let latency = str_strict(o.req("latency")?, &o.p("latency"))?;
        let (quote, base_notional) = parse_initial_balance(&o, &name)?;
        let params_raw = match o.get("params") {
            None => Value::Object(Default::default()),
            Some(v @ Value::Object(_)) => v.clone(),
            Some(other) => bail!("{path}.params: expected a mapping, got {}", describe(other)),
        };
        let l1_min = match o.get("l1_min_interval_ms") {
            None => 0,
            Some(v) => i64_lax(v, &o.p("l1_min_interval_ms"))?,
        };
        if l1_min < 0 {
            bail!("population group {name:?}: l1_min_interval_ms must be >= 0");
        }
        let flag = |k: &str| -> Result<bool> {
            match o.get(k) {
                None => Ok(false),
                Some(v) => bool_strict(v, &o.p(k)),
            }
        };
        let l1_price_changes_only = flag("l1_price_changes_only")?;
        let ordered_market_data = flag("ordered_market_data")?;
        let fees = parse_group_fees(&o)?;
        o.finish()?;

        let praw = params_raw.as_object().unwrap();
        if let Some(types) = types.filter(|t| AgentKind::from_name(&type_s).is_none() && t.is_custom_type(&type_s)) {
            let info = types
                .validate_custom_params(&type_s, &name, &params_raw)
                .map_err(|e| anyhow!("population group {name:?} (type {type_s:?}): {e:#}"))?;
            return Ok(AgentGroupConfig {
                name,
                kind: AgentKind::Custom,
                type_name: type_s.clone(),
                count,
                latency,
                initial_balance: BalanceConfig { quote, base_notional },
                params: GroupParams::Custom(CustomParams {
                    type_name: type_s,
                    params: params_raw.clone(),
                    info,
                }),
                params_raw,
                l1_min_interval_ms: l1_min,
                l1_price_changes_only,
                ordered_market_data,
                fees,
                event_taker_feed: None,
            });
        }
        reject_retired_params(praw, &name)?;
        let kind = AgentKind::from_name(&type_s).ok_or_else(|| {
            let mut valid: Vec<String> = AgentKind::ALL.iter().map(|k| k.name().to_string()).collect();
            if let Some(t) = types {
                valid.extend(t.custom_type_names());
            }
            valid.sort();
            anyhow!("population group {name:?}: unknown agent type {type_s:?}; valid types: {valid:?}")
        })?;
        reject_unknown_params(kind, praw, &name, &type_s)?;

        let p = P {
            o: obj(&params_raw, "params")?,
        };
        let ctx = |e: anyhow::Error| anyhow!("population group {name:?}: {e:#}");
        let params = match kind {
            AgentKind::ZeroIntelligence => GroupParams::ZeroIntelligence(parse_zi_params(&p).map_err(ctx)?),
            AgentKind::Noise => GroupParams::Noise(parse_noise_params(&p).map_err(ctx)?),
            AgentKind::Fundamentalist => GroupParams::Fundamentalist(parse_fundamentalist_params(&p).map_err(ctx)?),
            AgentKind::Chartist => GroupParams::Chartist(parse_chartist_params(&p).map_err(ctx)?),
            AgentKind::MarketMaker => GroupParams::MarketMaker(parse_mm_blocks(&p, &name)?),
            AgentKind::RestingPopulation => {
                if count != 1 {
                    bail!("population group {name:?}: a RestingPopulation group is a single agent, count must be 1, got {count}");
                }
                if l1_min != 0 {
                    bail!("population group {name:?}: a RestingPopulation group needs the unconflated L1 (l1_min_interval_ms: 0)");
                }
                let rp = parse_resting(&p, &name)?;
                if !ordered_market_data {
                    bail!("population group {name:?}: a RestingPopulation group needs ordered_market_data: true");
                }
                if latency != "default" {
                    bail!(
                        "population group {name:?}: a RestingPopulation group needs latency: default, got {latency:?}"
                    );
                }
                GroupParams::RestingPopulation(rp)
            }
            AgentKind::EventTaker => {
                if count != 1 {
                    bail!("population group {name:?}: an event_taker group is a single agent, count must be 1, got {count}");
                }
                if l1_min != 0 || l1_price_changes_only {
                    bail!("population group {name:?}: an event_taker group needs the unconflated L1 (l1_min_interval_ms: 0, l1_price_changes_only: false)");
                }
                GroupParams::EventTaker(parse_event_taker(&p, &name)?)
            }
            AgentKind::Custom => unreachable!("custom types return above"),
        };

        check_ordered_market_data(kind, &params, ordered_market_data, &name, &type_s)?;

        Ok(AgentGroupConfig {
            name,
            kind,
            type_name: kind.name().to_string(),
            count,
            latency,
            initial_balance: BalanceConfig { quote, base_notional },
            params_raw,
            params,
            l1_min_interval_ms: l1_min,
            l1_price_changes_only,
            ordered_market_data,
            fees,
            event_taker_feed: None,
        })
    }

    /// `reference_tape.enabled` of a market maker.
    pub fn reference_tape_enabled(&self) -> bool {
        matches!(&self.params, GroupParams::MarketMaker(m) if m.reference_tape_enabled())
    }

    /// `reference_tape.level_anchor.base_ticks` of an enabled market-maker block (X2 B).
    pub fn level_anchor_base_ticks(&self) -> Option<i64> {
        match &self.params {
            GroupParams::MarketMaker(m) if m.reference_tape_enabled() => {
                m.reference_tape.as_ref().and_then(|r| r.level_anchor_base_ticks)
            }
            _ => None,
        }
    }

    /// The perpetual symbol whose public trade feed this group asks for, if any.
    pub fn reference_feed_symbol(&self) -> Option<String> {
        match &self.params {
            GroupParams::EventTaker(_) => self.event_taker_feed.clone(),
            GroupParams::MarketMaker(m) if m.reference_tape_enabled() => {
                m.reference_tape.as_ref().and_then(|r| r.symbol.clone())
            }
            GroupParams::RestingPopulation(r) if r.v_conditioning => r.v_feed_symbol.clone(),
            GroupParams::Custom(c) => c.info.reference_feed_symbol.clone(),
            _ => None,
        }
    }

    /// JSON form of the group, as written to the manifest.
    pub fn dump(&self) -> Value {
        let mut m = serde_json::Map::new();
        m.insert("name".into(), json!(self.name));
        m.insert("type".into(), json!(self.type_name));
        m.insert("count".into(), json!(self.count));
        m.insert("latency".into(), json!(self.latency));
        m.insert(
            "initial_balance".into(),
            json!({"quote": self.initial_balance.quote.to_canonical_string(), "base_notional": self.initial_balance.base_notional.to_canonical_string()}),
        );
        m.insert("params".into(), self.params_raw.clone());
        m.insert("l1_min_interval_ms".into(), json!(self.l1_min_interval_ms));
        if self.l1_price_changes_only {
            m.insert("l1_price_changes_only".into(), json!(true));
        }
        if self.ordered_market_data {
            m.insert("ordered_market_data".into(), json!(true));
        }
        m.insert(
            "fees".into(),
            match &self.fees {
                None => Value::Null,
                Some(f) => json!({"maker_rate_e8": f.maker_rate_e8, "taker_rate_e8": f.taker_rate_e8}),
            },
        );
        Value::Object(m)
    }
}
