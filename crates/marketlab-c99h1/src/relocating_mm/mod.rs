//! The `relocating_mm` behaviour: a two-sided market maker that keeps one bid and one ask one tick
//! apart and *relocates* them as a pair when its fair value moves far enough.
//!
//! # Model
//!
//! * **Fair value.** An exponential average of the book mid is corrected by two exponential filters
//!   of a perpetual reference feed (a fast and a slow ramp, `gain_*`), so quotes follow the
//!   reference with a configurable lag. The reference prices can be delayed (`perp_delay_ms_*`)
//!   to model the market maker's perception latency.
//! * **Target.** The target bid is the fair value minus an inventory skew
//!   (`skew_ticks_per_lot` per lot, clamped at the inventory limit); the ask is one tick above.
//! * **Relocation.** The quotes stay put until the target is `D` ticks away from the last
//!   decision (`D` is drawn per agent from a log-normal around `D_ticks_median`). The relocation
//!   then moves both orders, respecting `min_interval_ms`, a message budget
//!   (`msg_budget_per_s`/`msg_burst`) and a minimum interval between retargets.
//! * **Shortened windows.** When the visible size at the touch thins out by a fraction `herd_phi`
//!   (herd), or the reference jumps by `block_ticks` in `ft_window_ms` (block, with probability
//!   `block_p`), a short window opens in which a smaller displacement `herd_ticks` already triggers
//!   a relocation, optionally with priority over the message gate.
//! * **Snapping and rejoining.** With `snap_ticks` a relocation lands on a nearby price of the
//!   book instead of the raw target; with `rejoin_ticks` a resting quote far behind the touch
//!   rejoins it.
//! * **Orders** are post-only limit orders; filled or rejected sides refill after `refill_delay_ms`.
//!   Quote size is `quote_notional`, clipped to the inventory headroom.
//!
//! Only the `anchor_mode: midema` fair value is implemented; other modes and the fill-triggered
//! re-centre are refused by [`RelocatingMmParams::from_ext`]. Given the same events and the same
//! draws the agent emits the same actions and reaches the same state.
//!
//! # Public API
//! * [`RelocatingMmParams::from_ext`]: validate and convert the sidecar mapping of a group.
//! * [`RelocatingMm::new`]: the agent (`AgentLogic + Clone`). Construction draws one standard normal
//!   (`D`), then the reference delay, from the `"relocating_mm"` stream.
//! * [`RelocatingMm::handle`] gives a [`RelocatingMmHandle`]: the observation-only counters shared
//!   with the runner; [`RelocatingMmObs::diagnostics`] and [`RelocatingMmObs::flow_fair_diagnostics`]
//!   serialise them, and [`extension_diagnostics`] sums them per group.

pub mod params;

pub use params::RelocatingMmParams;

use anyhow::Result;
use marketlab_agents::common::{base_fee_units, clip_size, headroom_lots, min_sendable_lots};
use marketlab_agents::fast_tracking::{bernoulli_milli, draw_delay_ns, is_thinned, SlidingMax, NS_PER_MS};
use marketlab_agents::{AgentEnv, AgentRng, Draws};
use marketlab_agents_mm::quote_side::{QuoteSide, Request};
use marketlab_config::ResolvedGroup;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

const EVAL_TIMER: &str = "rmm_eval";
const PERP_TIMER: &str = "rmm_perp";
const FRAC_BITS: u32 = 16;
const SC: i128 = 1 << FRAC_BITS;
const SKEW_BITS: u32 = 32;
const E_BITS: u32 = 32;
const E_ALPHA_BITS: u32 = 30;
const MSG_UNIT: i128 = 1_000_000_000_000;
const BUDGET_RESERVE_MSGS: i128 = params::BUDGET_RESERVE_MSGS as i128;

/// What opened the current fill window. The discriminants are written to the state dump.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
enum WindowSource {
    /// A fill of the market maker (the fill re-centre rule; never opened in this model).
    Fill = 0,
    /// The visible size at the touch thinned out.
    Herd = 1,
    /// A block trade on the reference feed.
    Block = 2,
}

/// One side of the market maker's two-sided quote.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BookSide {
    Bid,
    Ask,
}

impl BookSide {
    /// Both sides, bid first.
    const BOTH: [BookSide; 2] = [BookSide::Bid, BookSide::Ask];

    /// Position in a [`PerSide`] pair.
    #[inline]
    fn index(self) -> usize {
        match self {
            BookSide::Bid => 0,
            BookSide::Ask => 1,
        }
    }

    /// The order side of a quote on this side of the book.
    #[inline]
    fn side(self) -> Side {
        match self {
            BookSide::Bid => Side::Buy,
            BookSide::Ask => Side::Sell,
        }
    }
}

/// A `(bid, ask)` pair indexed by [`BookSide`].
#[derive(Clone, Debug)]
struct PerSide<T>([T; 2]);

impl<T> std::ops::Index<BookSide> for PerSide<T> {
    type Output = T;
    #[inline]
    fn index(&self, s: BookSide) -> &T {
        &self.0[s.index()]
    }
}

impl<T> std::ops::IndexMut<BookSide> for PerSide<T> {
    #[inline]
    fn index_mut(&mut self, s: BookSide) -> &mut T {
        &mut self.0[s.index()]
    }
}

/// Keeps a quote off the opposite side: a bid is pulled below the reference ask and an ask above
/// the reference bid (never below one tick).
#[inline]
fn guard_price(side: Side, price: i64, rf: Option<i64>) -> i64 {
    let mut out = price;
    if let Some(r) = rf {
        if side == Side::Buy && price >= r {
            out = r - 1;
        } else if side == Side::Sell && price <= r {
            out = r + 1;
        }
    }
    out.max(1)
}

/// `int((1.0 - 0.5 ** (dt / hl)) * 2**30)` (transient float, truncated).
#[inline]
fn decay_alpha(dt: i64, half_life_ns: i64) -> i128 {
    ((1.0 - 0.5f64.powf(dt as f64 / half_life_ns as f64)) * (1u64 << E_ALPHA_BITS) as f64) as i128
}

// ------------------------------------------------------------------------- diagnostics

/// Counters and deviation statistics of one agent. Observation only; they never feed back into
/// decisions.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RelocatingMmDiag {
    /// Completed relocations of the quote pair.
    pub relocations: i64,
    /// Moves sent while a relocation was still in progress or to retarget live quotes.
    pub retargets: i64,
    /// Sides re-quoted after being filled or cancelled.
    pub refills: i64,
    /// Orders submitted.
    pub submits: i64,
    /// Amends sent.
    pub amends: i64,
    /// Cancels sent.
    pub cancels: i64,
    /// Order messages sent (submits, amends and cancels).
    pub msgs: i64,
    /// Quotes that were completely filled.
    pub full_fills: i64,
    /// Post-only rejections received.
    pub post_only_rejections: i64,
    /// Relocations deferred by the minimum interval.
    pub deferred: i64,
    /// Quotes pulled back by the guard against crossing.
    pub guard_clips: i64,
    /// Amends that closed a wide spread at once.
    pub gap_closes: i64,
    /// Retargets deferred by the minimum retarget interval.
    pub retarget_deferred: i64,
    /// Moves deferred because the message budget was exhausted.
    pub budget_skips: i64,
    /// Reference prices that were applied after the perception delay.
    pub perp_delayed: i64,
    /// Perception delay drawn for this agent, in milliseconds.
    pub perp_delay_ms_sum: i64,
    /// Windows opened by the herd rule.
    pub herd_triggers: i64,
    /// Relocations completed on a herd window.
    pub herd_relocations: i64,
    /// Block episodes seen (a large reference move against the target).
    pub block_episodes: i64,
    /// Windows opened by the block rule.
    pub block_triggers: i64,
    /// Relocations completed on a block window.
    pub block_relocations: i64,
    /// Move batches sent with priority over the message gate.
    pub priority_batches: i64,
    /// Relocations that snapped to a book price.
    pub snaps: i64,
    /// Sum of the snap distances, in ticks.
    pub snap_dist_abs_sum: i64,
    /// Snap candidates rejected for moving against the relocation direction.
    pub snap_back_rejected: i64,
    /// Quotes that rejoined the touch.
    pub rejoins: i64,
    // deviation and time statistics
    /// Evaluations with a fair value and a mid.
    pub evaluations: i64,
    /// Sum of the absolute deviation of the fair value from the mid, in ticks.
    pub dev_abs_sum_ticks: f64,
    /// Sum of the squared deviation, in ticks squared.
    pub dev_sq_sum_ticks: f64,
    /// Largest absolute deviation, in ticks.
    pub dev_abs_max_ticks: f64,
    /// Time with both sides quoted, in nanoseconds.
    pub two_sided_ns: i64,
    /// Time the bid was at the touch, in nanoseconds.
    pub bid_at_touch_ns: i64,
    /// Time the ask was at the touch, in nanoseconds.
    pub ask_at_touch_ns: i64,
    /// Time observed, in nanoseconds.
    pub observed_ns: i64,
    /// The relocation distance `D` drawn for this agent, in ticks.
    pub d_ticks: i64,
}

