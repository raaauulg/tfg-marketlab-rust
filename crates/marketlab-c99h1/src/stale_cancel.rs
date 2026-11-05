//! The `stale_cancel` behaviour: a wrapper around the strategy of an existing group (for example the
//! zero-intelligence agents). It forwards every callback to the wrapped strategy, passes its actions
//! through (only translating the ids of re-pegged orders) and appends cancels or re-peg amends of
//! the wrapped agent's own resting limit orders that have become stale:
//!
//! * **distance band** (`cancel_band_ticks`): an order whose distance from its side's touch is within
//!   `[min, max]` ticks is cancelled;
//! * **left behind** (`left_behind_ticks`): an order whose distance has grown by that many ticks since
//!   it was first seen is cancelled;
//! * **re-peg** (`repeg`): instead of cancelling, amend the order to the current touch when that does
//!   not cross the book;
//! * **message cap** (`max_msgs_per_10s`): at most that many order messages per rolling 10 s;
//! * **alone at the touch** (`alone_*`): when liquidity that others displayed at the touch has been
//!   withdrawn (not traded) in a short window, the wrapped agent's orders within `alone_ticks` of the
//!   touch on that side are cancelled and not re-pegged for a while.
//!
//! The wrapper draws nothing. Fast-tracking options that need a reference feed (`fair_stale_ticks`,
//! `herd_phi`) are refused by [`StaleParams::from_ext`].

use crate::diag::DiagHandle;
use crate::num::{check_keys, get_f64, round_ns};
use anyhow::{anyhow, bail, Result};
use marketlab_agents::fast_tracking::{herd_fraction, Frac, SlidingMax};
use marketlab_core::fxhash::{FxBuild, FxHashMap};
use marketlab_core::kernel::{Action, AgentLogic, Ctx, DynAgent, MarketDataKind, MarketEvent, Subscribe};
use marketlab_core::types::*;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Arc;

type FxSet = HashSet<i64, FxBuild>;

const PARAM_KEYS: &[&str] = &[
    "behaviour",
    "cancel_band_ticks",
    "max_cancels_per_event",
    "left_behind_ticks",
    "repeg",
    "max_msgs_per_10s",
    "fair_stale_ticks",
    "herd_phi",
    "herd_ticks",
    "herd_window_ms",
    "perp_delay_ms_median",
    "perp_delay_sigma",
    "basis_half_life_ms",
    "alone_phi",
    "alone_min_lots",
    "alone_window_ms",
    "alone_ticks",
];
const CAP_WINDOW_NS: i64 = 10_000_000_000;

// diagnostics indices (fixed prefix; the optional keys are located through `Idx`)
const D_CANCELS: usize = 0;
const D_EVENTS: usize = 1;
const D_REPEGS: usize = 2;

/// Parameters of one `stale_cancel` group (its mapping in the sidecar).
#[derive(Clone, Debug)]
pub struct StaleParams {
    /// Lower bound of the cancel band, in ticks from the touch.
    pub min_ticks: Option<i64>,
    /// Upper bound of the cancel band, in ticks from the touch.
    pub max_ticks: Option<i64>,
    /// Maximum cancels (or re-pegs) issued on one event.
    pub max_cancels_per_event: i64,
    /// Ticks an order may fall behind its first-seen distance before it is cancelled.
    pub left_behind_ticks: Option<i64>,
    /// Re-peg stale orders to the touch instead of cancelling them.
    pub repeg: bool,
    /// Cap on order messages per rolling 10 s.
    pub max_msgs_per_10s: Option<i64>,
    /// Fraction of the touch peak that must have been withdrawn for the alone-at-touch rule (0 = off).
    pub alone_phi: Frac,
    /// Minimum withdrawn lots for the alone-at-touch rule.
    pub alone_min_lots: i64,
    /// Orders within this many ticks of the touch are cancelled while the side is alone.
    pub alone_ticks: i64,
    /// Window of the rule, in nanoseconds.
    pub alone_window_ns: i64,
}

fn strict_int(v: &Value, name: &str) -> Result<i64> {
    match v {
        Value::Number(n) if n.is_i64() => Ok(n.as_i64().unwrap()),
        _ => bail!("stale_cancel: {name} must be an int"),
    }
}

