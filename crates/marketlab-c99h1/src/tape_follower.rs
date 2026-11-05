//! The `tape_follower` behaviour: a taker that reacts to the public trade tape.
//!
//! A tape event is a distinct `(millisecond, aggressor side)` key; the notional traded under it is
//! aggregated and evaluated just after the end of that millisecond (timer `tf_ev:<ms>:<B|S>`). The
//! event falls in a size class S, M or L by notional; with probability `m_small[class] / n_agents` the
//! agent reacts by scheduling a same-side MARKET child order (`tf_child`) a drawn delay later. Child
//! sizes are drawn from a binned distribution, and guards skip a reaction while a child is pending,
//! during the refractory period, when the inventory limit would be breached, with no book, or when
//! the observed reaction rate exceeds an abort threshold.
//!
//! Draw order per evaluated event (stream `"tape_follower"`): react `random()`; if it reacts and no
//! guard stops it: delay bin, delay ms, size part, size bin, size within the bin (5 `random()`).

use crate::diag::DiagHandle;
use crate::num::*;
use anyhow::{anyhow, bail, Result};
use marketlab_agents::common::{base_fee_units, clip_size, floor_div, headroom_lots, min_sendable_lots, submit};
use marketlab_agents::{AgentEnv, AgentRng, Draws};
use marketlab_config::AgentGroupConfig;
use marketlab_core::fxhash::{FxBuild, FxHashMap};
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, Subscribe};
use marketlab_core::types::*;
use serde_json::Value;
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

const NS_PER_MS: i64 = 1_000_000;
const NS_PER_S: i64 = 1_000_000_000;
const ORDER_WINDOW_NS: i64 = 10 * NS_PER_S;
const HARD_ORDER_CAP: i64 = 90;
const PPM: i64 = 1_000_000;
const CLASSES: [&str; 3] = ["S", "M", "L"];

/// Default reaction weights per size class (S, M, L).
pub const DEFAULT_M_SMALL: [f64; 3] = [0.150, 0.308, 0.360];
/// Default delay bins `(low_ms, high_ms, weight)` between the tape event and the child order.
pub const DEFAULT_DELAY_BINS: [(i64, i64, i64); 10] = [
    (1, 1, 296_700),
    (2, 2, 143_900),
    (3, 3, 107_900),
    (4, 5, 117_900),
    (6, 10, 72_900),
    (11, 20, 82_900),
    (21, 50, 80_900),
    (51, 100, 42_000),
    (101, 200, 39_000),
    (201, 500, 15_900),
];
/// Default child-size bins `(low, high, weight)` in USDT.
pub const DEFAULT_SIZE_BINS: [(i64, i64, i64); 10] = [
    (5, 10, 69),
    (10, 20, 77),
    (20, 30, 46),
    (30, 50, 77),
    (50, 100, 108),
    (100, 200, 121),
    (200, 300, 44),
    (300, 500, 73),
    (500, 1000, 131),
    (1000, 3000, 253),
];
/// Default probability that a child draws from the small-size bins, per size class (S, M, L).
pub const DEFAULT_SIZE_SPLIT: [f64; 3] = [0.54, 0.29, 0.37];

const PARAM_KEYS: &[&str] = &[
    "behaviour",
    "m_small",
    "delay_bins",
    "size_bins",
    "size_s_bins",
    "size_split",
    "class_usdt",
    "refractory_ms",
    "eval_margin_us",
    "max_orders_per_10s",
    "inventory_limit_notional",
    "abort_m",
    "abort_window_s",
    "abort_min_events",
];

type Bin = (i64, i64, i64);

