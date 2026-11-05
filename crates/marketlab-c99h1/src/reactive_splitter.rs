//! The `reactive_splitter` behaviour: a taker that reacts to the recent move of a perpetual
//! reference feed and splits one parent order into a run of same-direction children, spaced by
//! public tape events. With `sweep_through` the parent starts with a residual sweep of the thin
//! touch as its first child.
//!
//! A trigger fires when the reference moves by `theta` within the window; the parent then starts
//! with probability `p_start`, its length is drawn from a run-length survival table, and it aborts if
//! the reference moves back by `abort`. Supported: `child_spacing: events`, `sweep_through` (on or
//! off) and neutral fair-value keys; `child_spacing: time` and non-neutral fair-value keys are
//! rejected when the parameters are read.
//! Draw order per parent (stream `"reactive_splitter"`): `random()` (start) and, if it starts,
//! `random()` (length); per child `random()` (size, +1 for a two-draw sweep) then `random()` (gap).

use crate::diag::DiagHandle;
use crate::num::*;
use anyhow::{anyhow, bail, Result};
use marketlab_agents::common::{
    base_fee_units, clip_size, floor_div, headroom_lots, lots_for, min_sendable_lots, sample, submit,
};
use marketlab_agents::fast_tracking::{basis_step, ceil_ticks, floor_ticks, SC};
use marketlab_agents::{AgentEnv, AgentRng, Draws};
use marketlab_config::{load_quantile_grid, AgentGroupConfig, Dist};
use marketlab_core::fxhash::FxHashMap;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, Subscribe};
use marketlab_core::types::*;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::Arc;

const NS_PER_MS: i64 = 1_000_000;
const ORDER_WINDOW_NS: i64 = 10_000_000_000;
const HARD_ORDER_CAP: i64 = 90;
const PPM: i64 = 1_000_000;

/// Pooled real P(L >= l), l = 1..30.
pub const POOLED_RUN_SURVIVAL: [f64; 30] = [
    1.0, 0.59, 0.42, 0.32, 0.26, 0.22, 0.18, 0.14, 0.12, 0.10, 0.085, 0.07, 0.06, 0.052, 0.045, 0.04, 0.035, 0.03,
    0.026, 0.019, 0.016, 0.014, 0.012, 0.010, 0.009, 0.008, 0.007, 0.006, 0.0055, 0.005,
];
/// Pooled real P(G >= g), g = 0..30.
pub const POOLED_GAP_SURVIVAL: [f64; 31] = [
    1.0, 0.689, 0.546, 0.448, 0.373, 0.315, 0.269, 0.233, 0.201, 0.177, 0.156, 0.138, 0.123, 0.109, 0.098, 0.088,
    0.079, 0.072, 0.065, 0.059, 0.054, 0.050, 0.046, 0.042, 0.039, 0.036, 0.033, 0.031, 0.028, 0.027, 0.025,
];

const PARAM_KEYS: &[&str] = &[
    "behaviour",
    "theta_bps",
    "abort_bps",
    "child_spacing",
    "gap_events_table",
    "gap_cap",
    "gap_timeout_ms",
    "window_ms",
    "refractory_ms",
    "p_start",
    "l_max",
    "child_rate_per_s",
    "run_length_survival",
    "inventory_limit_notional",
    "max_orders_per_10s",
    "reference_symbol",
    "sweep_through",
    "sweep_thin_lots",
    "sweep_wait_ms",
    "sweep_min_notional",
    "sweep_basis_half_life_ms",
    // endo_fair keys (ENDO_KEYS): accepted only at their neutral value
    "perp_weight_fast",
    "perp_slow_half_life_ms",
    "perp_slow2_half_life_ms",
    "perp_slow2_share",
    "flow_kappa_bps",
    "flow_half_life_ms",
    "flow_cap_bps",
    "qi_ticks",
];

/// A survival table as integers in parts per million, extended geometrically to `l_max` entries.
fn survival_ppm(table: &[f64], l_max: usize) -> Result<Vec<i64>> {
    let mut s: Vec<f64> = table.to_vec();
    if s.is_empty() || s[0] != 1.0 {
        bail!("reactive_splitter: run_length_survival must start with 1 (P(L >= 1))");
    }
    if s.iter().any(|x| !(0.0 < *x && *x <= 1.0)) || s.windows(2).any(|w| w[1] > w[0]) {
        bail!("reactive_splitter: run_length_survival must be non-increasing in (0, 1]");
    }
    let ratio = if s.len() >= 2 {
        s[s.len() - 1] / s[s.len() - 2]
    } else {
        0.5
    };
    while s.len() < l_max {
        let last = *s.last().unwrap();
        s.push(last * ratio);
    }
    Ok(s.iter()
        .take(l_max)
        .map(|x| (x * PPM as f64).round_ties_even() as i64)
        .collect())
}

fn table_of(spec: &Value, key: &str, default: &[f64]) -> Result<Vec<f64>> {
    match spec.get(key) {
        None => Ok(default.to_vec()),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| {
                x.as_f64()
                    .ok_or_else(|| anyhow!("reactive_splitter: {key} must be a list of numbers"))
            })
            .collect(),
        Some(_) => bail!("reactive_splitter: {key} must be a list of numbers"),
    }
}