fn opt_int(spec: &Value, key: &str) -> Result<Option<i64>> {
    match spec.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => strict_int(v, key).map(Some),
    }
}

fn phi_of(v: Option<&Value>) -> Result<Frac> {
    match v {
        None => herd_fraction(0.0),
        Some(Value::Number(n)) => herd_fraction(n.as_f64().ok_or_else(|| anyhow!("bad phi"))?),
        Some(Value::String(s)) => {
            // a decimal string such as "0.9", read exactly
            let r = marketlab_config::Decimal::parse(s.trim())?.to_ratio()?;
            let f = Frac::new(r.num as i64, r.den as i64);
            if !(f.num >= 0 && f.num < f.den) {
                bail!("herd_phi must be in [0, 1)");
            }
            Ok(f)
        }
        Some(v) => bail!("stale_cancel: phi must be a number, got {v}"),
    }
}

impl StaleParams {
    /// Reads and validates the group's sidecar mapping (`set_params` must already be removed).
    ///
    /// # Errors
    /// Fails on unknown keys, wrongly typed or out-of-range values, or on the unsupported
    /// fast-tracking options.
    pub fn from_ext(spec: &Value) -> Result<Self> {
        check_keys(spec, PARAM_KEYS, "stale_cancel")?;
        let left = opt_int(spec, "left_behind_ticks")?;
        let band = match spec.get("cancel_band_ticks") {
            Some(Value::Null) => None,
            Some(v) => Some(v.clone()),
            None if left.is_some() => None,
            None => Some(serde_json::json!([3, 10])),
        };
        let (lo, hi) = match band {
            None => (None, None),
            Some(Value::Array(a)) if a.len() == 2 => (
                Some(strict_int(&a[0], "min_ticks")?),
                Some(strict_int(&a[1], "max_ticks")?),
            ),
            Some(_) => bail!("stale_cancel: cancel_band_ticks must be [min_ticks, max_ticks]"),
        };
        let max_cancels = match spec.get("max_cancels_per_event") {
            None => 5,
            Some(v) => strict_int(v, "max_cancels_per_event")?,
        };
        let repeg = match spec.get("repeg") {
            None => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => bail!("stale_cancel: repeg must be a bool"),
        };
        let cap = opt_int(spec, "max_msgs_per_10s")?;
        if lo.is_some() != hi.is_some() {
            bail!("stale_cancel: cancel_band_ticks needs both bounds");
        }
        if let (Some(l), Some(h)) = (lo, hi) {
            if l < 1 || h < l {
                bail!("stale_cancel: cancel_band_ticks must satisfy 1 <= min <= max");
            }
        }
        if matches!(left, Some(l) if l < 1) {
            bail!("stale_cancel: left_behind_ticks must be >= 1");
        }
        if lo.is_none() && left.is_none() {
            bail!("stale_cancel: need cancel_band_ticks and/or left_behind_ticks");
        }
        if matches!(cap, Some(c) if c < 1) {
            bail!("stale_cancel: max_msgs_per_10s must be >= 1");
        }
        if max_cancels < 1 {
            bail!("stale_cancel: max_cancels_per_event must be >= 1");
        }
        // fast-tracking keys: validated, but any active setting is refused below
        let fair_stale = match spec.get("fair_stale_ticks") {
            None => 0,
            Some(v) => strict_int(v, "fair_stale_ticks")?,
        };
        let herd_ticks = match spec.get("herd_ticks") {
            None => 150,
            Some(v) => strict_int(v, "herd_ticks")?,
        };
        if fair_stale < 0 || herd_ticks < 1 {
            bail!("stale_cancel: fair_stale_ticks >= 0 and herd_ticks >= 1");
        }
        if get_f64(spec, "herd_window_ms", 100.0)? <= 0.0
            || get_f64(spec, "perp_delay_ms_median", 0.0)? < 0.0
            || get_f64(spec, "perp_delay_sigma", 0.15)? < 0.0
            || get_f64(spec, "basis_half_life_ms", 600_000.0)? <= 0.0
        {
            bail!("stale_cancel: herd_window_ms > 0, perp_delay_ms_median >= 0, perp_delay_sigma >= 0, basis_half_life_ms > 0");
        }
        let herd = phi_of(spec.get("herd_phi"))?;
        if fair_stale > 0 || herd.num > 0 {
            bail!("stale_cancel: fast tracking (fair_stale_ticks / herd_phi) is not supported");
        }
        let alone_min_lots = match spec.get("alone_min_lots") {
            None => 47_000,
            Some(v) => strict_int(v, "alone_min_lots")?,
        };
        let alone_ticks = match spec.get("alone_ticks") {
            None => 2,
            Some(v) => strict_int(v, "alone_ticks")?,
        };
        let alone_window_ms = get_f64(spec, "alone_window_ms", 100.0)?;
        if alone_min_lots < 1 || alone_ticks < 0 || alone_window_ms <= 0.0 {
            bail!("stale_cancel: alone_min_lots >= 1, alone_ticks >= 0, alone_window_ms > 0");
        }
        let alone_phi = phi_of(spec.get("alone_phi"))?;
        Ok(StaleParams {
            min_ticks: lo,
            max_ticks: hi,
            max_cancels_per_event: max_cancels,
            left_behind_ticks: left,
            repeg,
            max_msgs_per_10s: cap,
            alone_phi,
            alone_min_lots,
            alone_ticks,
            alone_window_ns: round_ns(alone_window_ms, 1e6).max(1),
        })
    }