fn bins_of(spec: &Value, key: &str, default: &[Bin], integer_bounds: bool) -> Result<Vec<Bin>> {
    let mut out = Vec::new();
    let rows: Vec<Value> = match spec.get(key) {
        None => return Ok(default.to_vec()),
        Some(Value::Array(a)) => a.clone(),
        Some(_) => bail!("tape_follower: {key} rows must be [lo, hi, weight]"),
    };
    let mut prev_hi = 0;
    for row in &rows {
        let r = row
            .as_array()
            .filter(|r| r.len() == 3)
            .ok_or_else(|| anyhow!("tape_follower: {key} rows must be [lo, hi, weight]"))?;
        let int = |v: &Value| -> Result<i64> {
            v.as_i64()
                .or_else(|| v.as_f64().map(|f| f.trunc() as i64))
                .ok_or_else(|| anyhow!("{key}: not a number"))
        };
        let (lo, hi, w) = (int(&r[0])?, int(&r[1])?, int(&r[2])?);
        if !(0 < lo && lo <= hi) || w <= 0 || (lo < prev_hi && integer_bounds) {
            bail!("tape_follower: {key} row {row} invalid (need 0 < lo <= hi, weight > 0, ordered bins)");
        }
        if lo == hi && !integer_bounds {
            bail!("tape_follower: {key} row {row} invalid (lo < hi needed)");
        }
        prev_hi = hi;
        out.push((lo, hi, w));
    }
    if out.is_empty() {
        bail!("tape_follower: {key} must not be empty");
    }
    Ok(out)
}

/// `{S, M, L}` mapping of floats (exactly those three keys).
fn class_map(spec: &Value, key: &str, default: &[f64; 3], what: &str) -> Result<[Q; 3]> {
    match spec.get(key) {
        None => {
            let mut o = [(0, 1); 3];
            for (i, d) in default.iter().enumerate() {
                o[i] = q_f64(*d)?;
            }
            Ok(o)
        }
        Some(Value::Object(m)) => {
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            if keys != ["L", "M", "S"] {
                bail!("tape_follower: {what}");
            }
            let mut o = [(0, 1); 3];
            for (i, c) in CLASSES.iter().enumerate() {
                o[i] = q_json(&m[*c])?;
            }
            Ok(o)
        }
        Some(_) => bail!("tape_follower: {what}"),
    }
}

fn q_f(q: Q) -> f64 {
    q.0 as f64 / q.1 as f64
}

fn accumulate(w: impl Iterator<Item = i64>) -> Vec<i64> {
    let mut acc = 0;
    w.map(|x| {
        acc += x;
        acc
    })
    .collect()
}

/// Validated parameters of one `tape_follower` group, in internal units.
#[derive(Clone, Debug)]
pub struct TfParams {
    /// Probability (parts per million) that an event of each size class triggers a reaction.
    pub p_react_ppm: [i64; 3],
    /// Class bounds (USDT) as exact rationals.
    pub class_bounds: [Q; 2],
    /// Delay bins `(low_ms, high_ms, weight)`.
    pub delay_bins: Vec<Bin>,
    /// Cumulative weights of the delay bins.
    pub delay_cum: Vec<i64>,
    /// Child-size bins `(low, high, weight)` in USDT.
    pub size_bins: Vec<Bin>,
    /// Number of size bins that count as small.
    pub size_s_bins: usize,
    /// Cumulative weights of the small size bins.
    pub size_s_cum: Vec<i64>,
    /// Cumulative weights of the large size bins.
    pub size_m_cum: Vec<i64>,
    /// Probability (parts per million) that a child draws from the small bins, per size class.
    pub p_part_s_ppm: [i64; 3],
    /// Minimum time between two children, in nanoseconds.
    pub refractory_ns: i64,
    /// Time after the end of a millisecond at which its tape event is evaluated, in nanoseconds.
    pub eval_margin_ns: i64,
    /// Cap on order messages per rolling 10 s.
    pub max_orders_per_10s: i64,
    /// Inventory limit in USDT notional, as an exact rational.
    pub inventory_limit_notional: Q,
    /// Number of agents in the group.
    pub n_agents: i64,
    /// Reaction-rate threshold (parts per million) above which the agent stops reacting.
    pub abort_m_ppm: i64,
    /// Window over which the reaction rate is measured, in nanoseconds.
    pub abort_window_ns: i64,
    /// Minimum number of events in the window before the abort rule applies.
    pub abort_min_events: i64,
    /// Exact `tick_size * step_size` as `(numerator, denominator)`.
    pub lot: (u128, u128),
    /// Base asset of the symbol.
    pub base_asset: Arc<str>,
    /// Balance units of the base asset per lot.
    pub base_units_per_lot: i64,
    /// Minimum order notional in price ticks times lots.
    pub min_notional_ticks: i64,
}

