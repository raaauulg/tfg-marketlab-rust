//! The market maker agent: [`MarketMaker`] and the pure pricing functions it uses. The diagnostics
//! that only observe (flow-fair counters, the quoting-layer checker) live in `obs.rs` /
//! `checker.rs` and never feed a decision.

use crate::checker::{CAct, Snap};
use crate::obs::{MmHandle, MmObs, ObsHandle};
use crate::params::MmParams;
use crate::ql::{OpKind, QlEngine, QlInput, QlOp, QlSide, BUY, SELL};
use crate::quote_side::{QuoteSide, Request};
use marketlab_agents::common::{base_fee_units, clip_size, headroom_lots, min_sendable_lots, sample, Rng};
use marketlab_config::{FlowSource, ImpactShape};
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

const NS_PER_SECOND: i64 = 1_000_000_000;
const PPM: i64 = 1_000_000;
const FLOW_EPS_TICKS: f64 = 1e-6;
/// Timer id of the periodic requote.
pub const REQUOTE_TIMER: &str = "requote";
/// Timer id of the event-requote fallback.
pub const FALLBACK_TIMER: &str = "mmv2_fallback";
/// Timer id of a deferred event requote.
pub const DEFERRED_TIMER: &str = "mmv2_deferred";
/// Timer id of the flow-fair relaxation.
pub const FLOW_TIMER: &str = "m3_flow";
/// Timer id of the quoting layer's retreat wait.
pub const QL_WAIT_TIMER: &str = "ql_wait";

/// `quote_spread_ticks`.
pub fn quote_spread_ticks(gamma_int: f64, kappa_int: f64, sigma_ticks: f64, tau_s: f64) -> f64 {
    gamma_int * (sigma_ticks * sigma_ticks) * tau_s + (2.0 / gamma_int) * (1.0 + gamma_int / kappa_int).ln()
}

/// `clamp_maker_only`.
pub fn clamp_maker_only(side: Side, price: i64, view_bid: Option<i64>, view_ask: Option<i64>) -> i64 {
    match side {
        Side::Buy => view_ask.map_or(price, |a| price.min(a - 1)),
        Side::Sell => view_bid.map_or(price, |b| price.max(b + 1)),
    }
}

/// `inventory_skew_ticks`.
pub fn inventory_skew_ticks(inventory_lots: f64, nominal_quote_lots: f64, skew_coef: f64, max_skew_ticks: i64) -> i64 {
    if nominal_quote_lots <= 0.0 {
        return 0;
    }
    let raw = (skew_coef * inventory_lots / nominal_quote_lots).trunc() as i64;
    raw.clamp(-max_skew_ticks, max_skew_ticks)
}

/// `size_taper_factor`.
pub fn size_taper_factor(abs_inventory_lots: f64, limit_lots: i64, taper_start: f64) -> f64 {
    if limit_lots <= 0 {
        return 0.0;
    }
    let u = abs_inventory_lots / limit_lots as f64;
    if u <= taper_start {
        return 1.0;
    }
    ((1.0 - u) / (1.0 - taper_start)).max(0.0)
}

fn tightest(confirmed: Option<i64>, pending: Option<i64>, low: bool) -> Option<i64> {
    match (confirmed, pending) {
        (None, None) => None,
        (Some(a), None) | (None, Some(a)) => Some(a),
        (Some(a), Some(b)) => Some(if low { a.min(b) } else { a.max(b) }),
    }
}

#[inline]
fn side_enum(i: usize) -> Side {
    if i == BUY {
        Side::Buy
    } else {
        Side::Sell
    }
}

/// The market maker. Side index 0 = bid (BUY), 1 = ask (SELL).
#[derive(Clone)]
pub struct MarketMaker {
    /// Resolved parameters.
    pub p: Arc<MmParams>,
    /// Account handle of the agent.
    pub agent_id: i64,
    /// Quoted symbol.
    pub symbol: Arc<str>,
    rng: Rng,
    gamma_int: f64,
    kappa_int: f64,
    /// Net executed position in lots.
    pub position: i64,
    /// Executed base-asset balance change in balance units, net of base-asset fees.
    pub base_units: i64,
    applied: HashMap<i64, i64>,
    /// Last mid price in ticks.
    pub mid: Option<i64>,
    last_l1_time_ns: Option<i64>,
    /// L1 views received out of order (quoting layer).
    pub ql_l1_out_of_order: u64,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    clamp_ref_ns: Option<i64>,
    last_quoted_mid: Option<i64>,
    last_requote_ns: i64,
    /// Request/report state of the bid (0) and ask (1) quote.
    pub sides: [QuoteSide; 2],
    counter: u64,
    // event-driven requoting and maker-only state
    remaining: [Option<i64>; 2],
    base_size: [Option<i64>; 2],
    rejected_empty: [bool; 2],
    /// Best bid of the adopted market view.
    pub view_bid: Option<i64>,
    /// Best ask of the adopted market view.
    pub view_ask: Option<i64>,
    view_bid_guard_ns: Option<i64>,
    view_ask_guard_ns: Option<i64>,
    /// Post-only rejections received.
    pub post_only_rejections: u64,
    last_send_ns: Option<i64>,
    deferred_armed: bool,
    // flow-based fair value
    /// Current fair value in ticks (with `flow_fair`).
    pub fair: Option<f64>,
    mid_sum: Option<i64>,
    fair_t: Option<i64>,
    ev_time: Option<i64>,
    ev_sign: i64,
    ev_lots: i64,
    flow_timer_armed: bool,
    // reference tape and level anchor
    p_ref: Option<i64>,
    v_pub: Option<i64>,
    reaction_acc: i64,
    skipped_ticks: i64,
    // quoting layer
    /// The quoting-layer engine, if enabled.
    pub ql: Option<QlEngine>,
    /// Order messages sent by the quoting layer.
    pub ql_messages: u64,
    /// Order actions sent per QL tag, indexed like `Tag` (J, S, R, R_RETURN, G, F, L).
    pub ql_actions_by_tag: [u64; 7],
    unattributed_reports: u64,
    ids: TimerIds,
    obs: ObsHandle,
}