    /// Whether the alone-at-touch rule is on.
    pub fn alone(&self) -> bool {
        self.alone_phi.num > 0
    }
}

/// Newtype that lets a boxed agent (what the built-in agent builders return) be the wrapped strategy.
pub struct DynInner(
    /// The boxed agent.
    pub Box<dyn DynAgent>,
);

impl Clone for DynInner {
    fn clone(&self) -> Self {
        DynInner(self.0.clone_box())
    }
}

impl AgentLogic for DynInner {
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        self.0.on_start(t, ctx)
    }
    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        self.0.on_timer(id, t, ctx)
    }
    fn on_market_data(&mut self, e: &MarketEvent, ctx: &mut Ctx) {
        self.0.on_market_data(e, ctx)
    }
    fn on_execution_report(&mut self, r: &ExecutionReport, ctx: &mut Ctx) {
        self.0.on_execution_report(r, ctx)
    }
}

#[inline]
fn si(side: Side) -> usize {
    (side == Side::Sell) as usize
}

fn is_open(s: OrderStatus) -> bool {
    matches!(s, OrderStatus::Accepted | OrderStatus::PartiallyFilled)
}

fn is_terminal(s: OrderStatus) -> bool {
    matches!(s, OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired)
}

enum Route {
    Drop,
    Same,
    New(Box<ExecutionReport>),
}

/// The wrapper agent. `I` is the wrapped strategy.
#[derive(Clone)]
pub struct StaleCancel<I> {
    inner: I,
    p: Arc<StaleParams>,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    pending: FxHashMap<Arc<str>, (Side, i64)>,
    orders: BTreeMap<i64, (Side, i64)>,
    base: FxHashMap<i64, Option<i64>>,
    inflight: FxSet,
    replacing: FxHashMap<i64, i64>,
    successors: FxHashMap<i64, (Side, i64)>,
    dead: FxSet,
    repeg: FxHashMap<i64, (Side, i64)>,
    orig_of: FxHashMap<i64, i64>,
    cur_of: FxHashMap<i64, i64>,
    swallow: FxSet,
    deferred: FxSet,
    nomanage: FxSet,
    diag: DiagHandle,
    // optional diagnostic indices
    d_cap_skips: usize,
    d_alone_cancels: usize,
    d_alone_signals: usize,
    d_alone_blocked: usize,
    cap: Option<i64>,
    now: i64,
    stamps: VecDeque<i64>,
    rem: FxHashMap<i64, i64>,
    alone: bool,
    clock: i64,
    a_ring: [SlidingMax; 2],
    a_trades: [VecDeque<(i64, i64, i64)>; 2],
    a_vol: [FxHashMap<i64, i64>; 2],
    a_until: [i64; 2],
    a_inner_trades: bool,
    scratch: Vec<Action>,
}