impl TfParams {
    /// Reads the group's sidecar mapping; the inventory limit and the number of agents come from
    /// the configuration group being replaced.
    ///
    /// # Errors
    /// Fails on unknown keys or invalid values.
    pub fn from_ext(ext: &Value, group: &AgentGroupConfig, env: &AgentEnv) -> Result<Self> {
        let group_limit = match group.params_raw.get("inventory_limit_notional") {
            None | Some(Value::Null) => None,
            Some(v) => Some(q_json(v)?),
        };
        Self::from_parts(ext, group_limit, group.count, env)
    }

    /// [`TfParams::from_ext`] with the group facts given explicitly: the inventory limit of the
    /// replaced group (if it has one) and the number of agents in the group.
    ///
    /// # Errors
    /// Fails on unknown keys or invalid values.
    pub fn from_parts(ext: &Value, group_limit: Option<Q>, n_agents: i64, env: &AgentEnv) -> Result<Self> {
        let mut m = as_map(ext, "tape_follower")?.clone();
        m.remove("set_params");
        let spec = Value::Object(m);
        check_keys(&spec, PARAM_KEYS, "tape_follower")?;
        // validation of the mapping
        let m_small = class_map(
            &spec,
            "m_small",
            &DEFAULT_M_SMALL,
            "m_small must be a mapping S/M/L -> value >= 0",
        )?;
        if m_small.iter().any(|q| q.0 < 0) {
            bail!("tape_follower: m_small must be a mapping S/M/L -> value >= 0");
        }
        let split = class_map(
            &spec,
            "size_split",
            &DEFAULT_SIZE_SPLIT,
            "size_split must be a mapping S/M/L -> P(S part) in [0, 1]",
        )?;
        if split.iter().any(|q| !(0.0..=1.0).contains(&q_f(*q))) {
            bail!("tape_follower: size_split must be a mapping S/M/L -> P(S part) in [0, 1]");
        }
        let delay_bins = bins_of(&spec, "delay_bins", &DEFAULT_DELAY_BINS, true)?;
        let size_bins = bins_of(&spec, "size_bins", &DEFAULT_SIZE_BINS, false)?;
        let n_s = get_int(&spec, "size_s_bins", 6)?;
        if !(1 <= n_s && (n_s as usize) < size_bins.len()) {
            bail!("tape_follower: size_s_bins must be in [1, len(size_bins) - 1]");
        }
        let cb: [Q; 2] = match spec.get("class_usdt") {
            None => [(100, 1), (3000, 1)],
            Some(Value::Array(a)) if a.len() == 2 => [q_json(&a[0])?, q_json(&a[1])?],
            Some(_) => bail!("tape_follower: class_usdt must be [S/M bound, M/L bound] with 0 < a < b"),
        };
        if !(q_f(cb[0]) > 0.0 && q_f(cb[0]) < q_f(cb[1])) {
            bail!("tape_follower: class_usdt must be [S/M bound, M/L bound] with 0 < a < b");
        }
        if get_int(&spec, "refractory_ms", 20)? < 0 {
            bail!("tape_follower: refractory_ms must be >= 0");
        }
        let margin = get_int(&spec, "eval_margin_us", 100)?;
        if !(0..900).contains(&margin) {
            bail!("tape_follower: eval_margin_us must be in [0, 900)");
        }
        let max_orders = get_int(&spec, "max_orders_per_10s", 60)?;
        if !(1..=HARD_ORDER_CAP).contains(&max_orders) {
            bail!("tape_follower: max_orders_per_10s must be in [1, {HARD_ORDER_CAP}]");
        }
        if get_f64(&spec, "abort_m", 0.6)? <= 0.0 {
            bail!("tape_follower: abort_m must be > 0");
        }
        if get_f64(&spec, "abort_window_s", 300.0)? <= 0.0 || get_int(&spec, "abort_min_events", 1000)? < 1 {
            bail!("tape_follower: abort_window_s must be > 0 and abort_min_events >= 1");
        }
        if get_f64(&spec, "inventory_limit_notional", 40_000.0)? <= 0.0 {
            bail!("tape_follower: inventory_limit_notional must be > 0");
        }
        // from_ext
        if n_agents < 1 {
            bail!("tape_follower: the group needs at least one agent");
        }
        let mut p_react = [0i64; 3];
        for i in 0..3 {
            let q = m_small[i];
            p_react[i] = round_div_half_even(q.0 * PPM as i128, q.1 * n_agents as i128) as i64;
        }
        if p_react.iter().any(|p| *p > PPM) {
            bail!("tape_follower: m_small / n_agents exceeds 1");
        }
        let mut p_part = [0i64; 3];
        for i in 0..3 {
            p_part[i] = round_div_half_even(split[i].0 * PPM as i128, split[i].1) as i64;
        }
        let limit = match spec.get("inventory_limit_notional") {
            Some(v) => q_json(v)?,
            None => group_limit.unwrap_or((40_000, 1)),
        };
        let abort_m = match spec.get("abort_m") {
            Some(v) => q_json(v)?,
            None => q_f64(0.6)?,
        };
        let n = n_s as usize;
        Ok(TfParams {
            p_react_ppm: p_react,
            class_bounds: cb,
            delay_cum: accumulate(delay_bins.iter().map(|b| b.2)),
            delay_bins,
            size_s_cum: accumulate(size_bins[..n].iter().map(|b| b.2)),
            size_m_cum: accumulate(size_bins[n..].iter().map(|b| b.2)),
            size_bins,
            size_s_bins: n,
            p_part_s_ppm: p_part,
            refractory_ns: get_int(&spec, "refractory_ms", 20)? * NS_PER_MS,
            eval_margin_ns: margin * 1000,
            max_orders_per_10s: max_orders,
            inventory_limit_notional: limit,
            n_agents,
            abort_m_ppm: round_div_half_even(abort_m.0 * PPM as i128, abort_m.1) as i64,
            abort_window_ns: round_ns(get_f64(&spec, "abort_window_s", 300.0)?, 1e9),
            abort_min_events: get_int(&spec, "abort_min_events", 1000)?,
            lot: lot_of(env)?,
            base_asset: env.base_asset.clone(),
            base_units_per_lot: env.base_units_per_lot,
            min_notional_ticks: env.min_notional_ticks,
        })
    }
}