#[derive(Clone)]
struct TimerIds {
    requote: Arc<str>,
    fallback: Arc<str>,
    deferred: Arc<str>,
    flow: Arc<str>,
    ql_wait: Arc<str>,
}

impl MarketMaker {
    /// Creates the agent (validates the params; `rng` is the `"strategy"` stream
    /// after the construction draw of `gamma`).
    ///
    /// # Errors
    /// Returns an error if the parameters are inconsistent (see `MmParams::validate`).
    pub fn new(agent_id: i64, symbol: Arc<str>, rng: Rng, params: MmParams) -> anyhow::Result<Self> {
        params.validate()?;
        let gamma_int = params.gamma * params.tick_size * params.step_size;
        let kappa_int = params.kappa * params.tick_size;
        let ql = params.quoting_layer.then(|| {
            QlEngine::new(
                params.ql_theta_j,
                params.ql_theta_w,
                params.ql_theta_r,
                params.min_requote_interval_ns,
                params.min_notional_ticks,
                params.ql_clause2_expiry_ns,
            )
        });
        Ok(MarketMaker {
            agent_id,
            symbol,
            rng,
            gamma_int,
            kappa_int,
            position: 0,
            base_units: 0,
            applied: HashMap::new(),
            mid: None,
            last_l1_time_ns: None,
            ql_l1_out_of_order: 0,
            best_bid: None,
            best_ask: None,
            clamp_ref_ns: None,
            last_quoted_mid: None,
            last_requote_ns: -params.requote_interval_ns,
            sides: [QuoteSide::default(), QuoteSide::default()],
            counter: 0,
            remaining: [None, None],
            base_size: [None, None],
            rejected_empty: [false, false],
            view_bid: None,
            view_ask: None,
            view_bid_guard_ns: None,
            view_ask_guard_ns: None,
            post_only_rejections: 0,
            last_send_ns: None,
            deferred_armed: false,
            fair: None,
            mid_sum: None,
            fair_t: None,
            ev_time: None,
            ev_sign: 0,
            ev_lots: 0,
            flow_timer_armed: false,
            p_ref: None,
            v_pub: None,
            reaction_acc: 0,
            skipped_ticks: 0,
            ql,
            ql_messages: 0,
            ql_actions_by_tag: [0; 7],
            unattributed_reports: 0,
            obs: Rc::new(RefCell::new(MmObs::new(&params))),
            ids: TimerIds {
                requote: Arc::from(REQUOTE_TIMER),
                fallback: Arc::from(FALLBACK_TIMER),
                deferred: Arc::from(DEFERRED_TIMER),
                flow: Arc::from(FLOW_TIMER),
                ql_wait: Arc::from(QL_WAIT_TIMER),
            },
            p: Arc::new(params),
        })
    }

    /// The resolved parameters.
    pub fn params(&self) -> &MmParams {
        &self.p
    }

    /// The handle the runner keeps to write the diagnostics (shared with clones of this agent).
    pub fn handle(&self) -> MmHandle {
        MmHandle {
            agent_id: self.agent_id,
            obs: self.obs.clone(),
            params: self.p.clone(),
        }
    }

    /// Advances the time-weighted flow-fair diagnostics (only with `flow_fair`).
    fn diag_advance(&self, now: i64) {
        if !self.p.flow_fair {
            return;
        }
        let mut o = self.obs.borrow_mut();
        let last = o.last_ns;
        if let Some(l) = last {
            if now > l {
                let elapsed = now - l;
                o.flow.observed_ns += elapsed;
                let (bid, ask) = (&self.sides[BUY], &self.sides[SELL]);
                if bid.order_id.is_some() && ask.order_id.is_some() {
                    o.flow.two_sided_ns += elapsed;
                }
                let bid_touch = bid.confirmed_price.is_some() && bid.confirmed_price == self.view_bid;
                let ask_touch = ask.confirmed_price.is_some() && ask.confirmed_price == self.view_ask;
                if bid_touch {
                    o.flow.bid_at_touch_ns += elapsed;
                }
                if ask_touch {
                    o.flow.ask_at_touch_ns += elapsed;
                }
                if self.p.quoting_layer && bid_touch && ask_touch {
                    o.ql_both_ns += elapsed;
                }
            }
        }
        if last.is_none_or(|l| now > l) {
            o.last_ns = Some(now);
        }
    }

    /// Count the order actions of an evaluation (`flow_fair` only).
    fn diag_count_actions(&self, actions: &[Action]) {
        if !self.p.flow_fair {
            return;
        }
        let mut o = self.obs.borrow_mut();
        for a in actions {
            match a {
                Action::Submit(_) => o.flow.submits += 1,
                Action::Amend { .. } => o.flow.amends += 1,
                Action::Cancel { .. } => o.flow.cancels += 1,
                _ => continue,
            }
            o.flow.actions_sent += 1;
        }
    }

    /// Count of anomalies (side machine anomalies + unattributable reports).
    pub fn warnings(&self) -> u64 {
        self.sides[0].warnings + self.sides[1].warnings + self.unattributed_reports
    }