/// Which optional groups of counters are reported, given the parameters.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DiagKeys {
    /// The reference perception delay is on.
    pub perp_delay: bool,
    /// The herd rule is on.
    pub herd: bool,
    /// The block rule is on.
    pub block: bool,
    /// A priority option is on.
    pub priority: bool,
    /// Snapping is on.
    pub snap: bool,
    /// Snap candidates against the relocation direction are rejected.
    pub snap_direction: bool,
    /// The rejoin rule is on.
    pub rejoin: bool,
}

impl DiagKeys {
    fn of(p: &RelocatingMmParams) -> Self {
        DiagKeys {
            perp_delay: p.perp_delay_median_ms > 0.0 || p.perp_delay_high_ms.is_some(),
            herd: !p.herd_phi.is_zero(),
            block: p.block_p_milli > 0,
            priority: p.ft_priority || p.ft_priority_window,
            snap: p.snap_ticks > 0,
            snap_direction: p.snap_direction,
            rejoin: p.rejoin_ticks > 0,
        }
    }
}

/// Shared observation state of one agent (cloning the agent shares it).
#[derive(Clone, Debug, Default)]
pub struct RelocatingMmObs {
    /// Which optional counters are reported.
    pub keys: DiagKeys,
    /// The counters.
    pub diag: RelocatingMmDiag,
}

/// Handle the runner keeps on one agent's counters.
pub type RelocatingMmHandle = Arc<Mutex<RelocatingMmObs>>;

impl RelocatingMmObs {
    /// The counters as a JSON map in reporting order, plus `d_ticks`.
    pub fn diagnostics(&self) -> Map<String, Value> {
        let mut m = self.diag_without_d();
        m.insert("d_ticks".into(), json!(self.diag.d_ticks));
        m
    }

    fn diag_without_d(&self) -> Map<String, Value> {
        let d = &self.diag;
        let k = &self.keys;
        let mut m = Map::new();
        for (key, v) in [
            ("relocations", d.relocations),
            ("retargets", d.retargets),
            ("refills", d.refills),
            ("submits", d.submits),
            ("amends", d.amends),
            ("cancels", d.cancels),
            ("msgs", d.msgs),
            ("full_fills", d.full_fills),
            ("post_only_rejections", d.post_only_rejections),
            ("deferred", d.deferred),
            ("guard_clips", d.guard_clips),
            ("gap_closes", d.gap_closes),
            ("retarget_deferred", d.retarget_deferred),
            ("budget_skips", d.budget_skips),
        ] {
            m.insert(key.into(), json!(v));
        }
        if k.perp_delay {
            m.insert("perp_delayed".into(), json!(d.perp_delayed));
            m.insert("perp_delay_ms_sum".into(), json!(d.perp_delay_ms_sum));
        }
        if k.herd {
            m.insert("herd_triggers".into(), json!(d.herd_triggers));
            m.insert("herd_relocations".into(), json!(d.herd_relocations));
        }
        if k.block {
            m.insert("block_episodes".into(), json!(d.block_episodes));
            m.insert("block_triggers".into(), json!(d.block_triggers));
            m.insert("block_relocations".into(), json!(d.block_relocations));
        }
        if k.priority {
            m.insert("priority_batches".into(), json!(d.priority_batches));
        }
        if k.snap {
            m.insert("snaps".into(), json!(d.snaps));
            m.insert("snap_dist_abs_sum".into(), json!(d.snap_dist_abs_sum));
        }
        if k.snap_direction {
            m.insert("snap_back_rejected".into(), json!(d.snap_back_rejected));
        }
        if k.rejoin {
            m.insert("rejoins".into(), json!(d.rejoins));
        }
        m
    }

    /// The fair-value and quoting-time diagnostics as a JSON map.
    pub fn flow_fair_diagnostics(&self) -> Map<String, Value> {
        let d = &self.diag;
        let k = &self.keys;
        let mut m = Map::new();
        m.insert("observations".into(), json!(0));
        m.insert("events".into(), json!(0));
        m.insert("evaluations".into(), json!(d.evaluations));
        m.insert("dev_abs_sum_ticks".into(), json!(d.dev_abs_sum_ticks));
        m.insert("dev_sq_sum_ticks".into(), json!(d.dev_sq_sum_ticks));
        m.insert("dev_abs_max_ticks".into(), json!(d.dev_abs_max_ticks));
        m.insert("clamp_hits".into(), json!(0));
        m.insert("evaluations_at_bound".into(), json!(0));
        m.insert("actions_sent".into(), json!(d.msgs));
        m.insert("submits".into(), json!(d.submits));
        m.insert("amends".into(), json!(d.amends));
        m.insert("cancels".into(), json!(d.cancels));
        m.insert("two_sided_ns".into(), json!(d.two_sided_ns));
        m.insert("bid_at_touch_ns".into(), json!(d.bid_at_touch_ns));
        m.insert("ask_at_touch_ns".into(), json!(d.ask_at_touch_ns));
        m.insert("observed_ns".into(), json!(d.observed_ns));
        m.insert("relocations".into(), json!(d.relocations));
        if k.herd {
            m.insert("herd_triggers".into(), json!(d.herd_triggers));
            m.insert("herd_relocations".into(), json!(d.herd_relocations));
        }
        if k.block {
            m.insert("block_triggers".into(), json!(d.block_triggers));
            m.insert("block_episodes".into(), json!(d.block_episodes));
            m.insert("block_relocations".into(), json!(d.block_relocations));
        }
        if k.priority {
            m.insert("priority_batches".into(), json!(d.priority_batches));
        }
        if k.snap {
            m.insert("snaps".into(), json!(d.snaps));
            m.insert("snap_dist_abs_sum".into(), json!(d.snap_dist_abs_sum));
        }
        if k.snap_direction {
            m.insert("snap_back_rejected".into(), json!(d.snap_back_rejected));
        }
        if k.rejoin {
            m.insert("rejoins".into(), json!(d.rejoins));
        }
        m
    }
}

/// The `extension_diagnostics` entry for one group of relocating market makers: every counter except
/// `d_ticks` summed over the agents (keys in first-seen order), then `agents`.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn extension_diagnostics<'a>(handles: impl IntoIterator<Item = &'a RelocatingMmHandle>) -> Value {
    let mut total: Map<String, Value> = Map::new();
    let mut agents = 0i64;
    for h in handles {
        let o = h.lock().unwrap();
        for (k, v) in o.diag_without_d() {
            let add = v.as_i64().unwrap();
            let cur = total.get(&k).and_then(|x| x.as_i64()).unwrap_or(0);
            total.insert(k, json!(cur + add));
        }
        agents += 1;
    }
    total.insert("agents".into(), json!(agents));
    Value::Object(total)
}

/// The fair-value diagnostics of one agent as a JSON value.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn flow_fair_json(h: &RelocatingMmHandle) -> Value {
    Value::Object(h.lock().unwrap().flow_fair_diagnostics())
}

impl RelocatingMmObs {
    /// This agent's contribution to `extension_diagnostics[group]`: `diagnostics` without
    /// The counters in reporting order, without `d_ticks` (the caller sums over the group and adds `agents`).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn ext_diagnostics(&self) -> Vec<(String, i64)> {
        self.diag_without_d()
            .into_iter()
            .map(|(k, v)| (k, v.as_i64().unwrap()))
            .collect()
    }
}

/// Sidecar adapter: builds the boxed agent of one replica of `group`. `spec` is the group's sidecar
/// mapping as written (`behaviour` included), `rng` the agent's `"relocating_mm"` stream. Returns the
/// agent and its diagnostics handle.
///
/// # Errors
/// Fails if the mapping is invalid for this behaviour.
pub fn build_ext(
    group: &ResolvedGroup,
    spec: &Value,
    agent_id: i64,
    env: &AgentEnv,
    rng: AgentRng,
) -> Result<(Box<dyn marketlab_core::kernel::DynAgent>, RelocatingMmHandle)> {
    let params = Arc::new(
        RelocatingMmParams::from_ext(spec, group, env).map_err(|e| e.context(format!("group {:?}", group.name)))?,
    );
    let a = RelocatingMm::new(params, env.symbol.clone(), agent_id, rng)?;
    let h = a.handle();
    Ok((Box::new(a), h))
}

