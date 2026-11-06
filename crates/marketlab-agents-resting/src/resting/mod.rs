//! The resting-liquidity population agent.
//!
//! [`RestingPopulation`] maintains resting limit orders around the best prices so that the book
//! has depth that behaves like measured data. Every `STEP_NS` it samples, per side, the net
//! change of the queue at the best price from the measured inputs (conditioned on the sign of the
//! recent reference-price move, the age of the best price and the queue-size bucket) and applies
//! it as new orders (additions) or cancels / reductions (removals). When the best level is
//! exhausted or retreats it renews the side (a new level drawn from the renewal inputs, rest of
//! the queue posted at the new price) and, if that leaves a gap on the opposite side, moves
//! orders to close it. Small "dust" orders are kept one and two ticks behind the best price.
//! Optional behaviours: response to reference-price events, trade conditioning, an observed or
//! move-conditioned renewal source, queue granularity of removals, gap conditioning and a bound
//! that keeps quotes near the reference price.
//!
//! Iteration order matters for reproducibility: `live`, `by_level` and each level are
//! insertion-ordered `OMap`s. The counters and records that never feed a decision live in
//! [`RestingDiag`], shared through an `Rc<RefCell<_>>` handle so that the host can read them after
//! the run (the kernel only keeps a `Box<dyn DynAgent>`).
//!
//! The implementation is split by responsibility: `tracking` (own-order bookkeeping), `orders`
//! (order actions), `step` (the periodic step), `event_response`, `renewal` and `gap_close`.

mod diag;
mod event_response;
mod gap_close;
mod orders;
mod params;
mod renewal;
mod step;
mod tracking;

pub use diag::{EvRow, RestingDiag, RestingDiagHandle, RestingHandle};
pub use params::RestingParams;

use crate::common::*;
use crate::inputs::*;
use crate::omap::OMap;
use anyhow::{bail, Result};
use marketlab_config::{QueueGranularity, RenewalSource};
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use std::cell::{RefCell, RefMut};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::Arc;

/// Timer id of the periodic step (part of the event format).
pub const STEP_TIMER: &str = "i5_step";
const V_PRUNE_NS: i64 = 2 * SEC_NS;
const DUST_TICKS: [i64; 2] = [1, 2];
const RECENT_CANCELED: usize = 16;
/// Reasons an event candidate is skipped, indexed like the `ev_skipped` counters.
pub const EV_SKIP_REASONS: [&str; 5] = [
    "empty",
    "no_prior_view",
    "renewed_touch",
    "blocked",
    "other_side_renewal",
];
/// Causes of the end of an event episode, indexed like the `ev_ends` counters.
pub const EV_EPISODE_ENDS: [&str; 4] = ["horizon", "retreat", "improvement", "renewal"];
const SKIP_EMPTY: usize = 0;
const SKIP_NO_PRIOR: usize = 1;
const SKIP_RENEWED: usize = 2;
const SKIP_BLOCKED: usize = 3;
const SKIP_OTHER: usize = 4;
const END_HORIZON: usize = 0;
const END_RETREAT: usize = 1;
const END_IMPROVEMENT: usize = 2;
const END_RENEWAL: usize = 3;
/// Movement bucket "none" of the renewal-by-move table (index 3 after the three `MOVES`).
const RBM_NONE: usize = 3;
/// Move classes of the renewal-by-move table (the three [`MOVES`] and `none`).
pub const RBM_MOVES: [&str; 4] = ["lt1", "1_3", "ge3", "none"];

/// Routines of the adds (`_ROUTINES`): the index is the position in this list.
pub const ROUTINES: [&str; 5] = ["renewal", "rule7", "step", "dust", "cancels"];
const R_RENEWAL: usize = 0;
const R_RULE7: usize = 1;
const R_STEP: usize = 2;
const R_DUST: usize = 3;
const R_CANCELS: usize = 4;

/// A new order to send (see `orders::submit`).
#[derive(Clone, Copy, Debug)]
pub(crate) struct NewOrder {
    side: usize,
    price: i64,
    qty: i64,
    /// Episode the order belongs to, if any.
    ep: Option<usize>,
    /// Routine that produced it (index into [`ROUTINES`]).
    routine: usize,
    /// Whether it is an anchoring dust order.
    dust: bool,
}

/// The best level of a side: its price and queue (lots).
#[derive(Clone, Copy, Debug)]
pub(crate) struct Level {
    side: usize,
    price: i64,
    queue: i64,
}