    fn timer(&self, id: &Arc<str>, delay_ns: i64) -> Action {
        Action::SetTimer {
            timer_id: id.clone(),
            delay_ns,
        }
    }

    // ------------------------------------------------------------------ callbacks (pure)

    /// Actions at start: the subscriptions and the first timers.
    pub fn start_actions(&self) -> Vec<Action> {
        let p = &*self.p;
        let sub = |kind| Action::Subscribe(Subscribe::new(self.symbol.clone(), kind, None));
        let mut out = Vec::new();
        if p.event_requote {
            out.push(sub(MarketDataKind::L1));
            if p.flow_fair && p.flow_source == FlowSource::PublicTape {
                out.push(sub(MarketDataKind::Trades));
            }
            out.push(self.timer(&self.ids.fallback, p.fallback_interval_ns));
        } else {
            out.push(sub(MarketDataKind::L1));
        }
        if p.reference_tape {
            out.push(Action::Subscribe(Subscribe::new(
                p.reference_symbol.clone(),
                MarketDataKind::ReferenceTrades,
                None,
            )));
        }
        out
    }

    /// Reacts to a market-data event and returns the resulting actions.
    pub fn handle_market_data(&mut self, event: &MarketEvent) -> Vec<Action> {
        match event {
            MarketEvent::Reference(e) => {
                if self.p.reference_tape {
                    self.on_reference_trade(e)
                } else {
                    Vec::new()
                }
            }
            MarketEvent::L1(q) => {
                self.diag_advance(q.time_ns);
                if self.p.quoting_layer {
                    if let Some(c) = self.obs.borrow_mut().checker.as_mut() {
                        c.feed_l1(q);
                    }
                    self.ql_on_l1(q)
                } else {
                    self.on_l1_quote(q)
                }
            }
            MarketEvent::Trade(t) => {
                self.diag_advance(t.time_ns);
                if self.p.flow_fair && self.p.flow_source == FlowSource::PublicTape {
                    self.on_public_trade(t)
                } else {
                    Vec::new()
                }
            }
            MarketEvent::L2(_) => Vec::new(),
        }
    }

    /// Reacts to the timer `timer_id` firing at `t` and returns the resulting actions.
    pub fn handle_timer(&mut self, timer_id: &str, t: i64) -> Vec<Action> {
        let p = self.p.clone();
        self.diag_advance(t);
        if p.event_requote {
            return match timer_id {
                FALLBACK_TIMER => {
                    let mut a = self.evaluate(t);
                    a.push(self.timer(&self.ids.fallback, p.fallback_interval_ns));
                    a
                }
                DEFERRED_TIMER => {
                    self.deferred_armed = false;
                    self.evaluate(t)
                }
                FLOW_TIMER if p.flow_fair => {
                    self.flow_timer_armed = false;
                    self.evaluate(t)
                }
                QL_WAIT_TIMER if p.quoting_layer => self.evaluate(t),
                _ => Vec::new(),
            };
        }
        if timer_id != REQUOTE_TIMER || self.mid.is_none() {
            return Vec::new();
        }
        if t - self.last_requote_ns >= p.requote_interval_ns {
            return self.requote(t);
        }
        Vec::new()
    }

    /// Applies an execution report and returns the resulting actions.
    pub fn handle_report(&mut self, r: &ExecutionReport) -> Vec<Action> {
        let p = self.p.clone();
        self.diag_advance(r.time_ns);
        if p.quoting_layer {
            if let Some(c) = self.obs.borrow_mut().checker.as_mut() {
                c.feed_report(r);
            }
        }
        self.base_units -= base_fee_units(r, &p.base_asset);
        let Some(si) = self.resolve_side(r) else {
            self.unattributed_reports += 1;
            return Vec::new();
        };
        let status = r.status;
        let oid = r.order_id;
        let sign: i64 = if si == BUY { 1 } else { -1 };
        if matches!(status, OrderStatus::PartiallyFilled | OrderStatus::Filled) && r.last_filled_qty > 0 {
            let side = &self.sides[si];
            let late = !self.applied.contains_key(&oid)
                && side.order_id != Some(oid)
                && side.knows(oid)
                && status == OrderStatus::PartiallyFilled;
            if !late {
                *self.applied.entry(oid).or_insert(0) += r.last_filled_qty;
                self.position += sign * r.last_filled_qty;
                self.base_units += sign * r.last_filled_qty * p.base_units_per_lot;
                if p.flow_fair && p.flow_source == FlowSource::OwnFills {
                    self.observe_flow(-sign, r.last_filled_qty, r.time_ns);
                }
            }
        }
        if matches!(
            status,
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired
        ) {
            let missing = r.cumulative_filled_qty - self.applied.remove(&oid).unwrap_or(0);
            if missing > 0 {
                self.position += sign * missing;
                self.base_units += sign * missing * p.base_units_per_lot;
            }
        }
        if p.maker_only {
            self.note_post_only_rejection(si, r);
        }
        if p.event_requote {
            return self.apply_and_evaluate(si, r);
        }
        self.sides[si].apply(r);
        Vec::new()
    }

    // ------------------------------------------------------------------ internals

    fn resolve_side(&self, r: &ExecutionReport) -> Option<usize> {
        let c = &*r.client_order_id;
        if c.contains("bid") {
            return Some(BUY);
        }
        if c.contains("ask") {
            return Some(SELL);
        }
        for i in [BUY, SELL] {
            if self.sides[i].order_id == Some(r.order_id) {
                return Some(i);
            }
        }
        if self.p.quoting_layer {
            if let Some(link) = r.replaces_order_id {
                for i in [BUY, SELL] {
                    if self.sides[i].order_id == Some(link) {
                        return Some(i);
                    }
                }
            }
        }
        [BUY, SELL].into_iter().find(|&i| self.sides[i].knows(r.order_id))
    }