const KEYS: [&str; 18] = [
    "tape_events",
    "events_S",
    "events_M",
    "events_L",
    "reacts_S",
    "reacts_M",
    "reacts_L",
    "late_fills",
    "skips_pending",
    "skips_refractory",
    "skips_inventory",
    "skips_nobook",
    "skips_abort",
    "children",
    "children_clipped",
    "children_dropped",
    "cap_skips",
    "m_hat_ppm_max",
];
const D_TAPE: usize = 0;
const D_EVENTS: usize = 1; // + class
const D_REACTS: usize = 4; // + class
const D_LATE: usize = 7;
const D_SKIP_PENDING: usize = 8;
const D_SKIP_REFRACTORY: usize = 9;
const D_SKIP_INV: usize = 10;
const D_SKIP_NOBOOK: usize = 11;
const D_SKIP_ABORT: usize = 12;
const D_CHILDREN: usize = 13;
const D_CLIPPED: usize = 14;
const D_DROPPED: usize = 15;
const D_CAP_SKIPS: usize = 16;
const D_M_HAT_MAX: usize = 17;

type Key = (i64, u8);

/// The agent of the `tape_follower` behaviour.
#[derive(Clone)]
pub struct TapeFollower {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<TfParams>,
    rng: AgentRng,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    now_ns: i64,
    open: FxHashMap<Key, i128>,
    closed: HashSet<Key, FxBuild>,
    closed_order: VecDeque<Key>,
    own_trade_ids: HashSet<i64, FxBuild>,
    own_trade_order: VecDeque<i64>,
    pending: bool,
    child_side: Side,
    child_notional_micro: i64,
    last_send_ns: Option<i64>,
    position: i64,
    base_units: i64,
    counter: i64,
    live: FxHashMap<Arc<str>, [i64; 2]>,
    sent_ns: VecDeque<i64>,
    ev_times: VecDeque<i64>,
    child_times: VecDeque<i64>,
    diag: DiagHandle,
}