/// Validates the fair-value keys and requires every one to be neutral (non-neutral values are not
/// supported).
fn endo_check(spec: &Value) -> Result<()> {
    let w = get_f64(spec, "perp_weight_fast", 1.0)?;
    if !(0.0 < w && w <= 1.0) || (w * 1000.0).round_ties_even() < 1.0 {
        bail!("endo fair: perp_weight_fast must be in (0, 1] (resolution 1e-3)");
    }
    let hs1 = get_f64(spec, "perp_slow_half_life_ms", 0.0)?;
    let hs2 = get_f64(spec, "perp_slow2_half_life_ms", 0.0)?;
    let a2 = get_f64(spec, "perp_slow2_share", 0.0)?;
    if hs1 < 0.0 || hs2 < 0.0 || !(0.0..1.0).contains(&a2) {
        bail!("endo fair: half-lives must be >= 0 and perp_slow2_share in [0, 1)");
    }
    let w_milli = (w * 1000.0).round_ties_even() as i64;
    if w_milli < 1000 && hs1 <= 0.0 {
        bail!("endo fair: perp_weight_fast < 1 requires perp_slow_half_life_ms > 0");
    }
    let kappa = get_f64(spec, "flow_kappa_bps", 0.0)?;
    if kappa < 0.0 {
        bail!("endo fair: flow_kappa_bps must be >= 0");
    }
    let qi = get_int(spec, "qi_ticks", 0)?;
    if qi < 0 {
        bail!("endo fair: qi_ticks must be an integer >= 0");
    }
    if w_milli != 1000 || (kappa * 1000.0).round_ties_even() as i64 != 0 || qi != 0 {
        bail!("reactive_splitter: the endogenous partial fair (perp_weight_fast < 1, flow_kappa_bps > 0, qi_ticks > 0) is not supported");
    }
    Ok(())
}

/// The group-level inputs taken from the configuration group the behaviour replaces: the USDT size
/// distribution and the inventory limit.
#[derive(Clone, Debug)]
pub struct GroupInputs {
    /// Child size distribution, in USDT notional.
    pub size_notional: Dist,
    /// Inventory limit in USDT notional, if the group defines one.
    pub inventory_limit_notional: Option<Q>,
}

/// Parses a raw `{dist: ...}` USDT distribution of the config (empirical grids are read and
/// checked here).
///
/// # Errors
/// Fails on an unknown distribution or a missing parameter.
pub fn parse_usdt_dist(v: &Value) -> Result<Dist> {
    let o = v.as_object().ok_or_else(|| anyhow!("distribution must be a mapping"))?;
    let f = |k: &str| {
        o.get(k)
            .and_then(|x| x.as_f64())
            .ok_or_else(|| anyhow!("distribution: missing numeric {k}"))
    };
    Ok(match o.get("dist").and_then(|d| d.as_str()) {
        Some("empirical") => {
            let path = o
                .get("path")
                .and_then(|x| x.as_str())
                .ok_or_else(|| anyhow!("empirical distribution: path is required"))?;
            let sha = o
                .get("sha256")
                .and_then(|x| x.as_str())
                .ok_or_else(|| anyhow!("empirical distribution: sha256 is required"))?;
            Dist::Empirical {
                grid: load_quantile_grid(path, sha)?,
            }
        }
        Some("constant") => Dist::Constant(f("value")?),
        Some("uniform") => Dist::Uniform {
            low: f("low")?,
            high: f("high")?,
        },
        Some("lognormal") => Dist::Lognormal {
            median: f("median")?,
            sigma: f("sigma")?,
        },
        other => bail!("unknown distribution {other:?}"),
    })
}

impl GroupInputs {
    /// From the configuration group that the behaviour replaces.
    ///
    /// # Errors
    /// Fails if the group has no valid `size_notional`.
    pub fn from_group(g: &AgentGroupConfig) -> Result<Self> {
        let size = g
            .params_raw
            .get("size_notional")
            .ok_or_else(|| anyhow!("reactive_splitter: the group needs params.size_notional (USDT grid)"))?;
        let limit = match g.params_raw.get("inventory_limit_notional") {
            None | Some(Value::Null) => None,
            Some(v) => Some(q_json(v)?),
        };
        Ok(GroupInputs {
            size_notional: parse_usdt_dist(size)?,
            inventory_limit_notional: limit,
        })
    }
}

fn dist_median(d: &Dist) -> f64 {
    match d {
        Dist::Constant(v) => *v,
        Dist::Empirical { grid } => grid[(grid.len() - 1) / 2],
        Dist::Uniform { low, high } => (low + high) / 2.0,
        Dist::Lognormal { median, .. } => *median,
    }
}