// ------------------------------------------------------------------------------- agent

/// The relocating market maker (see the module documentation).
#[derive(Clone)]
pub struct RelocatingMm {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<RelocatingMmParams>,
    rng: AgentRng,
    eval_timer: Arc<str>,
    perp_timer: Arc<str>,
    ref_symbol: Option<Arc<str>>,

    /// Relocation distance `D` drawn for this agent, in ticks.
    pub d_ticks: i64,
    perp_delay_ns: i64,
    skew_per_lot: i128,

    sides: PerSide<QuoteSide>,
    remaining: PerSide<Option<i64>>,
    due: PerSide<Option<i64>>,
    wait_l1: PerSide<bool>,
    clipped: PerSide<bool>,
    counter: u64,
    position: i64,
    base_units: i64,
    applied: HashMap<i64, i64>,

    view_bid: Option<i64>,
    view_ask: Option<i64>,
    view_bid_guard_ns: Option<i64>,
    view_ask_guard_ns: Option<i64>,
    last_l1_ns: Option<i64>,
    mid2: Option<i64>,
    perp: Option<i64>,
    m_f: Option<i128>,
    m_ns: i64,
    e_f: i128,
    e_ns: i64,
    e2_f: i128,

    anchor: Option<i64>,
    dead_ref: Option<i64>,
    last_reloc_ns: Option<i64>,
    retarget: bool,
    reloc_active: bool,
    tb_dec: Option<i64>,
    view_bid_qty: Option<i64>,
    view_ask_qty: Option<i64>,
    timer_armed: bool,
    last_msg_ns: Option<i64>,
    tokens: i128,
    bucket_ns: Option<i64>,
    defer_pending: bool,
    gate_wait: Option<i64>,
    gating: bool,

    fill_dir: i64,
    fill_until_ns: i64,
    fill_pending: bool,
    win_ticks: i64,
    win_src: WindowSource,
    pending_src: WindowSource,
    perp_q: VecDeque<(i64, i64)>,
    perp_timer_armed: bool,
    herd_on: bool,
    bid_ring: SlidingMax,
    ask_ring: SlidingMax,
    perp_hist: VecDeque<(i64, i64)>,
    ep_last_ns: Option<i64>,
    ep_dir: i64,
    ep_hit: bool,
    ep_open: bool,
    prio_cont: bool,
    prio_until: i64,

    diag: RelocatingMmDiag,
    rep_last_ns: Option<i64>,
    handle: RelocatingMmHandle,
}

impl RelocatingMm {
    /// Creates the agent. Draws: one standard normal (for `D`), then the reference delay (one
    /// integer in `[low, high]`, or one standard normal with the log-normal median, or none).
    ///
    /// # Errors
    /// Currently never fails; the `Result` is kept for parameter checks.
    pub fn new(params: Arc<RelocatingMmParams>, symbol: Arc<str>, agent_id: i64, mut rng: AgentRng) -> Result<Self> {
        let p = params.clone();
        let z = rng.standard_normal();
        let d_ticks = ((p.d_ticks_median * (p.d_sigma * z).exp()).round_ties_even() as i64).max(1);
        let perp_delay_ns = if let (Some(lo), Some(hi)) = (p.perp_delay_low_ms, p.perp_delay_high_ms) {
            rng.integers_range(lo, hi + 1) * NS_PER_MS
        } else if p.perp_delay_median_ms > 0.0 {
            draw_delay_ns(&mut rng, p.perp_delay_median_ms, p.perp_delay_sigma)
        } else {
            0
        };
        let skew_per_lot = (p.skew_ticks_per_lot * (1u64 << SKEW_BITS) as f64).round_ties_even() as i128;
        let keys = DiagKeys::of(&p);
        let mut diag = RelocatingMmDiag {
            d_ticks,
            ..Default::default()
        };
        if keys.perp_delay {
            diag.perp_delay_ms_sum = perp_delay_ns.div_euclid(NS_PER_MS);
        }
        let handle: RelocatingMmHandle = Arc::new(Mutex::new(RelocatingMmObs {
            keys,
            diag: diag.clone(),
        }));
        Ok(RelocatingMm {
            agent_id,
            symbol,
            rng,
            eval_timer: Arc::from(EVAL_TIMER),
            perp_timer: Arc::from(PERP_TIMER),
            ref_symbol: p.reference_symbol.as_deref().map(Arc::from),
            d_ticks,
            perp_delay_ns,
            skew_per_lot,
            sides: PerSide([QuoteSide::default(), QuoteSide::default()]),
            remaining: PerSide([None, None]),
            due: PerSide([Some(0), Some(0)]),
            wait_l1: PerSide([false, false]),
            clipped: PerSide([false, false]),
            counter: 0,
            position: 0,
            base_units: 0,
            applied: HashMap::new(),
            view_bid: None,
            view_ask: None,
            view_bid_guard_ns: None,
            view_ask_guard_ns: None,
            last_l1_ns: None,
            mid2: None,
            perp: None,
            m_f: None,
            m_ns: 0,
            e_f: 0,
            e_ns: 0,
            e2_f: 0,
            anchor: None,
            dead_ref: None,
            last_reloc_ns: None,
            retarget: false,
            reloc_active: false,
            tb_dec: None,
            view_bid_qty: None,
            view_ask_qty: None,
            timer_armed: false,
            last_msg_ns: None,
            tokens: p.msg_burst.unwrap_or(0) as i128 * MSG_UNIT,
            bucket_ns: None,
            defer_pending: false,
            gate_wait: None,
            gating: p.retarget_min_interval_ns > 0 || p.msg_rate_milli_per_s.is_some(),
            fill_dir: 0,
            fill_until_ns: 0,
            fill_pending: false,
            win_ticks: p.fill_ticks,
            win_src: WindowSource::Fill,
            pending_src: WindowSource::Fill,
            perp_q: VecDeque::new(),
            perp_timer_armed: false,
            herd_on: keys.herd,
            bid_ring: SlidingMax::new(p.ft_window_ns),
            ask_ring: SlidingMax::new(p.ft_window_ns),
            perp_hist: VecDeque::new(),
            ep_last_ns: None,
            ep_dir: 0,
            ep_hit: false,
            ep_open: false,
            prio_cont: false,
            prio_until: 0,
            diag,
            rep_last_ns: None,
            handle,
            p: params,
        })
    }

    /// The handle on this agent's diagnostics (shared with clones of this agent).
    pub fn handle(&self) -> RelocatingMmHandle {
        self.handle.clone()
    }

    /// Net position in lots.
    pub fn position(&self) -> i64 {
        self.position
    }

    /// Price at which the last relocation landed, in ticks (`None` before the first quote).
    pub fn anchor(&self) -> Option<i64> {
        self.anchor
    }

    /// The reference-feed perception delay drawn for this agent, in nanoseconds.
    pub fn perp_delay_ns(&self) -> i64 {
        self.perp_delay_ns
    }

    /// The parameters of this agent.
    pub fn params(&self) -> &RelocatingMmParams {
        &self.p
    }

    fn publish(&self) {
        self.handle.lock().unwrap().diag.clone_from(&self.diag);
    }

    // ---- Strategy interface ---------------------------------------------------

    /// Subscriptions at start: L1 quotes and, when a reference symbol is set, the reference feed.
    pub fn start_actions(&self) -> Vec<Action> {
        let mut out = vec![Action::Subscribe(Subscribe::new(
            self.symbol.clone(),
            MarketDataKind::L1,
            None,
        ))];
        if let Some(r) = &self.ref_symbol {
            out.push(Action::Subscribe(Subscribe::new(
                r.clone(),
                MarketDataKind::ReferenceTrades,
                None,
            )));
        }
        out
    }

    /// Handles a market-data event (L1 quote or reference-feed price).
    pub fn handle_market_data(&mut self, event: &MarketEvent) -> Vec<Action> {
        let out = match event {
            MarketEvent::Reference(r) => {
                self.account(r.time_ns);
                self.on_perp(r.time_ns, r.price)
            }
            MarketEvent::L1(q) => {
                self.account(q.time_ns);
                self.on_l1(q)
            }
            MarketEvent::Trade(t) => {
                self.account(t.time_ns);
                Vec::new()
            }
            MarketEvent::L2(d) => {
                self.account(d.time_ns);
                Vec::new()
            }
        };
        self.publish();
        out
    }