    fn note_post_only_rejection(&mut self, si: usize, r: &ExecutionReport) {
        if r.status != OrderStatus::Rejected
            || r.reason != Some(RejectReason::PostOnlyWouldTake)
            || !self.sides[si].answers_new_order(r)
        {
            return;
        }
        self.post_only_rejections += 1;
        let Some(price) = self.sides[si].pending_price else {
            return;
        };
        if si == BUY {
            self.view_ask = Some(self.view_ask.map_or(price, |v| v.min(price)));
            self.view_ask_guard_ns = Some(r.time_ns);
        } else {
            self.view_bid = Some(self.view_bid.map_or(price, |v| v.max(price)));
            self.view_bid_guard_ns = Some(r.time_ns);
        }
    }

    fn on_l1_quote(&mut self, e: &L1Quote) -> Vec<Action> {
        let (Some(bid), Some(ask)) = (e.bid_price, e.ask_price) else {
            return Vec::new();
        };
        if self.last_l1_time_ns.is_some_and(|l| e.time_ns <= l) {
            return Vec::new();
        }
        let t = e.time_ns;
        self.last_l1_time_ns = Some(t);
        let p = self.p.clone();
        if p.flow_fair {
            self.relax(t);
        }
        let mid = (bid + ask).div_euclid(2);
        self.mid = Some(mid);
        if p.flow_fair {
            self.flow_after_l1(bid + ask, t);
        }
        let mut view_changed = false;
        if p.maker_only || p.event_requote {
            view_changed = self.adopt_view(Some(bid), Some(ask), t);
        }
        if self.clamp_ref_ns.is_none_or(|c| t - c >= p.requote_interval_ns) {
            self.best_bid = Some(bid);
            self.best_ask = Some(ask);
            self.clamp_ref_ns = Some(t);
        }
        if p.event_requote {
            return if view_changed { self.evaluate(t) } else { Vec::new() };
        }
        let Some(last_mid) = self.last_quoted_mid else {
            return self.requote(t);
        };
        let threshold = mid as f64 * p.requote_on_mid_move_bps / 10_000.0;
        if ((mid - last_mid).abs() as f64) >= threshold {
            if t == self.last_requote_ns {
                return Vec::new();
            }
            return self.requote(t);
        }
        Vec::new()
    }

    fn next_client_order_id(&mut self, si: usize) -> Arc<str> {
        self.counter += 1;
        let tag = if si == BUY { "bid" } else { "ask" };
        Arc::from(format!("mm-{tag}-{}-{}", self.agent_id, self.counter))
    }

    fn sigma_tau(&self) -> (f64, f64) {
        let tau = self.p.horizon_ns as f64 / NS_PER_SECOND as f64;
        let sigma = self.mid.unwrap() as f64 * self.p.sigma_bps_per_sqrt_s / 10_000.0;
        (sigma, tau)
    }