/// Validated parameters of one `reactive_splitter` group, in internal units.
#[derive(Clone, Debug)]
pub struct RsParams {
    /// Reference move that triggers a parent, in ticks of the reference feed.
    pub theta_ticks: i64,
    /// Reference move against the parent that aborts it, in ticks.
    pub abort_ticks: i64,
    /// Survival table (parts per million) of the number of tape events between children.
    pub gap_survival_ppm: Vec<i64>,
    /// Longest wait for the tape between two children, in nanoseconds.
    pub gap_timeout_ns: i64,
    /// Look-back window of the trigger, in nanoseconds.
    pub window_ns: i64,
    /// Minimum time between two triggers, in nanoseconds.
    pub refractory_ns: i64,
    /// Probability that a trigger starts a parent.
    pub p_start: f64,
    /// Survival table (parts per million) of the parent's run length.
    pub survival_ppm: Vec<i64>,
    /// Child size distribution, in USDT notional.
    pub size_notional: Dist,
    /// Median child notional in USDT, as an exact rational.
    pub median_child_notional: Q,
    /// Inventory limit in USDT notional, as an exact rational.
    pub inventory_limit_notional: Q,
    /// Cap on order messages per rolling 10 s.
    pub max_orders_per_10s: i64,
    /// Symbol of the perpetual reference feed.
    pub reference_symbol: String,
    /// Whether the parent starts with a residual sweep of the thin touch.
    pub sweep_through: bool,
    /// Touch size (lots) below which the sweep is considered.
    pub sweep_thin_lots: i64,
    /// How long the sweep waits for the touch to thin out, in nanoseconds.
    pub sweep_wait_ns: i64,
    /// Smallest sweep worth sending, in USDT notional.
    pub sweep_min_notional: Q,
    /// Half-life of the filter that tracks the basis to the reference, in nanoseconds.
    pub sweep_basis_half_life_ns: i64,
    // symbol facts
    /// Exact `tick_size * step_size` as `(numerator, denominator)`.
    pub lot: (u128, u128),
    /// The same lot value as a float (diagnostics only).
    pub lot_value: f64,
    /// Base asset of the symbol.
    pub base_asset: Arc<str>,
    /// Balance units of the base asset per lot.
    pub base_units_per_lot: i64,
    /// Minimum order notional in price ticks times lots.
    pub min_notional_ticks: i64,
}

impl RsParams {
    /// Reads the sidecar mapping `ext` of a group. `group` is the configuration group being
    /// replaced; `reference_symbol` is its reference feed symbol or, failing that, the population's
    /// first feed symbol.
    ///
    /// # Errors
    /// Fails on unknown keys, invalid values or when no reference feed is available.
    pub fn from_ext(
        ext: &Value,
        group: &AgentGroupConfig,
        env: &AgentEnv,
        reference_symbol: Option<&str>,
    ) -> Result<Self> {
        Self::from_parts(ext, GroupInputs::from_group(group)?, env, reference_symbol)
    }