    /// Handles one of the agent's timers (evaluation or delayed reference price).
    pub fn handle_timer(&mut self, timer_id: &str, t: i64) -> Vec<Action> {
        self.account(t);
        let out = if timer_id == PERP_TIMER {
            self.on_perp_timer(t)
        } else if timer_id != EVAL_TIMER {
            Vec::new()
        } else {
            self.timer_armed = false;
            let retry = self.defer_pending;
            self.defer_pending = false;
            self.evaluate(t, false, retry)
        };
        self.publish();
        out
    }

    /// Handles an execution report; may trigger an evaluation.
    pub fn handle_report(&mut self, r: &ExecutionReport) -> Vec<Action> {
        let out = self.on_report(r);
        self.publish();
        out
    }

    fn on_report(&mut self, r: &ExecutionReport) -> Vec<Action> {
        self.account(r.time_ns);
        self.base_units -= base_fee_units(r, &self.p.base_asset);
        let Some(s) = self.resolve_side(r) else {
            return Vec::new();
        };
        let status = r.status;
        let oid = r.order_id;
        let sign = if s == BookSide::Bid { 1 } else { -1 };
        let upl = self.p.base_units_per_lot;
        let is_fill_status = matches!(status, OrderStatus::PartiallyFilled | OrderStatus::Filled);
        if is_fill_status && r.last_filled_qty > 0 {
            let side = &self.sides[s];
            let late = !self.applied.contains_key(&oid)
                && side.order_id != Some(oid)
                && side.knows(oid)
                && status == OrderStatus::PartiallyFilled;
            if !late {
                *self.applied.entry(oid).or_insert(0) += r.last_filled_qty;
                self.position += sign * r.last_filled_qty;
                self.base_units += sign * r.last_filled_qty * upl;
            }
        }
        if matches!(
            status,
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired
        ) {
            let missing = r.cumulative_filled_qty - self.applied.remove(&oid).unwrap_or(0);
            if missing > 0 {
                self.position += sign * missing;
                self.base_units += sign * missing * upl;
            }
        }
        self.note_post_only_rejection(s, r);

        let was_inflight = self.sides[s].inflight();
        let tracked_before = self.sides[s].order_id;
        self.sides[s].apply(r);
        let side = &self.sides[s];
        if side.order_id.is_none() {
            if !side.inflight() {
                self.remaining[s] = None;
            }
        } else if side.order_id == Some(oid)
            && matches!(
                status,
                OrderStatus::Accepted | OrderStatus::PartiallyFilled | OrderStatus::Amended
            )
        {
            self.remaining[s] = Some(r.remaining_qty);
        }
        let side = &self.sides[s];
        let emptied = tracked_before.is_some() && side.order_id.is_none() && !side.inflight();
        let mut actions = Vec::new();
        let post_only_rej = status == OrderStatus::Rejected && r.reason == Some(RejectReason::PostOnlyWouldTake);
        if emptied || (was_inflight && side.order_id.is_none() && !side.inflight()) {
            let full_fill = status == OrderStatus::Filled && tracked_before == Some(oid);
            if full_fill {
                self.diag.full_fills += 1;
                self.due[s] = Some(r.time_ns + self.p.refill_delay_ns);
                actions.push(Action::SetTimer {
                    timer_id: self.eval_timer.clone(),
                    delay_ns: self.p.refill_delay_ns.max(0),
                });
            } else if status == OrderStatus::Rejected && !post_only_rej {
                self.due[s] = Some(r.time_ns + 100 * NS_PER_MS);
                actions.push(Action::SetTimer {
                    timer_id: self.eval_timer.clone(),
                    delay_ns: 100 * NS_PER_MS,
                });
            } else {
                self.due[s] = Some(r.time_ns);
            }
            if post_only_rej {
                self.wait_l1[s] = true;
            }
        }
        let own_fill = is_fill_status && r.last_filled_qty > 0;
        let resolved = was_inflight && !self.sides[s].inflight();
        if own_fill || resolved || emptied {
            let more = self.evaluate(r.time_ns, false, false);
            actions.extend(more);
        }
        actions
    }

    /// Accumulates the time statistics (observed time, two-sided time, time at the touch) up to `now`.
    fn account(&mut self, now: i64) {
        let last = self.rep_last_ns;
        self.rep_last_ns = Some(match last {
            None => now,
            Some(l) => l.max(now),
        });
        let Some(last) = last else { return };
        if now <= last {
            return;
        }
        let dt = now - last;
        let d = &mut self.diag;
        d.observed_ns += dt;
        let bid_p = if self.sides[BookSide::Bid].order_id.is_some() {
            self.sides[BookSide::Bid].confirmed_price
        } else {
            None
        };
        let ask_p = if self.sides[BookSide::Ask].order_id.is_some() {
            self.sides[BookSide::Ask].confirmed_price
        } else {
            None
        };
        if bid_p.is_some() && ask_p.is_some() {
            d.two_sided_ns += dt;
        }
        if bid_p.is_some() && self.view_bid.is_some() && bid_p == self.view_bid {
            d.bid_at_touch_ns += dt;
        }
        if ask_p.is_some() && self.view_ask.is_some() && ask_p == self.view_ask {
            d.ask_at_touch_ns += dt;
        }
    }

    // ---- market data ---------------------------------------------------------

    /// Handles an L1 quote: updates the visible book and the mid filter, checks the herd rule and evaluates.
    fn on_l1(&mut self, q: &L1Quote) -> Vec<Action> {
        if let Some(l) = self.last_l1_ns {
            if q.time_ns <= l {
                return Vec::new();
            }
        }
        self.last_l1_ns = Some(q.time_ns);
        let t = q.time_ns;
        let bid_qty = q.bid_price.map(|_| q.bid_qty);
        let ask_qty = q.ask_price.map(|_| q.ask_qty);
        if self.view_bid_guard_ns.is_none_or(|g| t >= g) {
            self.view_bid = q.bid_price;
            self.view_bid_qty = bid_qty;
            self.view_bid_guard_ns = None;
        }
        if self.view_ask_guard_ns.is_none_or(|g| t >= g) {
            self.view_ask = q.ask_price;
            self.view_ask_qty = ask_qty;
            self.view_ask_guard_ns = None;
        }
        let (Some(bp), Some(ap)) = (q.bid_price, q.ask_price) else {
            return Vec::new();
        };
        self.advance_m(t);
        self.mid2 = Some(bp + ap);
        if self.m_f.is_none() {
            self.m_f = Some(((bp + ap) as i128) << (E_BITS - 1));
            self.m_ns = t;
        }
        self.advance_e(t);
        if self.herd_on {
            self.herd_check(t, q.bid_price, bid_qty, q.ask_price, ask_qty);
        }
        let mut actions = self.evaluate(t, true, false);
        if self.p.rejoin_ticks > 0 {
            let more = self.rejoin(t);
            actions.extend(more);
        }
        actions
    }

    /// Size visible at `price`, excluding the agent's own resting order.
    fn visible(&self, s: BookSide, price: Option<i64>, qty: Option<i64>) -> i64 {
        let (Some(price), Some(qty)) = (price, qty) else {
            return 0;
        };
        let st = &self.sides[s];
        let mut own = 0;
        if st.order_id.is_some() && st.confirmed_price == Some(price) {
            own = self.remaining[s].unwrap_or(0);
        }
        (qty - own).max(0)
    }

    /// Handles a reference-feed price: applied at once, or queued behind the perception delay.
    fn on_perp(&mut self, t: i64, price: i64) -> Vec<Action> {
        let delay = self.perp_delay_ns;
        if delay <= 0 {
            self.apply_perp(t, price);
            return self.evaluate(t, false, false);
        }
        self.perp_q.push_back((t + delay, price));
        if self.perp_timer_armed {
            return Vec::new();
        }
        self.perp_timer_armed = true;
        vec![Action::SetTimer {
            timer_id: self.perp_timer.clone(),
            delay_ns: delay,
        }]
    }

    /// Applies the queued reference prices that have come due.
    fn on_perp_timer(&mut self, t: i64) -> Vec<Action> {
        self.perp_timer_armed = false;
        let mut applied = false;
        while let Some(&(due, price)) = self.perp_q.front() {
            if due > t {
                break;
            }
            self.perp_q.pop_front();
            self.apply_perp(t, price);
            self.diag.perp_delayed += 1;
            applied = true;
        }
        let mut actions = Vec::new();
        if let Some(&(due, _)) = self.perp_q.front() {
            self.perp_timer_armed = true;
            actions.push(Action::SetTimer {
                timer_id: self.perp_timer.clone(),
                delay_ns: (due - t).max(1),
            });
        }
        if applied {
            let more = self.evaluate(t, false, false);
            actions.extend(more);
        }
        actions
    }