/// A confirmed (resting) own order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Own {
    /// Exchange order id.
    pub order_id: i64,
    /// Side index ([`BID`] or [`ASK`]).
    pub side: usize,
    /// Price in ticks.
    pub price: i64,
    /// Remaining quantity in lots.
    pub qty: i64,
    /// Whether it is an anchoring dust order.
    pub dust: bool,
}

#[derive(Clone, Debug)]
struct Pend {
    side: usize,
    price: i64,
    qty: i64,
    dust: bool,
    routine: usize,
}

/// A gap-closing move: the old order is cancelled only once its replacement is accepted.
#[derive(Clone, Debug)]
struct Move {
    ep: usize,
    surplus: Vec<i64>,
    open: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum TKey {
    S(Arc<str>),
    C(i64),
    A(i64),
}

/// The resting-population agent.
#[derive(Clone)]
pub struct RestingPopulation {
    /// Account handle of the agent.
    pub agent_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Loaded parameters.
    pub params: Arc<RestingParams>,
    /// The agent's draw source.
    pub draws: Draws,
    step_timer: Arc<str>,
    /// Phase of the periodic step in ns (the first draw).
    pub phi_ns: i64,
    have_l1: bool,
    best: [Option<(i64, i64)>; 2],
    last_change: [Option<i64>; 2],
    book: [HashMap<i64, i64>; 2],
    series: VecDeque<(i64, i64)>,
    by_level: OMap<(usize, i64), OMap<i64, ()>>,
    live: OMap<i64, Own>,
    pending: HashMap<Arc<str>, Pend>,
    cancelling: HashSet<i64>,
    move_of: HashMap<Arc<str>, (u64, i64)>,
    moves: HashMap<u64, Move>,
    next_move: u64,
    deferred_old: HashSet<i64>,
    recent_canceled: VecDeque<(i64, Own)>,
    touch_flag: HashSet<i64>,
    counter: u64,
    carry: [i64; 2],
    ep_open: [bool; 2],
    ep_out: [i64; 2],
    ep_last: [i64; 2],
    ep_gap: [bool; 2],
    key_side: HashMap<TKey, usize>,
    last_l1_ns: Option<i64>,
    // event response
    ev_on: bool,
    ev_cur: Option<(i64, i64)>,
    ev_prev_p1: Option<i64>,
    ev_last_cand_ns: Option<i64>,
    ev_prev_best: Option<[Option<(i64, i64)>; 2]>,
    ev_ep: [Option<(i64, i64)>; 2],
    /// `(side, move, row index)`.
    ev_pending: Option<(usize, usize, usize)>,
    removed_lots: i64,
    added_lots: i64,
    // trade conditioning
    dep_on: bool,
    p0: [Option<i64>; 2],
    traded: [bool; 2],
    observed_renewal: bool,
    // renewal by move
    rbm_on: bool,
    rbm_cand: [Option<(i64, usize)>; 2],
    rbm_ep_move: [Option<usize>; 2],
    rbm_closing: [Option<usize>; 2],
    // gap conditioning
    gap_v_pub: Option<i64>,
    gap_edges2: Vec<i64>,
    // v_anchor
    va_on: bool,
    va_bound: Option<(i64, i64)>,
    va_supp_n: i64,
    /// Shared run records.
    pub diag: RestingDiagHandle,
}

impl RestingPopulation {
    /// Creates the agent after validating the combination of options against the loaded inputs.
    ///
    /// # Errors
    /// Returns an error if an option needs an input block that was not provided, or if options are incompatible.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn new(agent_id: i64, symbol: Arc<str>, draws: Draws, params: Arc<RestingParams>) -> Result<Self> {
        let p = &params;
        let ev_on = p.event_response;
        if ev_on {
            if !p.v_conditioning {
                bail!("resting population: event_response requires v_conditioning");
            }
            if p.inputs.net_change_ex_event.is_none() || p.inputs.event_response.is_none() {
                bail!("resting population: event_response needs the net_change_ex_event and event_response blocks in the inputs");
            }
        }
        let dep_on = p.trade_conditioning;
        if dep_on {
            if ev_on && p.inputs.net_change_ex_event_tr.is_none() {
                bail!("resting population: trade_conditioning with event_response needs the net_change_ex_event_tr block in the inputs");
            }
            if !ev_on && p.inputs.net_change_tr.is_none() {
                bail!("resting population: trade_conditioning needs the net_change_tr block in the inputs");
            }
        }
        let observed_renewal = matches!(
            p.renewal_source,
            RenewalSource::Observed | RenewalSource::ObservedByMove
        );
        if observed_renewal && p.inputs.renewal_observed.is_none() {
            bail!("resting population: renewal_source: observed needs the renewal_observed block in the inputs");
        }
        let rbm_on = p.renewal_source == RenewalSource::ObservedByMove;
        if rbm_on {
            if p.renewal_by_move.is_none() {
                bail!("resting population: renewal_source: observed_by_move needs renewal_by_move");
            }
            if !ev_on {
                bail!("resting population: renewal_source: observed_by_move requires event_response");
            }
        } else if p.renewal_by_move.is_some() {
            bail!("resting population: renewal_by_move needs renewal_source: observed_by_move");
        }
        let mut gap_edges2 = Vec::new();
        if let Some(g) = &p.gap_conditioning {
            if !(p.v_conditioning && ev_on) || dep_on {
                bail!("resting population: gap_conditioning requires v_conditioning and event_response and no trade_conditioning");
            }
            gap_edges2 = g.edge_ticks.iter().map(|e| 2 * e).collect();
        }
        let va_on = p.v_anchor_bound_ppm.is_some();
        if va_on {
            if p.v_anchor_bound_ppm.unwrap() <= 0 {
                bail!(
                    "resting population: v_anchor.bound_ppm must be an integer > 0, got {:?}",
                    p.v_anchor_bound_ppm
                );
            }
            if !p.v_conditioning {
                bail!("resting population: v_anchor requires v_conditioning");
            }
        }
        Ok(RestingPopulation {
            agent_id,
            symbol,
            params: params.clone(),
            draws,
            step_timer: Arc::from(STEP_TIMER),
            phi_ns: 0,
            have_l1: false,
            best: [None, None],
            last_change: [None, None],
            book: [HashMap::new(), HashMap::new()],
            series: VecDeque::new(),
            by_level: OMap::new(),
            live: OMap::new(),
            pending: HashMap::new(),
            cancelling: HashSet::new(),
            move_of: HashMap::new(),
            moves: HashMap::new(),
            next_move: 0,
            deferred_old: HashSet::new(),
            recent_canceled: VecDeque::new(),
            touch_flag: HashSet::new(),
            counter: 0,
            carry: [0, 0],
            ep_open: [false, false],
            ep_out: [0, 0],
            ep_last: [0, 0],
            ep_gap: [false, false],
            key_side: HashMap::new(),
            last_l1_ns: None,
            ev_on,
            ev_cur: None,
            ev_prev_p1: None,
            ev_last_cand_ns: None,
            ev_prev_best: None,
            ev_ep: [None, None],
            ev_pending: None,
            removed_lots: 0,
            added_lots: 0,
            dep_on,
            p0: [None, None],
            traded: [false, false],
            observed_renewal,
            rbm_on,
            rbm_cand: [None, None],
            rbm_ep_move: [None, None],
            rbm_closing: [None, None],
            gap_v_pub: None,
            gap_edges2,
            va_on,
            va_bound: None,
            va_supp_n: 0,
            diag: Rc::new(RefCell::new(RestingDiag::default())),
        })
    }