    /// [`RsParams::from_ext`] with the group inputs given explicitly.
    ///
    /// # Errors
    /// Fails on unknown keys, invalid values or when no reference feed is available.
    pub fn from_parts(
        ext: &Value,
        inputs: GroupInputs,
        env: &AgentEnv,
        reference_symbol: Option<&str>,
    ) -> Result<Self> {
        let mut spec = as_map(ext, "reactive_splitter")?.clone();
        spec.remove("set_params"); // rejected when the sidecar is loaded; ignored defensively
        let spec = Value::Object(spec);
        check_keys(&spec, PARAM_KEYS, "reactive_splitter")?;
        // validation of the mapping
        if get_f64(&spec, "theta_bps", 0.5)? <= 0.0 {
            bail!("reactive_splitter: theta_bps must be > 0");
        }
        if get_f64(&spec, "window_ms", 1000.0)? <= 0.0 || get_f64(&spec, "refractory_ms", 1000.0)? < 0.0 {
            bail!("reactive_splitter: window_ms must be > 0 and refractory_ms >= 0");
        }
        let p_start = get_f64(&spec, "p_start", 0.06)?;
        if !(0.0..=1.0).contains(&p_start) {
            bail!("reactive_splitter: p_start must be in [0, 1]");
        }
        let l_max = get_int(&spec, "l_max", 40)?;
        if l_max < 1 {
            bail!("reactive_splitter: l_max must be >= 1");
        }
        if get_f64(&spec, "child_rate_per_s", 2.0)? <= 0.0 {
            bail!("reactive_splitter: child_rate_per_s must be > 0");
        }
        let max_orders = get_int(&spec, "max_orders_per_10s", HARD_ORDER_CAP)?;
        if !(1..=HARD_ORDER_CAP).contains(&max_orders) {
            bail!("reactive_splitter: max_orders_per_10s must be in [1, {HARD_ORDER_CAP}]");
        }
        let run_table = table_of(&spec, "run_length_survival", &POOLED_RUN_SURVIVAL)?;
        if spec.get("run_length_survival").is_some() {
            survival_ppm(&run_table, l_max as usize)?;
        }
        let abort_default = get_f64(&spec, "theta_bps", 0.5)?;
        if get_f64(&spec, "abort_bps", abort_default)? <= 0.0 {
            bail!("reactive_splitter: abort_bps must be > 0");
        }
        match spec.get("child_spacing").and_then(|v| v.as_str()) {
            Some("events") => {}
            Some("time") | None => bail!("reactive_splitter: child_spacing 'time' is not supported; use 'events'"),
            Some(_) => bail!("reactive_splitter: child_spacing must be one of ['events', 'time']"),
        }
        let gap_cap = get_int(&spec, "gap_cap", 40)?;
        if gap_cap < 1 {
            bail!("reactive_splitter: gap_cap must be >= 1");
        }
        if get_f64(&spec, "gap_timeout_ms", 30_000.0)? <= 0.0 {
            bail!("reactive_splitter: gap_timeout_ms must be > 0");
        }
        let gap_table = table_of(&spec, "gap_events_table", &POOLED_GAP_SURVIVAL)?;
        if spec.get("gap_events_table").is_some() {
            survival_ppm(&gap_table, gap_cap as usize + 1)?;
        }
        match spec.get("sweep_through") {
            None | Some(Value::Bool(_)) => {}
            Some(_) => bail!("reactive_splitter: sweep_through must be a boolean"),
        }
        let thin = get_int(&spec, "sweep_thin_lots", 47_000)?;
        if thin < 2 {
            bail!("reactive_splitter: sweep_thin_lots must be >= 2");
        }
        if get_f64(&spec, "sweep_wait_ms", 100.0)? <= 0.0 {
            bail!("reactive_splitter: sweep_wait_ms must be > 0");
        }
        if get_f64(&spec, "sweep_min_notional", 3000.0)? < 0.0 {
            bail!("reactive_splitter: sweep_min_notional must be >= 0");
        }
        if get_f64(&spec, "sweep_basis_half_life_ms", 600_000.0)? <= 0.0 {
            bail!("reactive_splitter: sweep_basis_half_life_ms must be > 0");
        }
        endo_check(&spec)?;
        // resolution against the group and the symbol
        let reference = match spec.get("reference_symbol") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            Some(Value::String(_)) | Some(Value::Null) | None => reference_symbol.filter(|s| !s.is_empty()).map(String::from).ok_or_else(|| {
                anyhow!("reactive_splitter: no perpetual reference feed (no group enables a reference_tape and the entry has no reference_symbol)")
            })?,
            Some(v) => v.to_string(),
        };
        let limit = match spec.get("inventory_limit_notional") {
            Some(v) => q_json(v)?,
            None => inputs
                .inventory_limit_notional
                .ok_or_else(|| anyhow!("reactive_splitter: inventory_limit_notional is required"))?,
        };
        let s0 = env.start_price_ticks as i128;
        let bps = |key: &str, default_from: Option<&str>| -> Result<i64> {
            let q = match spec.get(key) {
                Some(v) => q_json(v)?,
                None => match default_from.and_then(|k| spec.get(k)) {
                    Some(v) => q_json(v)?,
                    None => q_f64(0.5)?,
                },
            };
            Ok((round_div_half_even(q.0 * s0, q.1 * 10_000) as i64).max(1))
        };
        let theta_ticks = bps("theta_bps", None)?;
        let abort_ticks = bps("abort_bps", Some("theta_bps"))?;
        let sizes = inputs.size_notional;
        let median = q_f64(dist_median(&sizes))?;
        let lot = lot_of(env)?;
        Ok(RsParams {
            theta_ticks,
            abort_ticks,
            gap_survival_ppm: survival_ppm(&gap_table, gap_cap as usize + 1)?,
            gap_timeout_ns: round_ns(get_f64(&spec, "gap_timeout_ms", 30_000.0)?, 1e6),
            window_ns: round_ns(get_f64(&spec, "window_ms", 1000.0)?, 1e6),
            refractory_ns: round_ns(get_f64(&spec, "refractory_ms", 1000.0)?, 1e6),
            p_start,
            survival_ppm: survival_ppm(&run_table, l_max as usize)?,
            size_notional: sizes,
            median_child_notional: median,
            inventory_limit_notional: limit,
            max_orders_per_10s: max_orders,
            reference_symbol: reference,
            sweep_through: spec.get("sweep_through").and_then(|v| v.as_bool()).unwrap_or(false),
            sweep_thin_lots: thin,
            sweep_wait_ns: round_ns(get_f64(&spec, "sweep_wait_ms", 100.0)?, 1e6),
            sweep_min_notional: match spec.get("sweep_min_notional") {
                Some(v) => q_json(v)?,
                None => (3000, 1),
            },
            sweep_basis_half_life_ns: round_ns(get_f64(&spec, "sweep_basis_half_life_ms", 600_000.0)?, 1e6).max(1),
            lot,
            lot_value: env.lot_value,
            base_asset: env.base_asset.clone(),
            base_units_per_lot: env.base_units_per_lot,
            min_notional_ticks: env.min_notional_ticks,
        })
    }
}