impl<I: AgentLogic> StaleCancel<I> {
    /// Wraps `inner` with the stale-order rules of `p`.
    pub fn new(inner: I, p: Arc<StaleParams>) -> Self {
        let mut keys: Vec<&'static str> = vec!["cancels_issued", "events_with_cancels", "repegs_issued"];
        let mut d_cap_skips = usize::MAX;
        if p.max_msgs_per_10s.is_some() {
            d_cap_skips = keys.len();
            keys.push("cap_skips");
        }
        let alone = p.alone();
        let (mut d_alone_cancels, mut d_alone_signals, mut d_alone_blocked) = (usize::MAX, usize::MAX, usize::MAX);
        if alone {
            d_alone_cancels = keys.len();
            keys.extend(["ft_alone_cancels", "ft_alone_signals", "ft_alone_repeg_blocked"]);
            d_alone_signals = d_alone_cancels + 1;
            d_alone_blocked = d_alone_cancels + 2;
        }
        let w = p.alone_window_ns;
        StaleCancel {
            inner,
            cap: p.max_msgs_per_10s,
            p,
            best_bid: None,
            best_ask: None,
            pending: FxHashMap::default(),
            orders: BTreeMap::new(),
            base: FxHashMap::default(),
            inflight: FxSet::default(),
            replacing: FxHashMap::default(),
            successors: FxHashMap::default(),
            dead: FxSet::default(),
            repeg: FxHashMap::default(),
            orig_of: FxHashMap::default(),
            cur_of: FxHashMap::default(),
            swallow: FxSet::default(),
            deferred: FxSet::default(),
            nomanage: FxSet::default(),
            diag: DiagHandle::new(&keys),
            d_cap_skips,
            d_alone_cancels,
            d_alone_signals,
            d_alone_blocked,
            now: 0,
            stamps: VecDeque::new(),
            rem: FxHashMap::default(),
            alone,
            clock: 0,
            a_ring: [SlidingMax::new(w), SlidingMax::new(w)],
            a_trades: [VecDeque::new(), VecDeque::new()],
            a_vol: [FxHashMap::default(), FxHashMap::default()],
            a_until: [0, 0],
            a_inner_trades: false,
            scratch: Vec::new(),
        }
    }

    /// The counters of this agent; aggregate a group with [`crate::sum_group`].
    pub fn diag(&self) -> DiagHandle {
        self.diag.clone()
    }

    /// Own resting orders currently tracked: `order_id -> (side, price)`.
    pub fn tracked_orders(&self) -> &BTreeMap<i64, (Side, i64)> {
        &self.orders
    }

    /// Per side (bid, ask): until when the side counts as alone at the touch, in nanoseconds.
    pub fn alone_until(&self) -> [i64; 2] {
        self.a_until
    }

    /// Run `f` on the inner strategy with a private action buffer and return what it pushed.
    fn run_inner(&mut self, ctx: &mut Ctx, f: impl FnOnce(&mut I, &mut Ctx)) -> Vec<Action> {
        let mut buf = std::mem::take(&mut self.scratch);
        buf.clear();
        {
            let mut ictx = Ctx::new(ctx.agent_id, ctx.now_ns, ctx.symbol, ctx.exchange, &mut buf).with_host_view(
                ctx.latency(),
                ctx.reference_latency(),
                ctx.subscriptions(),
            );
            f(&mut self.inner, &mut ictx);
        }
        buf
    }

    fn tick(&mut self, t: i64) {
        if self.cap.is_some() && t > self.now {
            self.now = t;
        }
        if self.alone && t > self.clock {
            self.clock = t;
        }
    }

    fn record(&mut self, actions: &[Action]) {
        if self.cap.is_none() {
            return;
        }
        for a in actions {
            if matches!(a, Action::Submit(_) | Action::Amend { .. } | Action::Cancel { .. }) {
                self.stamps.push_back(self.now);
            }
        }
    }

    fn budget(&mut self) -> Option<i64> {
        let cap = self.cap?;
        let horizon = self.now - CAP_WINDOW_NS;
        while matches!(self.stamps.front(), Some(&s) if s <= horizon) {
            self.stamps.pop_front();
        }
        Some(cap - self.stamps.len() as i64)
    }

    fn distance(&self, side: Side, price: i64) -> Option<i64> {
        match side {
            Side::Buy => self.best_bid.map(|b| b - price),
            Side::Sell => self.best_ask.map(|a| price - a),
        }
    }