    /// Moves the fast and slow reference filters toward the last perceived reference price.
    fn advance_e(&mut self, t: i64) {
        let Some(perp) = self.perp else { return };
        let dt = t - self.e_ns;
        if dt > 0 {
            let target = (perp as i128) << E_BITS;
            let alpha = decay_alpha(dt, self.p.gain_half_life_ns);
            self.e_f += ((target - self.e_f) * alpha) >> E_ALPHA_BITS;
            // the slow ramp always has a positive half-life in this anchor mode
            let alpha2 = decay_alpha(dt, self.p.gain2_half_life_ns);
            self.e2_f += ((target - self.e2_f) * alpha2) >> E_ALPHA_BITS;
            self.e_ns = t;
        }
    }

    /// Moves the mid filter toward the current mid (the filter clock only advances on a non-zero step).
    fn advance_m(&mut self, t: i64) {
        let (Some(m_f), Some(mid2)) = (self.m_f, self.mid2) else {
            return;
        };
        let dt = t - self.m_ns;
        if dt > 0 {
            let alpha = decay_alpha(dt, self.p.mid_half_life_ns);
            if alpha > 0 {
                self.m_f = Some(m_f + (((((mid2 as i128) << (E_BITS - 1)) - m_f) * alpha) >> E_ALPHA_BITS));
                self.m_ns = t;
            }
        }
    }

    /// Applies a perceived reference price to the filters and runs the block check.
    fn apply_perp(&mut self, t: i64, price: i64) {
        if self.perp.is_none() {
            self.e_f = (price as i128) << E_BITS;
            self.e2_f = (price as i128) << E_BITS;
            self.e_ns = t;
        } else {
            self.advance_e(t);
        }
        self.perp = Some(price);
        if self.p.block_p_milli > 0 {
            self.block_check(t, price);
        }
    }

    /// Inventory skew of the target, in fixed-point ticks.
    fn skew_q(&self) -> i128 {
        let limit = self.p.inventory_limit_lots;
        let inventory = self.position.clamp(-limit, limit);
        (self.skew_per_lot * inventory as i128) >> (SKEW_BITS - FRAC_BITS)
    }

    /// Records where a relocation landed.
    fn land(&mut self, level: i64) {
        self.anchor = Some(level);
    }

    /// Opens a shortened-displacement window in `direction` unless one is already open.
    fn open_window(&mut self, t: i64, direction: i64, src: WindowSource) -> bool {
        if self.fill_dir != 0 && t < self.fill_until_ns {
            return false;
        }
        self.fill_dir = direction;
        self.fill_until_ns = t + self.p.ft_window_ns;
        self.win_ticks = self.p.herd_ticks.min(self.d_ticks);
        self.win_src = src;
        true
    }

    /// Herd rule: opens a window when the visible touch size has thinned out against the recent peak
    /// on the side the target is moving toward.
    fn herd_check(&mut self, t: i64, bp: Option<i64>, bq: Option<i64>, ap: Option<i64>, aq: Option<i64>) {
        let phi = self.p.herd_phi;
        let mut thinned = PerSide([false, false]);
        for (i, (price, qty)) in BookSide::BOTH.into_iter().zip([(bp, bq), (ap, aq)]) {
            let (Some(price), Some(qty)) = (price, qty) else {
                if i == BookSide::Bid {
                    self.bid_ring.clear();
                } else {
                    self.ask_ring.clear();
                }
                continue;
            };
            let st = &self.sides[i];
            let mut own = 0;
            if st.order_id.is_some() && st.confirmed_price == Some(price) {
                own = self.remaining[i].unwrap_or(0);
            }
            let visible = (qty - own).max(0);
            let ring = if i == BookSide::Bid {
                &mut self.bid_ring
            } else {
                &mut self.ask_ring
            };
            let peak = ring.push(t, price, visible);
            thinned[i] = is_thinned(visible, peak, phi);
        }
        let Some(anchor) = self.anchor else { return };
        if !(thinned[BookSide::Bid] || thinned[BookSide::Ask]) {
            return;
        }
        let Some(tb) = self.target_bid() else { return };
        let lag = tb - anchor;
        let mut direction = 0;
        if lag <= -self.p.herd_ticks && thinned[BookSide::Bid] {
            direction = -1;
        } else if lag >= self.p.herd_ticks && thinned[BookSide::Ask] {
            direction = 1;
        }
        if direction != 0 && self.open_window(t, direction, WindowSource::Herd) {
            self.diag.herd_triggers += 1;
        }
    }

    /// Block rule: a large move of the reference within the window may open a window, with a
    /// per-episode probability.
    fn block_check(&mut self, t: i64, price: i64) {
        let horizon = t - self.p.ft_window_ns;
        while self.perp_hist.len() > 1 && self.perp_hist[1].0 <= horizon {
            self.perp_hist.pop_front();
        }
        let rf = match self.perp_hist.front() {
            Some(&(t0, p0)) if t0 <= horizon => Some(p0),
            _ => None,
        };
        self.perp_hist.push_back((t, price));
        let (Some(rf), Some(anchor)) = (rf, self.anchor) else {
            return;
        };
        let mv = price - rf;
        if mv.abs() < self.p.block_ticks {
            return;
        }
        let Some(tb) = self.target_bid() else { return };
        let lag = tb - anchor;
        if lag.abs() < self.p.herd_ticks || (lag > 0) != (mv > 0) {
            return;
        }
        let direction = if mv > 0 { 1 } else { -1 };
        if self.ep_last_ns.is_none_or(|l| t - l > self.p.ft_window_ns) || direction != self.ep_dir {
            self.diag.block_episodes += 1;
            self.ep_hit = bernoulli_milli(&mut self.rng, self.p.block_p_milli);
            self.ep_open = false;
        }
        self.ep_last_ns = Some(t);
        self.ep_dir = direction;
        if self.ep_hit && !self.ep_open && self.open_window(t, direction, WindowSource::Block) {
            self.ep_open = true;
            self.diag.block_triggers += 1;
        }
    }

    // ---- target -------------------------------------------------------------

    /// Fair value in fixed-point ticks: the mid filter plus the fast and slow reference corrections.
    fn fair_q(&self) -> Option<i128> {
        let Some(m_f) = self.m_f else {
            return self.mid2.map(|m| m as i128 * (SC / 2));
        };
        let mut fair = m_f >> (E_BITS - FRAC_BITS);
        if let Some(perp) = self.perp {
            let p = &*self.p;
            fair += ((p.gain_fast_milli as i128 * (((perp as i128) << E_BITS) - self.e_f)) >> (E_BITS - FRAC_BITS))
                .div_euclid(1000);
            fair += ((p.gain_long2_milli as i128 * (self.e_f - self.e2_f)) >> (E_BITS - FRAC_BITS)).div_euclid(1000);
        }
        Some(fair)
    }

    /// Target bid in ticks: fair value minus the inventory skew (at least one tick).
    fn target_bid(&self) -> Option<i64> {
        let fair = self.fair_q()?;
        Some((((fair - self.skew_q()) >> FRAC_BITS) as i64).max(1))
    }

    /// The touch price on a side if other participants display size there (own size excluded).
    fn others_best(&self, s: BookSide, price: Option<i64>, qty: Option<i64>) -> Option<i64> {
        let price = price?;
        let Some(qty) = qty else { return Some(price) };
        let st = &self.sides[s];
        let mut own = 0;
        if st.order_id.is_some() && st.confirmed_price == Some(price) {
            own = self.remaining[s].unwrap_or(0);
        }
        if qty - own > 0 {
            Some(price)
        } else {
            None
        }
    }

    /// Snaps the target to a nearby book price. Returns `(landing bid, snapped, a candidate was rejected)`.
    fn snap(&self, tb: i64) -> (i64, bool, bool) {
        let mut best: Option<i64> = None;
        let mut rejected = false;
        let c0 = self.others_best(BookSide::Bid, self.view_bid, self.view_bid_qty);
        let mut cands = [c0, None];
        if let Some(va) = self.others_best(BookSide::Ask, self.view_ask, self.view_ask_qty) {
            if c0.is_none_or(|c| va - 1 > c) {
                cands[1] = Some(va - 1);
            }
        }
        let anchor = if self.p.snap_direction { self.anchor } else { None };
        let lag = anchor.map_or(0, |a| tb - a);
        for cand in cands.into_iter().flatten() {
            if (cand - tb).abs() > self.p.snap_ticks {
                continue;
            }
            if let Some(a) = anchor {
                if lag != 0 && (if lag > 0 { cand - a } else { a - cand }) <= 0 {
                    rejected = true;
                    continue;
                }
            }
            if best.is_none_or(|b| (cand - tb).abs() < (b - tb).abs()) {
                best = Some(cand);
            }
        }
        match best {
            None => (tb, false, rejected),
            Some(b) => (b, true, rejected),
        }
    }