#[inline]
fn kside(s: Side) -> u8 {
    (s == Side::Sell) as u8
}

impl TapeFollower {
    /// Creates the agent; construction draws nothing. `rng` is the agent's `"tape_follower"` stream.
    pub fn new(agent_id: i64, env: &AgentEnv, p: Arc<TfParams>, rng: impl Into<AgentRng>) -> Self {
        TapeFollower {
            agent_id,
            symbol: env.symbol.clone(),
            p,
            rng: rng.into(),
            best_bid: None,
            best_ask: None,
            now_ns: 0,
            open: FxHashMap::default(),
            closed: Default::default(),
            closed_order: VecDeque::new(),
            own_trade_ids: Default::default(),
            own_trade_order: VecDeque::new(),
            pending: false,
            child_side: Side::Buy,
            child_notional_micro: 0,
            last_send_ns: None,
            position: 0,
            base_units: 0,
            counter: 0,
            live: FxHashMap::default(),
            sent_ns: VecDeque::new(),
            ev_times: VecDeque::new(),
            child_times: VecDeque::new(),
            diag: DiagHandle::new(&KEYS),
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
    /// Whether a child order is scheduled or in flight.
    pub fn pending(&self) -> bool {
        self.pending
    }

    fn mid(&self) -> Option<i64> {
        match (self.best_bid, self.best_ask) {
            (Some(b), Some(a)) => Some(floor_div(b + a, 2)),
            (Some(b), None) => Some(b),
            (None, Some(a)) => Some(a),
            (None, None) => None,
        }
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

    fn on_tape(&mut self, t: &PublicTrade, ctx: &mut Ctx) {
        self.now_ns = self.now_ns.max(t.time_ns);
        if self.own_trade_ids.contains(&t.trade_id) {
            return;
        }
        let ms = floor_div(t.time_ns, NS_PER_MS);
        let key = (ms, kside(t.aggressor_side));
        let value = t.price as i128 * t.quantity as i128;
        if let Some(v) = self.open.get_mut(&key) {
            *v += value;
            return;
        }
        if self.closed.contains(&key) {
            self.diag.inc(D_LATE);
            return;
        }
        self.open.insert(key, value);
        self.diag.inc(D_TAPE);
        self.ev_times.push_back(t.time_ns);
        let side_s = if t.aggressor_side == Side::Buy { "B" } else { "S" };
        let delay = (ms + 1) * NS_PER_MS - t.time_ns + self.p.eval_margin_ns;
        ctx.push(Action::SetTimer {
            timer_id: Arc::from(format!("tf_ev:{ms}:{side_s}")),
            delay_ns: delay,
        });
    }

    fn pick(&mut self, which: u8) -> usize {
        let cum = match which {
            0 => &self.p.delay_cum,
            1 => &self.p.size_s_cum,
            _ => &self.p.size_m_cum,
        };
        let last = *cum.last().unwrap();
        let x = (self.rng.random() * last as f64) as i64;
        let cum = match which {
            0 => &self.p.delay_cum,
            1 => &self.p.size_s_cum,
            _ => &self.p.size_m_cum,
        };
        cum.partition_point(|c| *c <= x)
    }

    fn prune(&mut self, now: i64) {
        let cutoff = now - self.p.abort_window_ns;
        while matches!(self.ev_times.front(), Some(&t) if t < cutoff) {
            self.ev_times.pop_front();
        }
        while matches!(self.child_times.front(), Some(&t) if t < cutoff) {
            self.child_times.pop_front();
        }
    }

    fn suspended(&mut self) -> bool {
        let events = self.ev_times.len() as i64;
        if events < self.p.abort_min_events {
            return false;
        }
        let children = self.child_times.len() as i64;
        let m_hat = self.p.n_agents * children * PPM / (events + children);
        self.diag.set_max(D_M_HAT_MAX, m_hat);
        m_hat > self.p.abort_m_ppm
    }

    fn room(&self, side: Side, mid: i64) -> i64 {
        let lim = self.p.inventory_limit_notional;
        let lim_lots = lots_floor(lim.0.max(0) as u128, lim.1 as u128, self.p.lot, mid);
        let net: i64 = self.live.values().map(|v| v[0] - v[1]).sum();
        headroom_lots(side, self.base_units, net, lim_lots, self.p.base_units_per_lot)
    }

    fn evaluate(&mut self, key: Key, now: i64, ctx: &mut Ctx) {
        let Some(value) = self.open.remove(&key) else { return };
        self.closed.insert(key);
        self.closed_order.push_back(key);
        while matches!(self.closed_order.front(), Some(&(ms, _)) if ms < key.0 - 50) {
            let old = self.closed_order.pop_front().unwrap();
            self.closed.remove(&old);
        }
        self.prune(now);
        // class: value < bound / lot_notional  <=>  value * bound_den * lot_num < bound_num * lot_den
        let lot = self.p.lot;
        let below = |b: Q| -> bool {
            match (
                value.checked_mul(b.1).and_then(|x| x.checked_mul(lot.0 as i128)),
                b.0.checked_mul(lot.1 as i128),
            ) {
                (Some(l), Some(r)) => l < r,
                _ => (value as f64) < (b.0 as f64 / b.1 as f64) / (lot.0 as f64 / lot.1 as f64),
            }
        };
        let ci = if below(self.p.class_bounds[0]) {
            0
        } else if below(self.p.class_bounds[1]) {
            1
        } else {
            2
        };
        self.diag.inc(D_EVENTS + ci);
        let u = (self.rng.random() * PPM as f64) as i64;
        if u >= self.p.p_react_ppm[ci] {
            return;
        }
        let side = if key.1 == 0 { Side::Buy } else { Side::Sell };
        if self.suspended() {
            self.diag.inc(D_SKIP_ABORT);
            return;
        }
        if self.pending {
            self.diag.inc(D_SKIP_PENDING);
            return;
        }
        if matches!(self.last_send_ns, Some(l) if now - l < self.p.refractory_ns) {
            self.diag.inc(D_SKIP_REFRACTORY);
            return;
        }
        let mid = match (self.mid(), self.best_bid, self.best_ask) {
            (Some(m), Some(_), Some(_)) => m,
            _ => {
                self.diag.inc(D_SKIP_NOBOOK);
                return;
            }
        };
        if self.room(side, mid) < 1 {
            self.diag.inc(D_SKIP_INV);
            return;
        }
        // draws: delay bin, delay ms, size part, size bin, size inside the bin
        let i = self.pick(0);
        let (lo, hi, _) = self.p.delay_bins[i];
        let delay_ms = lo + (self.rng.random() * (hi - lo + 1) as f64) as i64;
        let part_s = ((self.rng.random() * PPM as f64) as i64) < self.p.p_part_s_ppm[ci];
        let (lo_n, hi_n, _) = if part_s {
            let i = self.pick(1);
            self.p.size_bins[i]
        } else {
            let i = self.pick(2);
            self.p.size_bins[self.p.size_s_bins + i]
        };
        let u = self.rng.random();
        self.child_notional_micro = ((lo_n * PPM) as f64 * (u * ((hi_n as f64) / (lo_n as f64)).ln()).exp()) as i64;
        self.child_side = side;
        self.pending = true;
        self.diag.inc(D_REACTS + ci);
        let target = (key.0 + delay_ms) * NS_PER_MS;
        ctx.push(Action::SetTimer {
            timer_id: Arc::from("tf_child"),
            delay_ns: (target - now).max(1),
        });
    }

    fn child(&mut self, ctx: &mut Ctx) {
        if !self.pending {
            return;
        }
        self.pending = false;
        if let Some(o) = self.order(self.child_side) {
            ctx.push(o);
        }
    }

    fn order(&mut self, side: Side) -> Option<Action> {
        let opposite = if side == Side::Buy {
            self.best_ask
        } else {
            self.best_bid
        };
        let (Some(opposite), Some(mid)) = (opposite, self.mid()) else {
            self.diag.inc(D_DROPPED);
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
        let size = min_lots.max(lots_floor(
            self.child_notional_micro.max(0) as u128,
            PPM as u128,
            self.p.lot,
            mid,
        ));
        let room = self.room(side, mid);
        let mut clipped = size;
        if room < size {
            clipped = if room >= 1 { clip_size(size, room, min_lots) } else { 0 };
            if clipped < 1 {
                self.diag.inc(D_DROPPED);
                return None;
            }
            self.diag.inc(D_CLIPPED);
        }
        self.counter += 1;
        let cid: Arc<str> = Arc::from(format!("tf-{}-{}", self.agent_id, self.counter));
        self.live
            .insert(cid.clone(), [if side == Side::Buy { clipped } else { -clipped }, 0]);
        self.sent_ns.push_back(now);
        self.child_times.push_back(now);
        self.last_send_ns = Some(now);
        self.diag.inc(D_CHILDREN);
        Some(submit(cid, &self.symbol, side, OrderType::Market, clipped, None, None))
    }

    fn fill(&mut self, signed_lots: i64) {
        self.position += signed_lots;
        self.base_units += signed_lots * self.p.base_units_per_lot;
    }
}

impl AgentLogic for TapeFollower {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        ctx.push(Action::Subscribe(Subscribe::new(
            self.symbol.clone(),
            MarketDataKind::L1,
            None,
        )));
        ctx.push(Action::Subscribe(Subscribe::new(
            self.symbol.clone(),
            MarketDataKind::Trades,
            None,
        )));
    }

    fn on_market_data(&mut self, event: &MarketEvent, ctx: &mut Ctx) {
        match event {
            MarketEvent::L1(q) => {
                self.now_ns = self.now_ns.max(q.time_ns);
                self.best_bid = q.bid_price;
                self.best_ask = q.ask_price;
            }
            MarketEvent::Trade(t) if t.symbol == self.symbol => self.on_tape(t, ctx),
            _ => {}
        }
    }

    fn on_timer(&mut self, timer_id: &str, t: i64, ctx: &mut Ctx) {
        self.now_ns = self.now_ns.max(t);
        if timer_id == "tf_child" {
            self.child(ctx);
        } else if let Some(rest) = timer_id.strip_prefix("tf_ev:") {
            if let Some((ms_s, side_s)) = rest.split_once(':') {
                if let Ok(ms) = ms_s.parse::<i64>() {
                    self.evaluate((ms, if side_s == "B" { 0 } else { 1 }), t, ctx);
                }
            }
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
        let live_filled = live[1];
        let terminal = matches!(
            r.status,
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected
        );
        if fill != 0 {
            self.note_own_trade(r.trade_id);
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