    fn translate(&mut self, actions: Vec<Action>) -> Vec<Action> {
        if self.cur_of.is_empty() && self.repeg.is_empty() {
            return actions;
        }
        let mut out = Vec::with_capacity(actions.len());
        for mut a in actions {
            let (oid, is_cancel) = match &a {
                Action::Cancel { order_id, .. } => (*order_id, true),
                Action::Amend { order_id, .. } => (*order_id, false),
                _ => {
                    out.push(a);
                    continue;
                }
            };
            let cur = self.cur_of.get(&oid).copied().unwrap_or(oid);
            if self.repeg.contains_key(&cur) {
                if is_cancel {
                    self.deferred.insert(oid);
                }
                continue;
            }
            if cur != oid {
                match &mut a {
                    Action::Cancel { order_id, .. } | Action::Amend { order_id, .. } => *order_id = cur,
                    _ => {}
                }
            }
            out.push(a);
        }
        out
    }

    /// Record the order intents in `actions` and, if `stale`, append the stale cancels.
    fn observe(&mut self, actions: Vec<Action>, stale: bool, symbol: &Arc<str>) -> Vec<Action> {
        let mut actions = self.translate(actions);
        self.record(&actions);
        for a in &actions {
            match a {
                Action::Subscribe(s) => {
                    if self.alone && s.kind == MarketDataKind::Trades {
                        self.a_inner_trades = true;
                    }
                }
                Action::Submit(o) => {
                    if let (OrderType::Limit, Some(price)) = (o.otype, o.price) {
                        if !matches!(o.time_in_force, Some(TimeInForce::Ioc) | Some(TimeInForce::Fok)) {
                            self.pending.insert(o.client_order_id.clone(), (o.side, price));
                        }
                    }
                }
                Action::Cancel { order_id, .. } => {
                    if self.orders.contains_key(order_id) {
                        self.inflight.insert(*order_id);
                    }
                }
                Action::Amend {
                    order_id, new_price, ..
                } => {
                    if self.orders.contains_key(order_id) {
                        self.inflight.insert(*order_id);
                        if let Some(p) = new_price {
                            self.replacing.insert(*order_id, *p);
                        }
                    }
                }
                Action::SetTimer { .. } => {}
            }
        }
        if !stale || self.orders.is_empty() {
            return actions;
        }
        let cancels = self.stale_cancels(symbol);
        if cancels.is_empty() {
            return actions;
        }
        self.record(&cancels);
        self.diag.inc(D_EVENTS);
        actions.extend(cancels);
        actions
    }

    fn alone_active(&self, side: Side) -> bool {
        self.clock < self.a_until[si(side)]
    }

    fn would_cross(&self, side: Side, target: Option<i64>) -> bool {
        let Some(t) = target else { return true };
        match side {
            Side::Buy => self.best_ask.is_some_and(|a| t >= a),
            Side::Sell => self.best_bid.is_some_and(|b| t <= b),
        }
    }