    /// `_quote_prices`.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn quote_prices(&self) -> (i64, i64) {
        let p = &*self.p;
        let gamma = self.gamma_int;
        let (sigma, tau) = self.sigma_tau();
        let q = self.position as f64;
        let mid = self.mid.unwrap() as f64;
        let s2 = sigma * sigma;
        let mut r = mid - q * gamma * s2 * tau;
        if p.flow_fair {
            r = self.fair.expect("flow_fair quote without fair") - p.inventory_scale * q * gamma * s2 * tau;
        }
        if p.inventory_skew {
            r = mid
                - inventory_skew_ticks(
                    self.inventory_lots(),
                    p.nominal_quote_lots,
                    p.skew_coef,
                    p.max_skew_ticks,
                ) as f64;
        }
        let spread = quote_spread_ticks(gamma, self.kappa_int, sigma, tau);
        let r_bid = ((r - spread / 2.0).floor() as i64).max(1);
        let mut r_ask = ((r + spread / 2.0).ceil() as i64).max(1);
        if r_bid >= r_ask {
            r_ask = r_bid + 1;
        }
        (r_bid, r_ask)
    }

    fn clamp_to_market(&self, price: i64, reference: Option<i64>) -> i64 {
        let Some(rf) = reference else { return price };
        if rf <= 0 {
            return price;
        }
        let frac = self.p.max_quote_distance_relative;
        let lo = (rf as f64 * (1.0 - frac)).floor() as i64;
        let hi = (rf as f64 * (1.0 + frac)).ceil() as i64;
        price.max(lo).min(hi)
    }

    /// v1 `_requote`.
    fn requote(&mut self, t: i64) -> Vec<Action> {
        let (r_bid, r_ask) = self.quote_prices();
        let mut actions = Vec::new();
        let room = [self.room(Side::Buy), self.room(Side::Sell)];
        for (si, raw) in [(BUY, r_bid), (SELL, r_ask)] {
            if self.sides[si].inflight() {
                continue;
            }
            let mut size = 0;
            let mut price = 0;
            if room[si] >= 1 {
                // The pipeline is exactly `_target_price` (clamp, guard 2, maker_only, floor).
                price = self.target_price(si, raw);
                size = if self.p.inventory_skew {
                    let base = self.draw_base_size();
                    self.clip_to_room(si, base, room[si], price)
                } else {
                    self.quote_size(room[si], price)
                };
            }
            if size >= 1 {
                let a = self.quote(si, price, size);
                actions.push(a);
            } else if let Some(oid) = self.sides[si].order_id {
                actions.push(self.withdraw(si, oid));
            }
        }
        self.last_requote_ns = t;
        self.last_quoted_mid = self.mid;
        actions.push(self.timer(&self.ids.requote, self.p.requote_interval_ns));
        actions
    }

    fn room(&self, side: Side) -> i64 {
        headroom_lots(
            side,
            self.base_units,
            0,
            self.p.inventory_limit_lots,
            self.p.base_units_per_lot,
        )
    }

    fn quote_size(&mut self, room: i64, price: i64) -> i64 {
        let size = self.draw_base_size();
        clip_size(size, room, min_sendable_lots(self.p.min_notional_ticks, price))
    }

    fn quote(&mut self, si: usize, price: i64, size: i64) -> Action {
        if let Some(oid) = self.sides[si].order_id {
            self.sides[si].send(Request::Amend, Some(price));
            Action::Amend {
                symbol: self.symbol.clone(),
                order_id: oid,
                new_quantity: Some(size),
                new_price: Some(price),
            }
        } else {
            let cid = self.next_client_order_id(si);
            self.sides[si].send(Request::Submit, Some(price));
            self.submit(cid, si, size, price, self.p.maker_only)
        }
    }

    fn submit(&self, cid: Arc<str>, si: usize, size: i64, price: i64, post_only: bool) -> Action {
        Action::Submit(Box::new(SubmitOrder {
            client_order_id: cid,
            symbol: self.symbol.clone(),
            side: side_enum(si),
            otype: OrderType::Limit,
            quantity: size,
            price: Some(price),
            stop_price: None,
            time_in_force: Some(TimeInForce::Gtc),
            post_only,
            stp_mode: None,
        }))
    }

    fn withdraw(&mut self, si: usize, order_id: i64) -> Action {
        self.sides[si].send(Request::Cancel, None);
        Action::Cancel {
            symbol: self.symbol.clone(),
            order_id,
        }
    }

    fn adopt_view(&mut self, bid: Option<i64>, ask: Option<i64>, t: i64) -> bool {
        let (old_bid, old_ask) = (self.view_bid, self.view_ask);
        if self.view_bid_guard_ns.is_none_or(|g| t >= g) {
            self.view_bid = bid;
            self.view_bid_guard_ns = None;
        }
        if self.view_ask_guard_ns.is_none_or(|g| t >= g) {
            self.view_ask = ask;
            self.view_ask_guard_ns = None;
        }
        self.view_bid != old_bid || self.view_ask != old_ask
    }

    fn inventory_lots(&self) -> f64 {
        self.base_units as f64 / self.p.base_units_per_lot as f64
    }

    fn draw_base_size(&mut self) -> i64 {
        (sample(&self.p.quote_size_lots, &mut self.rng).floor() as i64).max(1)
    }

    fn clip_to_room(&self, si: usize, base: i64, room: i64, price: i64) -> i64 {
        let p = &*self.p;
        let min_lots = min_sendable_lots(p.min_notional_ticks, price);
        let mut base = base;
        if p.inventory_skew {
            let inv = self.inventory_lots();
            if (si == BUY && inv > 0.0) || (si == SELL && inv < 0.0) {
                let factor = size_taper_factor(inv.abs(), p.inventory_limit_lots, p.size_taper_start);
                if factor < 1.0 {
                    base = ((base as f64 * factor).floor() as i64).max(min_lots);
                }
            }
        }
        clip_size(base, room, min_lots)
    }

    fn target_price(&self, si: usize, raw: i64) -> i64 {
        let mut price;
        if si == BUY {
            price = self.clamp_to_market(raw, self.best_bid);
            let ask = &self.sides[SELL];
            if let Some(c) = tightest(ask.confirmed_price, ask.pending_price, true) {
                price = price.min(c - 1);
            }
        } else {
            price = self.clamp_to_market(raw, self.best_ask);
            let bid = &self.sides[BUY];
            if let Some(c) = tightest(bid.confirmed_price, bid.pending_price, false) {
                price = price.max(c + 1);
            }
        }
        if self.p.maker_only {
            price = clamp_maker_only(side_enum(si), price, self.view_bid, self.view_ask);
        }
        price.max(1)
    }

    fn apply_and_evaluate(&mut self, si: usize, r: &ExecutionReport) -> Vec<Action> {
        let was_inflight = self.sides[si].inflight();
        let tracked_before = self.sides[si].order_id;
        let tracked_price = self.sides[si].confirmed_price;
        self.sides[si].apply(r);
        let side = &self.sides[si];
        if side.order_id.is_none() {
            if !side.inflight() {
                self.remaining[si] = None;
                self.base_size[si] = None;
            }
        } else if side.order_id == Some(r.order_id)
            && matches!(
                r.status,
                OrderStatus::Accepted | OrderStatus::PartiallyFilled | OrderStatus::Amended
            )
        {
            let known = self.remaining[si];
            self.remaining[si] = match known {
                Some(k) if tracked_before == Some(r.order_id) => Some(k.min(r.remaining_qty)),
                _ => Some(r.remaining_qty),
            };
        }
        let side = &self.sides[si];
        let emptied = tracked_before.is_some() && side.order_id.is_none();
        if side.order_id.is_none() && !side.inflight() && (was_inflight || emptied) {
            self.rejected_empty[si] = r.status == OrderStatus::Rejected;
        }
        let mut follow_up: Vec<Action> = Vec::new();
        if self.p.quoting_layer && r.status == OrderStatus::Filled && tracked_before == Some(r.order_id) {
            if let Some(fp) = r.last_filled_price.or(tracked_price) {
                let ql = self.ql.as_mut().unwrap();
                ql.note_fill(si, fp, r.time_ns);
                if ql.candidate_ready(si) {
                    return self.evaluate(r.time_ns);
                }
                follow_up.push(self.timer(&self.ids.ql_wait, self.p.min_requote_interval_ns));
            }
        }
        let own_fill = matches!(r.status, OrderStatus::PartiallyFilled | OrderStatus::Filled) && r.last_filled_qty > 0;
        if own_fill && self.p.flow_fair && self.p.flow_source == FlowSource::PublicTape {
            return follow_up;
        }
        let resolved = was_inflight && !self.sides[si].inflight();
        if own_fill || resolved || emptied {
            let mut a = self.evaluate(r.time_ns);
            a.extend(follow_up);
            return a;
        }
        follow_up
    }

    /// `_evaluate`.
    fn evaluate(&mut self, now: i64) -> Vec<Action> {
        if self.mid.is_none() {
            return Vec::new();
        }
        let p = self.p.clone();
        if p.flow_fair {
            self.relax(now);
            self.flow_clamp();
            self.flow_count_evaluation(now);
        }
        if p.quoting_layer {
            return self.ql_evaluate(now);
        }
        let (r_bid, r_ask) = self.quote_prices();
        let waiting = self.last_send_ns.is_some_and(|l| now - l < p.min_requote_interval_ns);
        let mut actions = Vec::new();
        let mut defer = false;
        for (si, raw) in [(BUY, r_bid), (SELL, r_ask)] {
            if self.sides[si].inflight() {
                continue;
            }
            let side = side_enum(si);
            let room = self.room(side);
            if self.sides[si].order_id.is_none() {
                if room >= 1 {
                    let price = self.target_price(si, raw);
                    if room >= min_sendable_lots(p.min_notional_ticks, price) {
                        if waiting && self.rejected_empty[si] {
                            defer = true;
                        } else {
                            let base = self.draw_base_size();
                            let size = self.clip_to_room(si, base, room, price);
                            if size >= 1 {
                                self.base_size[si] = Some(base);
                                self.rejected_empty[si] = false;
                                let a = self.quote(si, price, size);
                                actions.push(a);
                            }
                        }
                    }
                }
                continue;
            }
            let Some(live) = self.live_side_action(si, raw, room) else {
                continue;
            };
            if waiting {
                defer = true;
            } else {
                let a = match live {
                    Live::Withdraw(oid) => self.withdraw(si, oid),
                    Live::Quote(price, size) => self.quote(si, price, size),
                };
                actions.push(a);
            }
        }
        if !actions.is_empty() {
            self.last_send_ns = Some(now);
        }
        if defer && !self.deferred_armed {
            self.deferred_armed = true;
            let last = self.last_send_ns.unwrap_or(now);
            let delay = (last + p.min_requote_interval_ns - now).max(1);
            actions.push(self.timer(&self.ids.deferred, delay));
        }
        self.diag_count_actions(&actions);
        actions
    }

    fn live_side_action(&self, si: usize, raw: i64, room: i64) -> Option<Live> {
        let order_id = self.sides[si].order_id.unwrap();
        let remaining = self.remaining[si];
        let base = self.base_size[si].or(remaining)?;
        let price = self.target_price(si, raw);
        let size = if room >= 1 {
            self.clip_to_room(si, base, room, price)
        } else {
            0
        };
        if size < 1 {
            return Some(Live::Withdraw(order_id));
        }
        let resting = self.sides[si].confirmed_price;
        let Some(resting) = resting.filter(|&rp| (price - rp).abs() < self.p.requote_threshold_ticks) else {
            return Some(Live::Quote(price, size));
        };
        let size_r = self.clip_to_room(si, base, room, resting);
        if size_r < 1 {
            return Some(Live::Withdraw(order_id));
        }
        if remaining.is_some_and(|rem| size_r < rem) {
            return Some(Live::Quote(resting, size_r));
        }
        None
    }

    // ------------------------------------------------------------------ quoting layer

    fn ql_on_l1(&mut self, e: &L1Quote) -> Vec<Action> {
        let now = e.time_ns;
        if self.last_l1_time_ns.is_some_and(|l| now < l) {
            self.ql_l1_out_of_order += 1;
            self.obs.borrow_mut().ql_l1_out_of_order += 1;
            return Vec::new();
        }
        self.last_l1_time_ns = Some(now);
        self.relax(now);
        let born = self.fair.is_none();
        if let (Some(b), Some(a)) = (e.bid_price, e.ask_price) {
            self.mid = Some((b + a).div_euclid(2));
            self.flow_after_l1(b + a, now);
            if born {
                let f = self.fair.unwrap();
                self.ql.as_mut().unwrap().anchor = Some((f + 0.5).floor() as i64);
            }
        }
        let view_changed = self.adopt_view(e.bid_price, e.ask_price, now);
        let wait_started = self.ql.as_mut().unwrap().observe_l1(e);
        if self.fair.is_none() || self.mid.is_none() {
            return Vec::new();
        }
        let mut actions = Vec::new();
        if view_changed || wait_started || self.ql.as_ref().unwrap().has_candidate() {
            actions = self.evaluate(now);
        }
        if wait_started {
            actions.push(self.timer(&self.ids.ql_wait, self.p.min_requote_interval_ns));
        }
        actions
    }

    fn ql_side(s: &QuoteSide) -> QlSide {
        let cancelling = s.request == Some(Request::Cancel);
        QlSide {
            live: s.order_id.is_some() && !cancelling,
            inflight: s.inflight() && !cancelling,
            price: s.confirmed_price,
        }
    }

    fn ql_evaluate(&mut self, now: i64) -> Vec<Action> {
        let p = self.p.clone();
        let f = self.fair.unwrap();
        let gamma = self.gamma_int;
        let (sigma, tau) = self.sigma_tau();
        let r = f - p.inventory_scale * self.position as f64 * gamma * (sigma * sigma) * tau;
        let s = quote_spread_ticks(gamma, self.kappa_int, sigma, tau);
        let room_buy = self.room(Side::Buy);
        let room_sell = self.room(Side::Sell);
        let u = self.inventory_lots() / p.inventory_limit_lots as f64;
        let sides = [Self::ql_side(&self.sides[BUY]), Self::ql_side(&self.sides[SELL])];
        let (vb, va) = (self.view_bid, self.view_ask);
        let ql = self.ql.as_mut().unwrap();
        if ql.anchor.is_none() {
            ql.anchor = Some((f + 0.5).floor() as i64);
        }
        let start = Snap {
            f,
            r,
            s,
            a: ql.anchor.unwrap(),
            room_buy,
            room_sell,
            u,
        };
        let input = QlInput {
            f,
            r,
            s,
            room_buy,
            room_sell,
            bid: vb,
            ask: va,
            sides,
            u,
        };
        let plan = ql.plan(now, &input);
        let s_decisions = ql.s_decisions;
        let mut actions = Vec::new();
        for op in &plan.ops {
            let room = if op.side == BUY { room_buy } else { room_sell };
            if let Some(a) = self.ql_action(op, room) {
                self.ql_messages += 1;
                self.ql_actions_by_tag[op.tag as usize] += 1;
                {
                    let mut o = self.obs.borrow_mut();
                    o.ql_messages += 1;
                    if let Some(c) = o.checker.as_mut() {
                        let snap = Snap { a: op.anchor, ..start };
                        let cact = match &a {
                            Action::Submit(sub) => CAct::Submit {
                                side: op.side,
                                quantity: sub.quantity,
                                price: sub.price,
                            },
                            Action::Amend {
                                order_id, new_price, ..
                            } => CAct::Amend {
                                order_id: *order_id,
                                new_price: *new_price,
                            },
                            Action::Cancel { order_id, .. } => CAct::Cancel { order_id: *order_id },
                            _ => unreachable!("quoting layer emits order actions only"),
                        };
                        c.feed_action(now, op.tag, cact, snap);
                    }
                }
                actions.push(a);
            }
        }
        self.diag_count_actions(&actions);
        if plan.defer && !self.deferred_armed {
            let last = self.ql.as_ref().unwrap().last_dec_ns.unwrap_or(now);
            self.deferred_armed = true;
            let delay = (last + p.min_requote_interval_ns - now).max(1);
            actions.push(self.timer(&self.ids.deferred, delay));
        }
        {
            let mut o = self.obs.borrow_mut();
            o.ql_s_decisions = s_decisions;
            if let Some(c) = o.checker.as_mut() {
                c.feed_evaluation(now, start, &plan.decisions);
            }
        }
        actions
    }

    fn ql_action(&mut self, op: &QlOp, room: i64) -> Option<Action> {
        let si = op.side;
        match op.kind {
            OpKind::Cancel => {
                let oid = self.sides[si].order_id?;
                Some(self.withdraw(si, oid))
            }
            OpKind::Place => {
                let price = op.price.unwrap();
                let base = self.draw_base_size();
                let size = self.clip_to_room(si, base, room, price);
                if size < 1 {
                    return None;
                }
                self.base_size[si] = Some(base);
                self.rejected_empty[si] = false;
                if self.sides[si].order_id.is_some() {
                    let cid = self.next_client_order_id(si);
                    let a = self.submit(cid, si, size, price, true);
                    self.sides[si].send(Request::Submit, Some(price));
                    return Some(a);
                }
                Some(self.quote(si, price, size))
            }
            OpKind::Move => {
                let price = op.price.unwrap();
                let base = self.base_size[si].or(self.remaining[si])?;
                self.sides[si].order_id?;
                let size = self.clip_to_room(si, base, room, price);
                if size < 1 {
                    return None;
                }
                Some(self.quote(si, price, size))
            }
        }
    }

    // ------------------------------------------------------------------ flow-based fair value

    fn flow_g(&self, lots: i64) -> f64 {
        let x = lots as f64 / self.p.flow_ref_lots;
        let g = if self.p.flow_shape == ImpactShape::Sqrt {
            x.sqrt()
        } else {
            x
        };
        g.min(self.p.flow_cap)
    }

    fn relax(&mut self, now: i64) {
        let Some(hl) = self.p.fair_half_life_ns else { return };
        let (Some(fair), Some(mid_sum)) = (self.fair, self.mid_sum) else {
            return;
        };
        let last = self.fair_t;
        if let Some(l) = last {
            if now > l {
                let factor = 2.0f64.powf(-((now - l) as f64) / hl as f64);
                self.fair = Some(match self.v_pub {
                    None => {
                        let mid = mid_sum as f64 / 2.0;
                        mid + (fair - mid) * factor
                    }
                    Some(v) => {
                        let v = v as f64;
                        {
                            let mut o = self.obs.borrow_mut();
                            o.flow.level_anchor_relax_steps += 1;
                            o.flow.level_anchor_abs_gap_ticks_sum += (fair - v).abs();
                        }
                        v + (fair - v) * factor
                    }
                });
            }
        }
        if last.is_none_or(|l| now > l) {
            self.fair_t = Some(now);
        }
    }

    fn flow_clamp(&mut self) {
        let Some(bound) = self.p.fair_max_dev_ticks else { return };
        let (Some(fair), Some(mid_sum)) = (self.fair, self.mid_sum) else {
            return;
        };
        let mid = mid_sum as f64 / 2.0;
        let dev = fair - mid;
        if dev > bound {
            if dev - bound > FLOW_EPS_TICKS {
                self.obs.borrow_mut().flow.clamp_hits += 1;
            }
            self.fair = Some(mid + bound);
        } else if dev < -bound {
            if -bound - dev > FLOW_EPS_TICKS {
                self.obs.borrow_mut().flow.clamp_hits += 1;
            }
            self.fair = Some(mid - bound);
        }
    }

    fn observe_flow(&mut self, sign: i64, lots: i64, now: i64) {
        if self.fair.is_none() {
            return;
        }
        self.relax(now);
        let previous = if self.ev_time == Some(now) && self.ev_sign == sign {
            self.ev_lots
        } else {
            self.obs.borrow_mut().flow.events += 1;
            0
        };
        let total = previous + lots;
        self.ev_time = Some(now);
        self.ev_sign = sign;
        self.ev_lots = total;
        let delta = sign as f64 * self.p.flow_impact_ticks * (self.flow_g(total) - self.flow_g(previous));
        self.fair = Some(self.fair.unwrap() + delta);
        self.obs.borrow_mut().flow.observations += 1;
        self.flow_clamp();
    }

    /// `_flow_before_evaluation` counters (the relaxation and the bound ran just before).
    fn flow_count_evaluation(&mut self, now: i64) {
        let (Some(fair), Some(mid_sum)) = (self.fair, self.mid_sum) else {
            return;
        };
        let half = mid_sum as f64 / 2.0;
        let deviation = (fair - half).abs();
        let mut o = self.obs.borrow_mut();
        o.flow.evaluations += 1;
        if self
            .p
            .fair_max_dev_ticks
            .is_some_and(|b| deviation >= b - FLOW_EPS_TICKS)
        {
            o.flow.evaluations_at_bound += 1;
        }
        o.flow.dev_abs_sum_ticks += deviation;
        o.flow.dev_sq_sum_ticks += deviation * deviation;
        if deviation > o.flow.dev_abs_max_ticks {
            o.flow.dev_abs_max_ticks = deviation;
        }
        if self.p.reference_tape {
            while o.ref_pending.front().is_some_and(|&(due, _)| due <= now) {
                let (_, mv) = o.ref_pending.pop_front().unwrap();
                o.flow.ref_retained_xy += mv * (fair - half);
                o.flow.ref_retained_xx += mv * mv;
            }
        }
    }

    fn on_public_trade(&mut self, e: &PublicTrade) -> Vec<Action> {
        if self.fair.is_none() {
            return Vec::new();
        }
        let sign = if e.aggressor_side == Side::Buy { 1 } else { -1 };
        self.observe_flow(sign, e.quantity, e.time_ns);
        self.arm_flow_timer()
    }

    fn arm_flow_timer(&mut self) -> Vec<Action> {
        if self.flow_timer_armed {
            return Vec::new();
        }
        self.flow_timer_armed = true;
        vec![self.timer(&self.ids.flow, 0)]
    }

    fn on_reference_trade(&mut self, e: &ReferenceTrade) -> Vec<Action> {
        let p = self.p.clone();
        if *e.symbol != *p.reference_symbol {
            return Vec::new();
        }
        self.diag_advance(e.time_ns);
        self.obs.borrow_mut().flow.reference_trades += 1;
        let previous = self.p_ref;
        self.p_ref = Some(e.price);
        let Some(previous) = previous else {
            if p.level_anchor {
                self.relax(e.time_ns);
                self.v_pub = Some(e.price - p.level_anchor_base_ticks);
            }
            return Vec::new();
        };
        let mut dp = e.price - previous;
        if self.fair.is_none() {
            if p.level_anchor {
                self.v_pub = Some(e.price - p.level_anchor_base_ticks);
            }
            return Vec::new();
        }
        if let Some(ppm) = p.reaction_ppm {
            if dp != 0 {
                self.reaction_acc += ppm;
                if self.reaction_acc < PPM {
                    self.skipped_ticks += dp;
                    self.obs.borrow_mut().flow.reference_skipped_moves += 1;
                    return Vec::new();
                }
                self.reaction_acc -= PPM;
                dp += self.skipped_ticks;
                self.skipped_ticks = 0;
                self.obs.borrow_mut().flow.reference_reacted_moves += 1;
            }
        }
        let mv = p.reference_pass_through * dp as f64;
        self.obs.borrow_mut().flow.reference_abs_move_ticks += mv.abs();
        self.relax(e.time_ns);
        if p.level_anchor {
            self.v_pub = Some(e.price - p.level_anchor_base_ticks);
        }
        self.fair = Some(self.fair.unwrap() + mv);
        self.flow_clamp();
        if mv != 0.0 {
            self.obs
                .borrow_mut()
                .ref_pending
                .push_back((e.time_ns + NS_PER_SECOND, mv));
        }
        self.arm_flow_timer()
    }

    fn flow_after_l1(&mut self, mid_sum: i64, now: i64) {
        self.mid_sum = Some(mid_sum);
        if self.fair.is_none() {
            self.fair = Some(mid_sum as f64 / 2.0);
            self.fair_t = Some(now);
        } else {
            self.flow_clamp();
        }
    }
}

enum Live {
    Withdraw(i64),
    Quote(i64, i64),
}

impl AgentLogic for MarketMaker {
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