// diagnostics indices, in key order
const D_TRIGGERS: usize = 0;
const D_NOT_STARTED: usize = 1;
const D_PARENTS: usize = 2;
const D_ABORTED: usize = 3;
const D_SKIP_INV: usize = 4;
const D_SKIP_NOBOOK: usize = 5;
const D_CHILDREN: usize = 6;
const D_CH_ABORTED: usize = 7;
const D_CH_CLIPPED: usize = 8;
const D_CH_DROPPED: usize = 9;
const D_CAP_SKIPS: usize = 10;
const D_SW_CHILDREN: usize = 11;
const D_SW_WAITED: usize = 12;
const D_SW_TIMEOUTS: usize = 13;
const D_SW_LOTS: usize = 14;
const D_TAPE: usize = 15;
const D_GAP_TIMEOUTS: usize = 16;

const KEYS_SWEEP: [&str; 17] = [
    "triggers",
    "triggers_not_started",
    "parents",
    "parents_aborted",
    "parents_skipped_inventory",
    "parents_skipped_nobook",
    "children",
    "children_aborted",
    "children_clipped",
    "children_dropped",
    "cap_skips",
    "sweep_children",
    "sweep_waited_ms_sum",
    "sweep_timeouts",
    "sweep_lots",
    "tape_events",
    "gap_timeouts",
];

/// The agent of the `reactive_splitter` behaviour.
#[derive(Clone)]
pub struct ReactiveSplitter {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<RsParams>,
    rng: AgentRng,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    hist: VecDeque<(i64, i64)>,
    perp: Option<i64>,
    last_trigger_ns: Option<i64>,
    now_ns: i64,
    side: Option<Side>,
    remaining: i64,
    trigger_perp: i64,
    first_pending: bool,
    sweep_armed: bool,
    sweep_arm_ns: i64,
    sweep_seq: i64,
    mid2: Option<i64>,
    best_bid_qty: i64,
    best_ask_qty: i64,
    sweep_used: i64,
    bhat_q: Option<i64>,
    bhat_ns: i64,
    position: i64,
    base_units: i64,
    counter: i64,
    live: FxHashMap<Arc<str>, [i64; 2]>,
    sent_ns: VecDeque<i64>,
    wait_events: i64,
    wait_seq: i64,
    waiting: bool,
    tape_ms: i64,
    tape_sides: [bool; 2],
    own_trade_ids: std::collections::HashSet<i64, marketlab_core::fxhash::FxBuild>,
    own_trade_order: VecDeque<i64>,
    diag: DiagHandle,
}

impl ReactiveSplitter {
    /// Creates the agent; construction draws nothing. `rng` is the agent's `"reactive_splitter"` stream.
    pub fn new(agent_id: i64, env: &AgentEnv, p: Arc<RsParams>, rng: impl Into<AgentRng>) -> Self {
        ReactiveSplitter {
            agent_id,
            symbol: env.symbol.clone(),
            p,
            rng: rng.into(),
            best_bid: None,
            best_ask: None,
            hist: VecDeque::new(),
            perp: None,
            last_trigger_ns: None,
            now_ns: 0,
            side: None,
            remaining: 0,
            trigger_perp: 0,
            first_pending: false,
            sweep_armed: false,
            sweep_arm_ns: 0,
            sweep_seq: 0,
            mid2: None,
            best_bid_qty: 0,
            best_ask_qty: 0,
            sweep_used: 0,
            bhat_q: None,
            bhat_ns: 0,
            position: 0,
            base_units: 0,
            counter: 0,
            live: FxHashMap::default(),
            sent_ns: VecDeque::new(),
            wait_events: 0,
            wait_seq: 0,
            waiting: false,
            tape_ms: -1,
            tape_sides: [false; 2],
            own_trade_ids: Default::default(),
            own_trade_order: VecDeque::new(),
            diag: DiagHandle::new(&KEYS_SWEEP),
        }
    }

    /// The counters of this agent; aggregate a group with [`crate::sum_group`].
    pub fn diag(&self) -> DiagHandle {
        self.diag.clone()
    }
    /// Net position in lots.
    pub fn position(&self) -> i64 {
        self.position
    }
    /// Whether a parent is in progress.
    pub fn active(&self) -> bool {
        self.side.is_some()
    }

    fn mid(&self) -> Option<i64> {
        match (self.best_bid, self.best_ask) {
            (Some(b), Some(a)) => Some(floor_div(b + a, 2)),
            (Some(b), None) => Some(b),
            (None, Some(a)) => Some(a),
            (None, None) => None,
        }
    }

    fn perp_or_trigger(&self) -> i64 {
        self.perp.unwrap_or(self.trigger_perp)
    }

    fn close(&mut self) {
        self.side = None;
        self.remaining = 0;
        self.waiting = false;
        self.sweep_armed = false;
        self.first_pending = false;
        self.wait_events = 0;
    }

    fn note_own_trade(&mut self, trade_id: Option<i64>) {
        let Some(id) = trade_id else { return };
        self.own_trade_ids.insert(id);
        self.own_trade_order.push_back(id);
        if self.own_trade_order.len() > 256 {
            let old = self.own_trade_order.pop_front().unwrap();
            self.own_trade_ids.remove(&old);
        }
    }

    fn update_basis(&mut self, t: i64) {
        let (Some(perp), Some(mid2)) = (self.perp, self.mid2) else {
            return;
        };
        let sample_q = mid2 * (SC / 2) - perp * SC;
        let (b, n) = basis_step(self.bhat_q, self.bhat_ns, sample_q, t, self.p.sweep_basis_half_life_ns);
        self.bhat_q = Some(b);
        self.bhat_ns = n;
    }