    fn stale_cancels(&mut self, symbol: &Arc<str>) -> Vec<Action> {
        let (lo, hi) = (self.p.min_ticks, self.p.max_ticks);
        let left = self.p.left_behind_ticks;
        let max_out = self.p.max_cancels_per_event as usize;
        let repeg_on = self.p.repeg;
        let mut out: Vec<Action> = Vec::new();
        let (mut repegs, mut cancels) = (0i64, 0i64);
        let budget = self.budget();
        let ids: Vec<i64> = self.orders.keys().copied().collect();
        for order_id in ids {
            if self.nomanage.contains(&order_id) {
                continue;
            }
            let (side, price) = self.orders[&order_id];
            let Some(distance) = self.distance(side, price) else {
                continue;
            };
            if self.base.get(&order_id).copied().flatten().is_none() {
                self.base.insert(order_id, Some(distance));
            }
            if self.inflight.contains(&order_id) {
                continue;
            }
            // alone at the touch: cancel without re-pegging
            if self.alone && distance <= self.p.alone_ticks && self.alone_active(side) {
                if matches!(budget, Some(b) if out.len() as i64 >= b) {
                    self.diag.inc(self.d_cap_skips);
                    continue;
                }
                self.inflight.insert(order_id);
                out.push(Action::Cancel {
                    symbol: symbol.clone(),
                    order_id,
                });
                cancels += 1;
                self.diag.inc(self.d_alone_cancels);
                if out.len() >= max_out {
                    break;
                }
                continue;
            }
            let band_hit = matches!((lo, hi), (Some(l), Some(h)) if l <= distance && distance <= h);
            let left_hit = matches!(left, Some(l) if distance - self.base[&order_id].unwrap() >= l);
            if band_hit || left_hit {
                if budget.is_some() && repeg_on && distance < 1 {
                    continue;
                }
                if matches!(budget, Some(b) if out.len() as i64 >= b) {
                    self.diag.inc(self.d_cap_skips);
                    continue;
                }
                self.inflight.insert(order_id);
                let target = if side == Side::Buy {
                    self.best_bid
                } else {
                    self.best_ask
                };
                if repeg_on && distance < 1 {
                    self.inflight.remove(&order_id);
                    continue;
                }
                let blocked = self.alone && repeg_on && target.is_some() && self.alone_active(side);
                if blocked {
                    self.diag.inc(self.d_alone_blocked);
                }
                if repeg_on && !blocked && !self.would_cross(side, target) {
                    let t = target.expect("would_cross is true for None");
                    out.push(Action::Amend {
                        symbol: symbol.clone(),
                        order_id,
                        new_quantity: None,
                        new_price: Some(t),
                    });
                    self.repeg.insert(order_id, (side, t));
                    repegs += 1;
                } else {
                    out.push(Action::Cancel {
                        symbol: symbol.clone(),
                        order_id,
                    });
                    cancels += 1;
                }
                if out.len() >= max_out {
                    break;
                }
            }
        }
        self.diag.add(D_REPEGS, repegs);
        self.diag.add(D_CANCELS, cancels);
        out
    }

    // ---- reports ------------------------------------------------------------------------------

    fn finalise(&mut self, oid: i64) {
        self.orders.remove(&oid);
        self.rem.remove(&oid);
        self.base.remove(&oid);
        self.nomanage.remove(&oid);
        self.inflight.remove(&oid);
        self.replacing.remove(&oid);
        self.dead.insert(oid);
    }

    fn route(&mut self, r: &ExecutionReport, extra: &mut Vec<Action>, symbol: &Arc<str>) -> Route {
        let (oid, status) = (r.order_id, r.status);
        if status == OrderStatus::Canceled && self.swallow.remove(&oid) {
            return Route::Drop;
        }
        if let Some(old) = r.replaces_order_id {
            if self.repeg.contains_key(&old) {
                return self.on_replacement(r, old, extra, symbol);
            }
        }
        if self.repeg.contains_key(&oid) {
            if status == OrderStatus::Canceled {
                self.orders.remove(&oid);
                self.base.remove(&oid);
                self.inflight.remove(&oid);
                self.dead.insert(oid);
                return Route::Drop;
            }
            if status == OrderStatus::Rejected {
                self.repeg.remove(&oid);
                self.inflight.remove(&oid);
                self.nomanage.insert(oid);
                let orig = self.orig_of.get(&oid).copied().unwrap_or(oid);
                if self.deferred.remove(&orig) {
                    self.inflight.insert(oid);
                    extra.push(Action::Cancel {
                        symbol: symbol.clone(),
                        order_id: oid,
                    });
                }
                return Route::Drop;
            }
        }
        let orig = self.orig_of.get(&oid).copied();
        self.track_report(r);
        match orig {
            None => Route::Same,
            Some(orig) => {
                if is_terminal(status) || status == OrderStatus::Rejected {
                    self.orig_of.remove(&oid);
                    self.cur_of.remove(&orig);
                    self.deferred.remove(&orig);
                }
                let mut f = r.clone();
                f.order_id = orig;
                Route::New(Box::new(f))
            }
        }
    }