    // ---- sizing / guard -----------------------------------------------------

    fn room(&self, side: Side) -> i64 {
        headroom_lots(
            side,
            self.base_units,
            0,
            self.p.inventory_limit_lots,
            self.p.base_units_per_lot,
        )
    }

    /// Quote size in lots at `price`: `quote_notional`, at least the minimum sendable, clipped to the headroom.
    fn size(&self, side: Side, price: i64) -> i64 {
        let (num, den) = self.p.lots_num;
        let lots = num.div_euclid(den * price as i128) as i64;
        let min_lots = min_sendable_lots(self.p.min_notional_ticks, price);
        clip_size(lots.max(min_lots), self.room(side), min_lots)
    }

    /// Applies [`guard_price`] and records whether the quote was clipped.
    fn guard(&mut self, s: BookSide, price: i64, rf: Option<i64>) -> i64 {
        let out = guard_price(s.side(), price, rf);
        self.clipped[s] = out != price;
        if out != price {
            self.retarget = true;
            self.diag.guard_clips += 1;
        }
        out
    }

    /// A post-only rejection means the book moved: hide the stale touch on the rejected side.
    fn note_post_only_rejection(&mut self, s: BookSide, r: &ExecutionReport) {
        if r.status != OrderStatus::Rejected
            || r.reason != Some(RejectReason::PostOnlyWouldTake)
            || !self.sides[s].answers_new_order(r)
        {
            return;
        }
        self.diag.post_only_rejections += 1;
        self.retarget = true;
        self.clipped[s] = true;
        let Some(price) = self.sides[s].pending_price else {
            return;
        };
        if s == BookSide::Bid {
            self.view_ask = Some(self.view_ask.map_or(price, |v| v.min(price)));
            self.view_ask_qty = None;
            self.view_ask_guard_ns = Some(r.time_ns);
        } else {
            self.view_bid = Some(self.view_bid.map_or(price, |v| v.max(price)));
            self.view_bid_qty = None;
            self.view_bid_guard_ns = Some(r.time_ns);
        }
    }

    /// The side a report belongs to, from the client order id or the tracked order ids.
    fn resolve_side(&self, r: &ExecutionReport) -> Option<BookSide> {
        let cid = &*r.client_order_id;
        if cid.contains("bid") {
            return Some(BookSide::Bid);
        }
        if cid.contains("ask") {
            return Some(BookSide::Ask);
        }
        BookSide::BOTH
            .into_iter()
            .find(|&i| self.sides[i].order_id == Some(r.order_id))
            .or_else(|| BookSide::BOTH.into_iter().find(|&i| self.sides[i].knows(r.order_id)))
    }

    fn next_coid(&mut self, side: Side) -> Arc<str> {
        self.counter += 1;
        Arc::from(format!(
            "rmm-{}-{}-{}",
            if side == Side::Buy { "bid" } else { "ask" },
            self.agent_id,
            self.counter
        ))
    }

    // ---- message throttles --------------------------------------------------

    fn refill(&mut self, now: i64) {
        let (Some(rate), Some(burst)) = (self.p.msg_rate_milli_per_s, self.p.msg_burst) else {
            return;
        };
        let last = self.bucket_ns;
        self.bucket_ns = Some(last.map_or(now, |l| l.max(now)));
        let Some(last) = last else { return };
        if now <= last {
            return;
        }
        self.tokens = (burst as i128 * MSG_UNIT).min(self.tokens + (now - last) as i128 * rate as i128);
    }

    fn spend(&mut self, now: i64, n: i64) {
        if n <= 0 {
            return;
        }
        self.last_msg_ns = Some(now);
        let Some(burst) = self.p.msg_burst else { return };
        self.refill(now);
        self.tokens = (-(burst as i128) * MSG_UNIT).max(self.tokens - n as i128 * MSG_UNIT);
    }

    fn gate(&mut self, now: i64) -> i64 {
        if let Some(w) = self.gate_wait {
            return w;
        }
        let mut wait: i64 = 0;
        let interval = self.p.retarget_min_interval_ns;
        if interval > 0 {
            if let Some(l) = self.last_msg_ns {
                let iw = l + interval - now;
                if iw > 0 {
                    wait = iw;
                    self.diag.retarget_deferred += 1;
                }
            }
        }
        if let Some(rate) = self.p.msg_rate_milli_per_s {
            self.refill(now);
            let need = BUDGET_RESERVE_MSGS * MSG_UNIT - self.tokens;
            if need > 0 {
                let rate = rate as i128;
                let w = -((-need).div_euclid(rate));
                wait = wait.max(w as i64);
                self.diag.budget_skips += 1;
            }
        }
        self.gate_wait = Some(wait);
        wait
    }

    fn defer(&mut self, wait: i64, actions: &mut Vec<Action>) {
        self.defer_pending = true;
        if !self.timer_armed {
            self.timer_armed = true;
            actions.push(Action::SetTimer {
                timer_id: self.eval_timer.clone(),
                delay_ns: wait.max(1),
            });
        }
    }

    /// The order in which the idle live sides are moved (the side that must move first to avoid
    /// crossing goes first).
    fn batch_order(&self, tb: i64, idle_live: &[BookSide], only_clipped: bool) -> Vec<BookSide> {
        let mut order: Vec<BookSide> = idle_live
            .iter()
            .copied()
            .filter(|&s| !only_clipped || self.clipped[s])
            .collect();
        if order.len() == 2 {
            let ask_up = self.sides[BookSide::Ask].confirmed_price.is_some_and(|c| tb + 1 > c);
            if ask_up {
                order.reverse();
            }
        }
        order
    }

    /// Previews a relocation batch without side effects: `(a side would be clipped, a move would be sent)`.
    fn preview(&self, tb: i64, idle_live: &[BookSide], only_clipped: bool) -> (bool, bool) {
        let order = self.batch_order(tb, idle_live, only_clipped);
        let (mut clipped, mut moves) = (false, false);
        let (mut first_old, mut first_new): (Option<i64>, Option<i64>) = (None, None);
        for (index, &s) in order.iter().enumerate() {
            let side = s.side();
            let raw = if s == BookSide::Bid { tb } else { tb + 1 };
            let view_ref = if s == BookSide::Bid {
                self.view_ask
            } else {
                self.view_bid
            };
            let mut rf = view_ref;
            if index == 1 && first_new.is_some() && view_ref == first_old {
                rf = first_new;
            }
            let price = guard_price(side, raw, rf);
            clipped = clipped || price != raw;
            let old = self.sides[s].confirmed_price;
            if index == 0 {
                first_old = old;
                first_new = Some(price);
            }
            moves = moves || old != Some(price);
        }
        (clipped, moves)
    }

    /// Builds the amends of a relocation batch. Returns `(moves, some side was clipped)`.
    fn relocation_batch(&mut self, tb: i64, idle_live: &[BookSide], only_clipped: bool) -> (Vec<Action>, bool) {
        self.retarget = false;
        let order = self.batch_order(tb, idle_live, only_clipped);
        let mut moves = Vec::new();
        let mut clipped_any = false;
        let (mut first_old, mut first_new): (Option<i64>, Option<i64>) = (None, None);
        for (index, &s) in order.iter().enumerate() {
            let side = s.side();
            let raw = if s == BookSide::Bid { tb } else { tb + 1 };
            let view_ref = if s == BookSide::Bid {
                self.view_ask
            } else {
                self.view_bid
            };
            let mut rf = view_ref;
            if index == 1 && first_new.is_some() && view_ref == first_old {
                rf = first_new;
            }
            let price = self.guard(s, raw, rf);
            clipped_any = clipped_any || price != raw;
            let old = self.sides[s].confirmed_price;
            if index == 0 {
                first_old = old;
                first_new = Some(price);
            }
            if old == Some(price) {
                continue;
            }
            let size = self.size(side, price);
            let order_id = self.sides[s].order_id.expect("relocation of a side without an order");
            if size < 1 {
                moves.push(Action::Cancel {
                    symbol: self.symbol.clone(),
                    order_id,
                });
                self.sides[s].send(Request::Cancel, None);
                self.diag.cancels += 1;
                self.due[s] = Some(0);
                continue;
            }
            let min_lots = min_sendable_lots(self.p.min_notional_ticks, price);
            let new_qty = match self.remaining[s] {
                None => Some(size),
                Some(r) if r < min_lots => Some(size),
                _ => None,
            };
            moves.push(Action::Amend {
                symbol: self.symbol.clone(),
                order_id,
                new_quantity: new_qty,
                new_price: Some(price),
            });
            self.sides[s].send(Request::Amend, Some(price));
            self.diag.amends += 1;
        }
        (moves, clipped_any)
    }