    fn draw_gap(&mut self) -> i64 {
        let u = (self.rng.random() * PPM as f64) as i64;
        self.p.gap_survival_ppm.iter().filter(|s| **s > u).count() as i64 - 1
    }

    fn draw_length(&mut self) -> i64 {
        let u = (self.rng.random() * PPM as f64) as i64;
        self.p.survival_ppm.iter().filter(|s| **s > u).count() as i64
    }

    fn lots_at(&self, q: Q, price: i64) -> i64 {
        lots_q(q, self.p.lot, price)
    }

    fn timer(&self, id: String, delay: i64) -> Action {
        Action::SetTimer {
            timer_id: Arc::from(id),
            delay_ns: delay,
        }
    }

    // ---- handlers ----------------------------------------------------------------------------

    fn on_l1(&mut self, q: &L1Quote, out: &mut Vec<Action>) {
        self.now_ns = self.now_ns.max(q.time_ns);
        self.best_bid = q.bid_price;
        self.best_ask = q.ask_price;
        if self.p.sweep_through {
            self.best_bid_qty = q.bid_qty;
            self.best_ask_qty = q.ask_qty;
            if let (Some(b), Some(a)) = (q.bid_price, q.ask_price) {
                self.mid2 = Some(b + a);
                self.update_basis(q.time_ns);
            }
            if self.sweep_armed {
                self.sweep_check(q.bid_qty, q.ask_qty, out);
            }
        }
    }

    fn on_perp(&mut self, t: i64, price: i64, out: &mut Vec<Action>) {
        self.now_ns = self.now_ns.max(t);
        if self.p.sweep_through {
            self.update_basis(t);
        }
        self.perp = Some(price);
        if self.p.sweep_through && self.bhat_q.is_none() {
            self.update_basis(t);
        }
        self.hist.push_back((t, price));
        while matches!(self.hist.front(), Some(&(t0, _)) if t0 < t - self.p.window_ns) {
            self.hist.pop_front();
        }
        let (t0, p0) = *self.hist.front().expect("just pushed");
        if t - t0 < self.p.window_ns / 2 {
            return;
        }
        let dp = price - p0;
        if dp.abs() < self.p.theta_ticks {
            return;
        }
        if matches!(self.last_trigger_ns, Some(last) if t - last < self.p.refractory_ns) {
            return;
        }
        self.last_trigger_ns = Some(t);
        self.diag.inc(D_TRIGGERS);
        if self.side.is_some() {
            return;
        }
        if self.rng.random() >= self.p.p_start {
            self.diag.inc(D_NOT_STARTED);
            return;
        }
        let side = if dp > 0 { Side::Buy } else { Side::Sell };
        let Some(mid) = self.mid() else {
            self.diag.inc(D_SKIP_NOBOOK);
            return;
        };
        let length = self.draw_length();
        let sign: i128 = if side == Side::Buy { 1 } else { -1 };
        let expected = length as i128 * self.lots_at(self.p.median_child_notional, mid) as i128;
        let a = (self.position as i128 + sign * expected).abs();
        if exceeds_limit(a, mid, self.p.inventory_limit_notional, self.p.lot) {
            self.diag.inc(D_SKIP_INV);
            return;
        }
        self.side = Some(side);
        self.remaining = length;
        self.trigger_perp = price;
        self.first_pending = true;
        self.diag.inc(D_PARENTS);
        self.child(out);
    }

    fn on_tape(&mut self, t: &PublicTrade, out: &mut Vec<Action>) {
        self.now_ns = self.now_ns.max(t.time_ns);
        if self.own_trade_ids.contains(&t.trade_id) {
            return;
        }
        let ms = floor_div(t.time_ns, NS_PER_MS);
        if ms != self.tape_ms {
            self.tape_ms = ms;
            self.tape_sides = [false; 2];
        }
        let k = (t.aggressor_side == Side::Sell) as usize;
        if self.tape_sides[k] {
            return;
        }
        self.tape_sides[k] = true;
        self.diag.inc(D_TAPE);
        if self.side.is_none() || !self.waiting || self.wait_events <= 0 {
            return;
        }
        self.wait_events -= 1;
        if self.wait_events > 0 {
            return;
        }
        self.child(out);
    }

    fn child(&mut self, out: &mut Vec<Action>) {
        let side = self.side.expect("child() needs an active parent");
        let sign = if side == Side::Buy { 1 } else { -1 };
        let mut actions: Vec<Action> = Vec::new();
        self.waiting = false;
        self.wait_seq += 1;
        if sign * (self.perp_or_trigger() - self.trigger_perp) <= -self.p.abort_ticks {
            self.diag.inc(D_ABORTED);
            self.diag.add(D_CH_ABORTED, self.remaining);
            self.close();
            return;
        }
        if self.first_pending && self.p.sweep_through {
            self.sweep_arm(out);
            return;
        }
        self.first_pending = false;
        if let Some(o) = self.order(side, false, None) {
            actions.push(o);
        }
        self.remaining -= 1;
        self.after_child(actions, out);
    }