    fn on_replacement(&mut self, r: &ExecutionReport, old: i64, extra: &mut Vec<Action>, symbol: &Arc<str>) -> Route {
        let (side, target) = self.repeg.remove(&old).expect("checked by the caller");
        let orig = self.orig_of.remove(&old).unwrap_or(old);
        let (new, status) = (r.order_id, r.status);
        self.rem.remove(&old);
        if self.orders.contains_key(&old) {
            self.orders.remove(&old);
            self.base.remove(&old);
            self.inflight.remove(&old);
            self.dead.insert(old);
            self.swallow.insert(old);
        }
        if status == OrderStatus::Rejected {
            self.cur_of.remove(&orig);
            self.deferred.remove(&orig);
            let mut f = r.clone();
            f.status = OrderStatus::Canceled;
            f.order_id = orig;
            f.remaining_qty = 0;
            f.reason = None;
            f.replaces_order_id = None;
            return Route::New(Box::new(f));
        }
        let mut fwd = r.clone();
        fwd.order_id = orig;
        fwd.replaces_order_id = None;
        if is_open(status) && r.remaining_qty > 0 {
            self.orders.insert(new, (side, target));
            if self.remtrack() {
                self.rem.insert(new, r.remaining_qty);
            }
            let d = self.distance(side, target);
            self.base.insert(new, d);
            if new != orig {
                self.orig_of.insert(new, orig);
                self.cur_of.insert(orig, new);
            }
            if self.deferred.remove(&orig) {
                self.inflight.insert(new);
                extra.push(Action::Cancel {
                    symbol: symbol.clone(),
                    order_id: new,
                });
            }
        } else {
            self.dead.insert(new);
            self.cur_of.remove(&orig);
            self.deferred.remove(&orig);
        }
        Route::New(Box::new(fwd))
    }

    #[inline]
    fn remtrack(&self) -> bool {
        self.alone
    }

    fn track_report(&mut self, r: &ExecutionReport) {
        let (oid, status) = (r.order_id, r.status);
        let successor = r.replaces_order_id.and_then(|rep| self.successors.remove(&rep));
        if self.dead.contains(&oid) {
            return;
        }
        let known = self.orders.contains_key(&oid);
        if status == OrderStatus::Rejected {
            if known {
                self.finalise(oid);
            } else {
                self.pending.remove(&r.client_order_id);
            }
            return;
        }
        if is_terminal(status) {
            if !known {
                self.pending.remove(&r.client_order_id);
            }
            if let Some(&np) = self.replacing.get(&oid) {
                if let Some(&(side, _)) = self.orders.get(&oid) {
                    self.successors.insert(oid, (side, np));
                }
            }
            self.finalise(oid);
            return;
        }
        if status == OrderStatus::Amended {
            if self.remtrack() && known {
                self.rem.insert(oid, r.remaining_qty);
            }
            self.inflight.remove(&oid);
            self.replacing.remove(&oid);
            return;
        }
        if known && self.remtrack() && is_open(status) {
            self.rem.insert(oid, r.remaining_qty);
        }
        if !is_open(status) || known {
            return;
        }
        let entry = successor.or_else(|| self.pending.get(&r.client_order_id).copied());
        self.pending.remove(&r.client_order_id);
        if let Some(entry) = entry {
            if r.remaining_qty > 0 {
                self.orders.insert(oid, entry);
                if self.remtrack() {
                    self.rem.insert(oid, r.remaining_qty);
                }
                let d = self.distance(entry.0, entry.1);
                self.base.insert(oid, d);
            }
        }
    }

    // ---- alone at the touch, netted of trades -------------------------------------------------

    fn own_at(&self, side: Side, price: i64) -> i64 {
        self.orders
            .iter()
            .filter(|(_, &(sd, pr))| sd == side && pr == price)
            .map(|(i, _)| self.rem.get(i).copied().unwrap_or(0))
            .sum()
    }

    fn alone_trade(&mut self, t: &PublicTrade, symbol: &Arc<str>) {
        if t.symbol != *symbol {
            return;
        }
        let side = if t.aggressor_side == Side::Buy {
            Side::Sell
        } else {
            Side::Buy
        };
        let k = si(side);
        self.a_trades[k].push_back((t.time_ns, t.price, t.quantity));
        *self.a_vol[k].entry(t.price).or_insert(0) += t.quantity;
    }