    // ---- the evaluation -----------------------------------------------------

    /// Records how far the fair value is from the market mid (observation only).
    fn record_deviation(&mut self) {
        if let (Some(fq), Some(mid2)) = (self.fair_q(), self.mid2) {
            let dev = (fq - mid2 as i128 * (SC / 2)).unsigned_abs() as f64 / SC as f64;
            let d = &mut self.diag;
            d.evaluations += 1;
            d.dev_abs_sum_ticks += dev;
            d.dev_sq_sum_ticks += dev * dev;
            if dev > d.dev_abs_max_ticks {
                d.dev_abs_max_ticks = dev;
            }
        }
    }

    /// Evaluation entry point, called on L1 changes, timers and retries. Returns the actions to
    /// send. Steps: (1) cancel live sides without inventory headroom, (2) relocate, continue or
    /// retarget the live quotes, (2b) close a gap at once, (3) quote the empty sides at the
    /// current target.
    fn evaluate(&mut self, now: i64, on_l1: bool, retry: bool) -> Vec<Action> {
        self.gate_wait = None;
        self.advance_e(now);
        self.advance_m(now);
        self.record_deviation();
        let tb = self.target_bid();
        let (Some(tb), Some(_)) = (tb, self.mid2) else {
            return Vec::new();
        };
        let mut actions: Vec<Action> = Vec::new();
        if on_l1 {
            self.wait_l1 = PerSide([false, false]);
        }

        self.cancel_without_headroom(now, &mut actions);

        let idle_live: Vec<BookSide> = BookSide::BOTH
            .into_iter()
            .filter(|&s| self.sides[s].order_id.is_some() && !self.sides[s].inflight())
            .collect();
        let any_inflight = self.sides[BookSide::Bid].inflight() || self.sides[BookSide::Ask].inflight();
        let mut sent_move = false;
        if !idle_live.is_empty() && !any_inflight {
            sent_move = self.relocate_or_retarget(now, on_l1, retry, tb, &idle_live, &mut actions);
        }

        if (on_l1 || retry) && !sent_move && !any_inflight {
            self.close_gap(now, tb, &idle_live, &mut actions);
        }

        self.quote_empty_sides(now, tb, &mut actions);

        let n = actions
            .iter()
            .filter(|a| matches!(a, Action::Submit(_) | Action::Amend { .. } | Action::Cancel { .. }))
            .count() as i64;
        self.diag.msgs += n;
        self.spend(now, n);
        actions
    }

    /// Step 1: live sides that lost their inventory headroom stop quoting.
    fn cancel_without_headroom(&mut self, now: i64, actions: &mut Vec<Action>) {
        for s in BookSide::BOTH {
            if let Some(order_id) = self.sides[s].order_id {
                if !self.sides[s].inflight() && self.room(s.side()) < 1 {
                    actions.push(Action::Cancel {
                        symbol: self.symbol.clone(),
                        order_id,
                    });
                    self.sides[s].send(Request::Cancel, None);
                    self.diag.cancels += 1;
                    self.due[s] = Some(now);
                }
            }
        }
    }

    /// Step 2: relocate the live quotes when the target has moved far enough from the last
    /// decision, continue a relocation in progress, or only retarget them. Returns whether a move
    /// was sent.
    fn relocate_or_retarget(
        &mut self,
        now: i64,
        on_l1: bool,
        retry: bool,
        tb: i64,
        idle_live: &[BookSide],
        actions: &mut Vec<Action>,
    ) -> bool {
        let Some(anchor) = self.anchor else {
            return false;
        };
        let lag_ref = if self.p.deadband_ref_target {
            self.dead_ref.unwrap_or(anchor)
        } else {
            anchor
        };
        let lag = tb - lag_ref;
        let fill_active =
            self.fill_dir != 0 && now < self.fill_until_ns && lag != 0 && (lag > 0) == (self.fill_dir > 0);
        let d_trig = lag.abs() >= if fill_active { self.win_ticks } else { self.d_ticks };
        if d_trig || self.reloc_active {
            self.relocate(now, tb, lag, fill_active, idle_live, actions)
        } else if self.retarget && (on_l1 || retry) {
            self.retarget_quotes(now, anchor, tb, idle_live, actions)
        } else {
            false
        }
    }

    /// The target a relocation moves the quotes to: snapped to the market when snapping is on.
    /// Returns `(target, snapped, a snap candidate was rejected)`.
    fn relocation_target(&mut self, tb: i64, new_decision: bool) -> (i64, bool, bool) {
        let p = self.p.clone();
        if p.snap_ticks == 0 {
            return (tb, false, false);
        }
        if new_decision {
            let (u, s, r) = self.snap(tb);
            (u, s, r)
        } else if p.live_continuation {
            (self.snap(tb).0, false, false)
        } else {
            (self.tb_dec.unwrap_or(tb), false, false)
        }
    }

    /// A relocation decision (new, or the continuation of one in progress): choose the target,
    /// respect the minimum interval and the message gate, send the batch of moves and update the
    /// decision state. Returns whether a move was sent.
    fn relocate(
        &mut self,
        now: i64,
        tb: i64,
        lag: i64,
        fill_active: bool,
        idle_live: &[BookSide],
        actions: &mut Vec<Action>,
    ) -> bool {
        let p = self.p.clone();
        let new_decision = !self.reloc_active;
        let (tb_use, snapped, snap_rejected) = self.relocation_target(tb, new_decision);
        let fill_only = new_decision && fill_active && lag.abs() < self.d_ticks;
        let last = self.last_reloc_ns;
        if new_decision && last.is_some_and(|l| now - l < p.min_interval_ns) {
            if !self.timer_armed {
                self.timer_armed = true;
                self.diag.deferred += 1;
                actions.push(Action::SetTimer {
                    timer_id: self.eval_timer.clone(),
                    delay_ns: (last.unwrap() + p.min_interval_ns - now).max(1),
                });
            }
            return false;
        }
        let mut wait = 0;
        let book_win = self.win_src == WindowSource::Herd || self.win_src == WindowSource::Block;
        let mut prio = p.ft_priority && (!new_decision || (fill_only && book_win));
        let win_decision = new_decision && fill_only && book_win;
        if p.ft_priority_window {
            prio = win_decision || (!new_decision && self.prio_cont && now < self.prio_until);
        }
        if self.gating {
            let (clip_p, move_p) = self.preview(tb_use, idle_live, false);
            if move_p && !prio && (!new_decision || clip_p || (fill_only && p.fill_gated)) {
                wait = self.gate(now);
            }
        }
        if wait > 0 {
            self.defer(wait, actions);
            return false;
        }
        let (moves, clipped) = self.relocation_batch(tb_use, idle_live, false);
        if new_decision {
            self.record_new_decision(now, tb, tb_use, snapped, snap_rejected, fill_only, win_decision);
        } else if p.live_continuation && p.snap_ticks > 0 {
            self.tb_dec = Some(tb_use);
        }
        if clipped {
            self.reloc_active = true;
            if !moves.is_empty() {
                self.diag.retargets += 1;
            }
        } else {
            self.complete_relocation(tb, tb_use);
        }
        let sent_move = !moves.is_empty();
        if p.ft_priority_window && !new_decision && !moves.is_empty() {
            self.prio_cont = false;
        }
        if prio && !moves.is_empty() {
            self.diag.priority_batches += 1;
        }
        actions.extend(moves);
        sent_move
    }

    /// State updates of a NEW relocation decision, after its batch was built.
    #[allow(clippy::too_many_arguments)] // the decision's inputs; grouping them would only rename them
    fn record_new_decision(
        &mut self,
        now: i64,
        tb: i64,
        tb_use: i64,
        snapped: bool,
        snap_rejected: bool,
        fill_only: bool,
        win_decision: bool,
    ) {
        let p = self.p.clone();
        self.last_reloc_ns = Some(now);
        if p.snap_ticks > 0 {
            self.tb_dec = Some(tb_use);
            if snapped {
                self.diag.snaps += 1;
                self.diag.snap_dist_abs_sum += (tb_use - tb).abs();
            }
            if snap_rejected {
                self.diag.snap_back_rejected += 1;
            }
        }
        if p.ft_priority_window {
            self.prio_cont = win_decision;
            self.prio_until = self.fill_until_ns;
        }
        self.fill_dir = 0;
        self.fill_pending = fill_only;
        if fill_only {
            self.pending_src = self.win_src;
        }
    }