    /// The handle the runner keeps for the outputs.
    pub fn handle(&self) -> RestingHandle {
        RestingHandle {
            diag: self.diag.clone(),
            params: self.params.clone(),
        }
    }

    #[inline]
    fn d(&self) -> RefMut<'_, RestingDiag> {
        self.diag.borrow_mut()
    }

    /// Number of confirmed own orders.
    pub fn n_live(&self) -> usize {
        self.live.len()
    }
    /// Confirmed own orders in insertion order.
    pub fn live_orders(&self) -> Vec<Own> {
        self.live.values().copied().collect()
    }
    /// Lots carried over per side because they were below the minimum order size.
    pub fn carry(&self) -> [i64; 2] {
        self.carry
    }
    /// Whether a renewal episode is open, per side.
    pub fn episodes_open(&self) -> [bool; 2] {
        self.ep_open
    }
    /// Number of orders sent and not yet acknowledged.
    pub fn n_pending(&self) -> usize {
        self.pending.len()
    }

    // ------------------------------------------------------------------------ Strategy API

    /// Actions at start: the subscriptions and the first step timer. Draws the step phase.
    pub fn start_actions(&mut self) -> Vec<Action> {
        self.phi_ns = self.draws.integers(0, PHASE_RANGE_NS);
        self.d().phase_ns = self.phi_ns;
        let mut out = vec![
            Action::Subscribe(Subscribe::new(self.symbol.clone(), MarketDataKind::L1, None)),
            Action::Subscribe(Subscribe::new(self.symbol.clone(), MarketDataKind::L2, Some(1))),
        ];
        if self.params.v_conditioning {
            if let Some(feed) = &self.params.v_feed_symbol {
                out.push(Action::Subscribe(Subscribe::new(
                    feed.clone(),
                    MarketDataKind::ReferenceTrades,
                    None,
                )));
            }
        }
        if self.dep_on {
            out.push(Action::Subscribe(Subscribe::new(
                self.symbol.clone(),
                MarketDataKind::Trades,
                None,
            )));
        }
        out.push(Action::SetTimer {
            timer_id: self.step_timer.clone(),
            delay_ns: self.phi_ns,
        });
        out
    }

    /// Reacts to a market-data event and returns the resulting actions.
    pub fn handle_market_data(&mut self, event: &MarketEvent) -> Vec<Action> {
        match event {
            MarketEvent::L1(q) => return self.on_l1(q),
            MarketEvent::L2(d) => {
                let book = &mut self.book[if d.side == Side::Buy { BID } else { ASK }];
                if d.quantity > 0 {
                    book.insert(d.price, d.quantity);
                } else {
                    book.remove(&d.price);
                }
            }
            MarketEvent::Reference(r) => {
                if self.params.v_conditioning && self.params.v_feed_symbol.as_deref() == Some(&*r.symbol) {
                    self.series.push_back((r.time_ns, r.price));
                    self.d().reference_trades += 1;
                    if self.ev_on {
                        self.ev_cur = Some((r.price, r.time_ns));
                    }
                    if self.va_on {
                        let v_pub = r.price - self.params.v_anchor_base_ticks;
                        let band = ((v_pub as i128 * self.params.v_anchor_bound_ppm.unwrap_or(0) as i128)
                            .div_euclid(1_000_000)) as i64;
                        self.va_bound = Some((v_pub + band, v_pub - band));
                    }
                    if let Some(g) = &self.params.gap_conditioning {
                        self.gap_v_pub = Some(r.price - g.base_ticks);
                    }
                }
            }
            MarketEvent::Trade(t) => {
                if self.dep_on && t.symbol == self.symbol {
                    let side = if t.aggressor_side == Side::Buy { ASK } else { BID };
                    if self.p0[side] == Some(t.price) {
                        self.traded[side] = true;
                    }
                }
            }
        }
        Vec::new()
    }

    /// Runs the periodic step when `timer_id` is the step timer.
    pub fn handle_timer(&mut self, timer_id: &str, t: i64) -> Vec<Action> {
        if timer_id != STEP_TIMER {
            return Vec::new();
        }
        let mut out = Vec::new();
        if self.ev_on {
            self.ev_begin(t);
        }
        if self.va_on {
            self.va_begin(&mut out);
        }
        if self.have_l1 {
            let sign = self.sign(t);
            let trs = self.roll_trade_flags();
            for side in [BID, ASK] {
                if self.step_side(side, sign, trs[side], t, &mut out) {
                    break;
                }
            }
        }
        if self.ev_pending.is_some() {
            self.ev_skip(SKIP_OTHER);
        }
        self.prune_series(t);
        let next = self.phi_ns + ((t - self.phi_ns).div_euclid(STEP_NS) + 1) * STEP_NS;
        out.push(Action::SetTimer {
            timer_id: self.step_timer.clone(),
            delay_ns: next - t,
        });
        out
    }

    /// Applies an execution report and returns the resulting actions.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn handle_report(&mut self, r: &ExecutionReport) -> Vec<Action> {
        let status = r.status;
        let oid = r.order_id;
        let cid = &r.client_order_id;
        let replaced = r.replaces_order_id;
        if status == OrderStatus::Rejected {
            let pending = self.pending.remove(cid);
            {
                let mut d = self.d();
                d.rejections_by_routine[pending.as_ref().map_or(R_CANCELS, |p| p.routine)] += 1;
                if let Some(reason) = r.reason {
                    *d.rejections.entry(reason.as_str()).or_insert(0) += 1;
                    if reason == RejectReason::InsufficientBalance {
                        d.invalid_run = true;
                    }
                }
            }
            if pending.is_some() {
                self.resolve(&TKey::S(cid.clone()), r.time_ns);
                self.move_failed(cid);
            } else {
                self.cancelling.remove(&oid);
                self.touch_flag.remove(&oid);
                if let Some(rep) = replaced {
                    self.recent_pop(rep);
                }
                self.resolve(&TKey::C(oid), r.time_ns);
                self.resolve(&TKey::A(oid), r.time_ns);
            }
            return Vec::new();
        }
        if let Some(p) = self.pending.remove(cid) {
            let accepted = matches!(status, OrderStatus::Accepted | OrderStatus::PartiallyFilled);
            let mut follow = Vec::new();
            if accepted {
                self.add_live(Own {
                    order_id: oid,
                    side: p.side,
                    price: p.price,
                    qty: r.remaining_qty,
                    dust: p.dust,
                });
                self.move_accepted(cid, &mut follow);
            } else {
                self.move_failed(cid);
            }
            self.resolve(&TKey::S(cid.clone()), r.time_ns);
            return follow;
        }
        if matches!(status, OrderStatus::Filled | OrderStatus::Expired) {
            if let Some(own) = self.live.get(&oid).copied() {
                self.drop_live(&own);
            }
            self.touch_flag.remove(&oid);
            self.resolve(&TKey::C(oid), r.time_ns);
            self.resolve(&TKey::A(oid), r.time_ns);
            return Vec::new();
        }
        if let (Some(rep), OrderStatus::Accepted) = (replaced, status) {
            let origin = self.recent_pop(rep).or_else(|| self.live.get(&rep).copied());
            if let Some(o) = origin {
                if !self.live.contains_key(&oid) {
                    self.add_live(Own {
                        order_id: oid,
                        side: o.side,
                        price: o.price,
                        qty: r.remaining_qty,
                        dust: o.dust,
                    });
                    self.d().adopted_replacements += 1;
                }
            }
            return Vec::new();
        }
        let Some(own) = self.live.get(&oid).copied() else {
            return Vec::new();
        };
        match status {
            OrderStatus::PartiallyFilled => {
                self.live.get_mut(&oid).unwrap().qty = r.remaining_qty;
            }
            OrderStatus::Amended => {
                let removed = own.qty - r.remaining_qty;
                self.live.get_mut(&oid).unwrap().qty = r.remaining_qty;
                self.cancelling.remove(&oid);
                if self.touch_flag.remove(&oid) && removed > 0 {
                    self.log_touch_cancel(r.time_ns, &own, removed);
                }
                self.resolve(&TKey::A(oid), r.time_ns);
            }
            OrderStatus::Canceled => {
                self.drop_live(&own);
                self.recent_canceled.retain(|(k, _)| *k != oid);
                self.recent_canceled.push_back((oid, own));
                if self.recent_canceled.len() > RECENT_CANCELED {
                    self.recent_canceled.pop_front();
                }
                if self.touch_flag.remove(&oid) && own.qty > 0 {
                    self.log_touch_cancel(r.time_ns, &own, own.qty);
                }
                self.resolve(&TKey::C(oid), r.time_ns);
            }
            _ => {}
        }
        Vec::new()
    }

    // ------------------------------------------------------------------------------- L1 events

    fn on_l1(&mut self, q: &L1Quote) -> Vec<Action> {
        let t = q.time_ns;
        if self.last_l1_ns.is_some_and(|l| t < l) {
            self.d().l1_out_of_order += 1;
            return Vec::new();
        }
        self.last_l1_ns = Some(t);
        let prev = if self.have_l1 { Some(self.best) } else { None };
        let new = [q.bid_price.map(|p| (p, q.bid_qty)), q.ask_price.map(|p| (p, q.ask_qty))];
        if let Some(prev) = prev {
            for side in [BID, ASK] {
                let changed = match (prev[side], new[side]) {
                    (None, None) => false,
                    (Some(b), Some(a)) => b.0 != a.0,
                    _ => true,
                };
                if changed {
                    self.last_change[side] = Some(t);
                }
            }
        }
        self.best = new;
        self.have_l1 = true;
        if self.ev_on {
            self.ev_check_episodes(&new);
        }
        let mut out = Vec::new();
        let mut closing = [false, false];
        for side in [BID, ASK] {
            if self.ep_open[side] && self.ep_out[side] == 0 && t >= self.ep_last[side] {
                self.ep_open[side] = false;
                closing[side] = true;
            }
        }
        for side in [BID, ASK] {
            if closing[side] || self.step_blocked(side) {
                continue;
            }
            let Some(prev) = prev else { continue };
            let Some(before) = prev[side] else { continue };
            let after = new[side];
            let retreat = match after {
                None => true,
                Some(a) => (side == BID && a.0 < before.0) || (side == ASK && a.0 > before.0),
            };
            if retreat {
                let sign = self.sign(t);
                self.renew(side, before.0, sign, t, &mut out, &[]);
            }
        }
        if self.rbm_on {
            self.rbm_closing = [None, None];
        }
        out
    }
}

impl AgentLogic for RestingPopulation {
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