    fn after_child(&mut self, mut actions: Vec<Action>, out: &mut Vec<Action>) {
        if self.remaining > 0 {
            let gap = self.draw_gap();
            self.waiting = true;
            self.wait_events = gap;
            let delay = if gap == 0 { 1 } else { self.p.gap_timeout_ns };
            actions.push(self.timer(format!("rs_gap{}", self.wait_seq), delay));
        } else {
            self.close();
        }
        out.extend(actions);
    }

    fn sweep_arm(&mut self, out: &mut Vec<Action>) {
        self.sweep_armed = true;
        self.sweep_arm_ns = self.now_ns;
        self.sweep_seq += 1;
        let timer = self.timer(format!("rs_sweep{}", self.sweep_seq), self.p.sweep_wait_ns);
        let mut inner = Vec::new();
        self.sweep_check(self.best_bid_qty, self.best_ask_qty, &mut inner);
        if self.sweep_armed {
            out.push(timer);
        }
        out.extend(inner);
    }

    fn sweep_check(&mut self, bid_qty: i64, ask_qty: i64, out: &mut Vec<Action>) {
        let Some(side) = self.side else { return };
        let (qty, touch) = if side == Side::Buy {
            (ask_qty, self.best_ask)
        } else {
            (bid_qty, self.best_bid)
        };
        if touch.is_none() || qty > self.p.sweep_thin_lots {
            return;
        }
        self.sweep_fire(false, Some(qty + self.p.sweep_thin_lots / 2), out);
    }

    fn sweep_fire(&mut self, timeout: bool, cap_lots: Option<i64>, out: &mut Vec<Action>) {
        let side = self.side.expect("sweep_fire needs an active parent");
        self.sweep_armed = false;
        self.sweep_seq += 1;
        self.first_pending = false;
        let sign = if side == Side::Buy { 1 } else { -1 };
        if sign * (self.perp_or_trigger() - self.trigger_perp) <= -self.p.abort_ticks {
            self.diag.inc(D_ABORTED);
            self.diag.add(D_CH_ABORTED, self.remaining);
            self.close();
            return;
        }
        let waited = (self.now_ns - self.sweep_arm_ns).max(0);
        let mut actions: Vec<Action> = Vec::new();
        let mut used = 0;
        if let Some(o) = self.order(side, true, cap_lots) {
            let qty = match &o {
                Action::Submit(s) => s.quantity,
                _ => 0,
            };
            actions.push(o);
            used = self.sweep_used;
            self.diag.inc(D_SW_CHILDREN);
            self.diag.add(D_SW_WAITED, waited / NS_PER_MS);
            self.diag.add(D_SW_LOTS, qty);
            if timeout {
                self.diag.inc(D_SW_TIMEOUTS);
            }
        }
        self.remaining -= used.max(1);
        if self.remaining < 0 {
            self.remaining = 0;
        }
        self.after_child(actions, out);
    }

    fn sweep_price(&self, side: Side, touch: i64) -> i64 {
        let (Some(perp), Some(bhat)) = (self.perp, self.bhat_q) else {
            return touch;
        };
        let fair_q = perp * SC + bhat;
        if side == Side::Buy {
            touch.max(floor_ticks(fair_q))
        } else {
            1.max(touch.min(ceil_ticks(fair_q)))
        }
    }

    fn room(&self, side: Side, mid: i64) -> i64 {
        let lim = self.p.inventory_limit_notional;
        let lim_lots = lots_floor(lim.0.max(0) as u128, lim.1 as u128, self.p.lot, mid);
        let net: i64 = self.live.values().map(|v| v[0] - v[1]).sum();
        headroom_lots(side, self.base_units, net, lim_lots, self.p.base_units_per_lot)
    }