    /// The relocation reached its target: the quotes have landed.
    fn complete_relocation(&mut self, tb: i64, tb_use: i64) {
        self.land(tb_use);
        self.dead_ref = Some(tb);
        self.reloc_active = false;
        self.tb_dec = None;
        self.diag.relocations += 1;
        if self.fill_pending {
            match self.pending_src {
                WindowSource::Herd => self.diag.herd_relocations += 1,
                WindowSource::Block => self.diag.block_relocations += 1,
                // windows of the fill source never open in this model
                WindowSource::Fill => unreachable!("fill window without the fill re-centre rule"),
            }
            self.fill_pending = false;
        }
    }

    /// Retarget the live quotes without a new relocation decision. Returns whether a move was sent.
    fn retarget_quotes(
        &mut self,
        now: i64,
        anchor: i64,
        tb: i64,
        idle_live: &[BookSide],
        actions: &mut Vec<Action>,
    ) -> bool {
        let tb_rt = if self.p.snap_ticks > 0 { anchor } else { tb };
        let mut wait = 0;
        if self.gating && self.preview(tb_rt, idle_live, true).1 {
            wait = self.gate(now);
        }
        if wait > 0 {
            self.defer(wait, actions);
            return false;
        }
        let (moves, _) = self.relocation_batch(tb_rt, idle_live, true);
        if !moves.is_empty() {
            self.diag.retargets += 1;
        }
        let sent_move = !moves.is_empty();
        actions.extend(moves);
        sent_move
    }

    /// Step 2b: if the spread is wider than one tick, amend the live quote that can close it at
    /// the smallest distance from the target.
    fn close_gap(&mut self, now: i64, tb: i64, idle_live: &[BookSide], actions: &mut Vec<Action>) {
        let p = self.p.clone();
        let (Some(vb), Some(va)) = (self.view_bid, self.view_ask) else {
            return;
        };
        if va - vb <= 1 {
            return;
        }
        let mut best: Option<(i64, BookSide, i64)> = None;
        for &s in idle_live {
            let Some(price) = self.sides[s].confirmed_price else {
                continue;
            };
            let (cand, dist) = if s == BookSide::Bid {
                let c = va - 1;
                if c <= price {
                    continue;
                }
                (c, (c - tb).abs())
            } else {
                let c = vb + 1;
                if c >= price {
                    continue;
                }
                (c, (c - (tb + 1)).abs())
            };
            if dist <= self.d_ticks && best.is_none_or(|b| dist < b.0) {
                best = Some((dist, s, cand));
            }
        }
        let mut wait = 0;
        if best.is_some() && self.gating {
            wait = self.gate(now);
            if wait > 0 {
                self.defer(wait, actions);
            }
        }
        if let Some((_, s, cand)) = best {
            if wait == 0 {
                let size = self.size(s.side(), cand);
                if let (true, Some(order_id)) = (size >= 1, self.sides[s].order_id) {
                    let min_lots = min_sendable_lots(p.min_notional_ticks, cand);
                    let new_qty = match self.remaining[s] {
                        None => Some(size),
                        Some(r) if r < min_lots => Some(size),
                        _ => None,
                    };
                    actions.push(Action::Amend {
                        symbol: self.symbol.clone(),
                        order_id,
                        new_quantity: new_qty,
                        new_price: Some(cand),
                    });
                    self.sides[s].send(Request::Amend, Some(cand));
                    self.clipped[s] = false;
                    self.diag.amends += 1;
                    self.diag.gap_closes += 1;
                }
            }
        }
    }

    /// Step 3: empty sides get their first quote or a refill at the CURRENT target.
    fn quote_empty_sides(&mut self, now: i64, tb: i64, actions: &mut Vec<Action>) {
        let p = self.p.clone();
        let first = self.anchor.is_none();
        for s in BookSide::BOTH {
            if self.sides[s].order_id.is_some() || self.sides[s].inflight() {
                continue;
            }
            let Some(due) = self.due[s] else { continue };
            if now < due || self.wait_l1[s] {
                continue;
            }
            let base = match (p.refill_at_anchor && !first, self.anchor) {
                (true, Some(a)) => a,
                _ => tb,
            };
            let side = s.side();
            let price = if s == BookSide::Bid { base } else { base + 1 };
            let rf = if s == BookSide::Bid {
                self.view_ask
            } else {
                self.view_bid
            };
            let price = self.guard(s, price, rf);
            let size = self.size(side, price);
            if size < 1 {
                continue;
            }
            let coid = self.next_coid(side);
            actions.push(Action::Submit(Box::new(SubmitOrder {
                client_order_id: coid,
                symbol: self.symbol.clone(),
                side,
                otype: OrderType::Limit,
                quantity: size,
                price: Some(price),
                stop_price: None,
                time_in_force: Some(TimeInForce::Gtc),
                post_only: true,
                stp_mode: None,
            })));
            self.sides[s].send(Request::Submit, Some(price));
            self.due[s] = None;
            self.diag.submits += 1;
            if first {
                self.land(tb);
                self.dead_ref = Some(tb);
            } else {
                self.diag.refills += 1;
            }
        }
    }

    /// Rejoin rule: a quote far behind the touch is moved back to the touch.
    fn rejoin(&mut self, now: i64) -> Vec<Action> {
        if self.reloc_active
            || self.anchor.is_none()
            || self.sides[BookSide::Bid].inflight()
            || self.sides[BookSide::Ask].inflight()
        {
            return Vec::new();
        }
        let mut actions = Vec::new();
        let mut joined: Option<i64> = None;
        for s in BookSide::BOTH {
            let (price_view, qty_view) = if s == BookSide::Bid {
                (self.view_bid, self.view_bid_qty)
            } else {
                (self.view_ask, self.view_ask_qty)
            };
            let st = &self.sides[s];
            let Some(order_id) = st.order_id else { continue };
            if st.inflight() || self.clipped[s] {
                continue;
            }
            let (Some(resting), Some(pv), Some(_)) = (st.confirmed_price, price_view, qty_view) else {
                continue;
            };
            let better = if s == BookSide::Bid { pv - resting } else { resting - pv };
            if better < 1 || better > self.p.rejoin_ticks {
                continue;
            }
            if self.visible(s, price_view, qty_view) < self.p.rejoin_min_lots {
                continue;
            }
            self.gate_wait = None;
            if self.gating && self.gate(now) > 0 {
                continue;
            }
            let side = s.side();
            let size = self.size(side, pv);
            if size < 1 {
                continue;
            }
            let min_lots = min_sendable_lots(self.p.min_notional_ticks, pv);
            let new_qty = match self.remaining[s] {
                None => Some(size),
                Some(r) if r < min_lots => Some(size),
                _ => None,
            };
            actions.push(Action::Amend {
                symbol: self.symbol.clone(),
                order_id,
                new_quantity: new_qty,
                new_price: Some(pv),
            });
            self.sides[s].send(Request::Amend, Some(pv));
            self.clipped[s] = false;
            self.diag.amends += 1;
            self.diag.rejoins += 1;
            joined = Some(if s == BookSide::Bid { pv } else { pv - 1 });
        }
        if let Some(j) = joined {
            self.land(j);
            if self.p.deadband_ref_target {
                if let Some(tb_now) = self.target_bid() {
                    self.dead_ref = Some(tb_now);
                }
            }
        }
        let n = actions.len() as i64;
        self.diag.msgs += n;
        self.spend(now, n);
        actions
    }
}

impl AgentLogic for RelocatingMm {
    fn on_start(&mut self, _t_ns: i64, ctx: &mut Ctx) {
        for a in self.start_actions() {
            ctx.push(a);
        }
    }
    fn on_timer(&mut self, timer_id: &str, t_ns: i64, ctx: &mut Ctx) {
        for a in self.handle_timer(timer_id, t_ns) {
            ctx.push(a);
        }
    }
    fn on_market_data(&mut self, event: &MarketEvent, ctx: &mut Ctx) {
        for a in self.handle_market_data(event) {
            ctx.push(a);
        }
    }
    fn on_execution_report(&mut self, report: &ExecutionReport, ctx: &mut Ctx) {
        for a in self.handle_report(report) {
            ctx.push(a);
        }
    }
}

#[cfg(test)]
mod tests;