    fn alone_expire(&mut self, side: Side, t: i64) {
        let k = si(side);
        let horizon = t - self.p.alone_window_ns;
        while matches!(self.a_trades[k].front(), Some(&(t0, _, _)) if t0 <= horizon) {
            let (_, price, qty) = self.a_trades[k].pop_front().unwrap();
            let left = self.a_vol[k][&price] - qty;
            if left > 0 {
                self.a_vol[k].insert(price, left);
            } else {
                self.a_vol[k].remove(&price);
            }
        }
    }

    fn alone_l1(&mut self, q: &L1Quote) {
        let t = q.time_ns;
        for (side, price, qty) in [
            (Side::Buy, q.bid_price, q.bid_qty),
            (Side::Sell, q.ask_price, q.ask_qty),
        ] {
            let k = si(side);
            self.alone_expire(side, t);
            let Some(price) = price else {
                self.a_ring[k].clear();
                continue;
            };
            let visible = (qty - self.own_at(side, price)).max(0);
            let peak = self.a_ring[k].push(t, price, visible);
            let left = peak - visible - self.a_vol[k].get(&price).copied().unwrap_or(0);
            let phi = self.p.alone_phi;
            if left >= self.p.alone_min_lots && (left as i128) * (phi.den as i128) >= (phi.num as i128) * (peak as i128)
            {
                if t >= self.a_until[k] {
                    self.diag.inc(self.d_alone_signals);
                }
                self.a_until[k] = t + self.p.alone_window_ns;
            }
        }
    }

    fn emit(&mut self, ctx: &mut Ctx, out: Vec<Action>) {
        let mut out = out;
        for a in out.drain(..) {
            ctx.push(a);
        }
        self.scratch = out;
    }
}

impl<I: AgentLogic + Clone + 'static> AgentLogic for StaleCancel<I> {
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        let sym = ctx.symbol;
        self.tick(t);
        let acts = self.run_inner(ctx, |i, c| i.on_start(t, c));
        let mut out = self.observe(acts, false, sym);
        if self.alone {
            out.push(Action::Subscribe(Subscribe::new(
                sym.clone(),
                MarketDataKind::Trades,
                None,
            )));
        }
        self.emit(ctx, out);
    }

    fn on_market_data(&mut self, event: &MarketEvent, ctx: &mut Ctx) {
        let sym = ctx.symbol;
        let t = match event {
            MarketEvent::L1(q) => q.time_ns,
            MarketEvent::Trade(x) => x.time_ns,
            MarketEvent::L2(x) => x.time_ns,
            MarketEvent::Reference(x) => x.time_ns,
        };
        self.tick(t);
        if self.alone {
            if let MarketEvent::Trade(tr) = event {
                self.alone_trade(tr, sym);
                if !self.a_inner_trades {
                    return;
                }
            }
        }
        let acts = self.run_inner(ctx, |i, c| i.on_market_data(event, c));
        let stale = if let MarketEvent::L1(q) = event {
            self.best_bid = q.bid_price;
            self.best_ask = q.ask_price;
            if self.alone {
                self.alone_l1(q);
            }
            true
        } else {
            false
        };
        let out = self.observe(acts, stale, sym);
        self.emit(ctx, out);
    }

    fn on_execution_report(&mut self, report: &ExecutionReport, ctx: &mut Ctx) {
        let sym = ctx.symbol;
        self.tick(report.time_ns);
        let mut extra: Vec<Action> = Vec::new();
        let mut inner_actions: Vec<Action> = Vec::new();
        match self.route(report, &mut extra, sym) {
            Route::Drop => {}
            Route::Same => {
                let mut a = self.run_inner(ctx, |i, c| i.on_execution_report(report, c));
                inner_actions.append(&mut a);
                self.scratch = a;
            }
            Route::New(f) => {
                let mut a = self.run_inner(ctx, |i, c| i.on_execution_report(&f, c));
                inner_actions.append(&mut a);
                self.scratch = a;
            }
        }
        let mut out = self.observe(inner_actions, false, sym);
        self.record(&extra);
        out.extend(extra);
        self.emit(ctx, out);
    }

    fn on_timer(&mut self, timer_id: &str, t: i64, ctx: &mut Ctx) {
        let sym = ctx.symbol;
        self.tick(t);
        let acts = self.run_inner(ctx, |i, c| i.on_timer(timer_id, t, c));
        let out = self.observe(acts, true, sym);
        self.emit(ctx, out);
    }
}