    /// One child (MARKET, or LIMIT IOC for the sweep); `None` if skipped (the counters say why).
    fn order(&mut self, side: Side, sweep: bool, sweep_cap_lots: Option<i64>) -> Option<Action> {
        let opposite = if side == Side::Buy {
            self.best_ask
        } else {
            self.best_bid
        };
        let (Some(opposite), Some(mid)) = (opposite, self.mid()) else {
            self.diag.inc(D_CH_DROPPED);
            return None;
        };
        let now = self.now_ns;
        while matches!(self.sent_ns.front(), Some(&s) if s <= now - ORDER_WINDOW_NS) {
            self.sent_ns.pop_front();
        }
        if self.sent_ns.len() as i64 >= self.p.max_orders_per_10s {
            self.diag.inc(D_CAP_SKIPS);
            return None;
        }
        let min_lots = min_sendable_lots(self.p.min_notional_ticks, opposite);
        let draw = sample(&self.p.size_notional, &mut self.rng);
        let lot_value = self.p.lot_value;
        let lot = self.p.lot;
        let lots_f = |x: f64, price: i64| lots_for(x, price, lot_value, Some(lot));
        let size = if sweep {
            self.sweep_used = 1;
            let mut lots = None;
            let mut first = draw;
            // notional < sweep_min_notional with another child left: add the next child's draw
            let below = float_pair(draw).map_or(
                draw < self.p.sweep_min_notional.0 as f64 / self.p.sweep_min_notional.1 as f64,
                |(n, d)| q_lt((n as i128, d as i128), self.p.sweep_min_notional),
            );
            if below && self.remaining >= 2 {
                let draw2 = sample(&self.p.size_notional, &mut self.rng);
                self.sweep_used = 2;
                lots = Some(match float_sum(draw, draw2) {
                    Some((n, d)) => lots_floor(n, d, lot, mid),
                    None => lots_f(draw + draw2, mid),
                });
                first = draw + draw2;
            }
            let lots = lots.unwrap_or_else(|| lots_f(first, mid));
            let mut size = min_lots.max(lots);
            if let Some(cap) = sweep_cap_lots {
                size = min_lots.max(size.min(cap));
            }
            size
        } else {
            min_lots.max(lots_f(draw, mid))
        };
        let room = self.room(side, mid);
        let mut clipped = size;
        if room < size {
            clipped = if room >= 1 { clip_size(size, room, min_lots) } else { 0 };
            if clipped < 1 {
                self.diag.inc(D_CH_DROPPED);
                return None;
            }
            self.diag.inc(D_CH_CLIPPED);
        }
        self.counter += 1;
        let cid: Arc<str> = Arc::from(format!("rs-{}-{}", self.agent_id, self.counter));
        self.live
            .insert(cid.clone(), [if side == Side::Buy { clipped } else { -clipped }, 0]);
        self.sent_ns.push_back(now);
        self.diag.inc(D_CHILDREN);
        Some(if sweep {
            submit(
                cid,
                &self.symbol,
                side,
                OrderType::Limit,
                clipped,
                Some(self.sweep_price(side, opposite)),
                Some(TimeInForce::Ioc),
            )
        } else {
            submit(cid, &self.symbol, side, OrderType::Market, clipped, None, None)
        })
    }

    fn fill(&mut self, signed_lots: i64) {
        self.position += signed_lots;
        self.base_units += signed_lots * self.p.base_units_per_lot;
    }
}

impl AgentLogic for ReactiveSplitter {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        ctx.push(Action::Subscribe(Subscribe::new(
            self.symbol.clone(),
            MarketDataKind::L1,
            None,
        )));
        ctx.push(Action::Subscribe(Subscribe::new(
            Arc::from(self.p.reference_symbol.as_str()),
            MarketDataKind::ReferenceTrades,
            None,
        )));
        ctx.push(Action::Subscribe(Subscribe::new(
            self.symbol.clone(),
            MarketDataKind::Trades,
            None,
        )));
    }

    fn on_market_data(&mut self, event: &MarketEvent, ctx: &mut Ctx) {
        let mut out = Vec::new();
        match event {
            MarketEvent::L1(q) => self.on_l1(q, &mut out),
            MarketEvent::Reference(r) => {
                if *r.symbol == *self.p.reference_symbol {
                    self.on_perp(r.time_ns, r.price, &mut out);
                }
            }
            MarketEvent::Trade(t) => {
                if t.symbol == self.symbol {
                    self.on_tape(t, &mut out);
                }
            }
            MarketEvent::L2(_) => {}
        }
        for a in out {
            ctx.push(a);
        }
    }

    fn on_timer(&mut self, timer_id: &str, t: i64, ctx: &mut Ctx) {
        self.now_ns = self.now_ns.max(t);
        if self.side.is_none() {
            return;
        }
        let mut out = Vec::new();
        if let Some(seq) = timer_id.strip_prefix("rs_sweep") {
            if self.sweep_armed && seq.parse::<i64>().ok() == Some(self.sweep_seq) && seq == self.sweep_seq.to_string()
            {
                self.sweep_fire(true, None, &mut out);
            }
        } else if let Some(seq) = timer_id.strip_prefix("rs_gap") {
            if self.waiting && seq == self.wait_seq.to_string() {
                if self.wait_events > 0 {
                    self.diag.inc(D_GAP_TIMEOUTS);
                }
                self.child(&mut out);
            }
        }
        for a in out {
            ctx.push(a);
        }
    }

    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        self.base_units -= base_fee_units(r, &self.p.base_asset);
        let Some(live) = self.live.get_mut(&r.client_order_id) else {
            return;
        };
        let sign = if live[0] > 0 { 1 } else { -1 };
        let mut fill = 0;
        if matches!(r.status, OrderStatus::PartiallyFilled | OrderStatus::Filled) && r.last_filled_qty > 0 {
            live[1] += sign * r.last_filled_qty;
            fill = sign * r.last_filled_qty;
        }
        let trade_id = r.trade_id;
        let live_filled = live[1];
        let terminal = matches!(
            r.status,
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected
        );
        if fill != 0 {
            self.note_own_trade(trade_id);
            self.fill(fill);
        }
        if terminal {
            let missing = sign * r.cumulative_filled_qty - live_filled;
            if missing * sign > 0 {
                self.fill(missing);
            }
            self.live.remove(&r.client_order_id);
        }
    }
}
