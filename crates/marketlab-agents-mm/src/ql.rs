//! Quoting layer: the pure price functions and the [`QlEngine`] state machine that decides, at
//! each evaluation, which orders to place, move or cancel on each side.
//!
//! Sides are indexed `0 = BUY`, `1 = SELL`; every pair of per-side values is an array in that
//! order. The rules are tagged `J` (join the touch), `S` (jump after a fair-value move), `R` /
//! `R_RETURN` (withdraw from / return to a threatened side), `G` (move into an open gap),
//! `F` (replace a filled order) and `L` (inventory limit).

use marketlab_agents::common::min_sendable_lots;
use marketlab_core::types::{L1Quote, Side};

/// Index of the buy side.
pub const BUY: usize = 0;
/// Index of the sell side.
pub const SELL: usize = 1;
const SIDES: [usize; 2] = [BUY, SELL];

/// The [`Side`] of a side index.
pub fn side_of(i: usize) -> Side {
    if i == BUY {
        Side::Buy
    } else {
        Side::Sell
    }
}

/// Threshold on the signed order-flow indicator `u` beyond which a threat counts after the
/// clause-2 expiry.
pub const CLAUSE2_GUARD_U: f64 = 0.5;

/// The rule that produced an operation or a decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tag {
    /// Join the touch.
    J,
    /// Jump after a fair-value move.
    S,
    /// Withdraw a threatened side.
    R,
    /// Return a withdrawn side.
    RReturn,
    /// Move into an open gap.
    G,
    /// Replace a filled order.
    F,
    /// Inventory limit.
    L,
}

impl Tag {
    /// The label of the rule.
    pub fn as_str(self) -> &'static str {
        match self {
            Tag::J => "J",
            Tag::S => "S",
            Tag::R => "R",
            Tag::RReturn => "R_RETURN",
            Tag::G => "G",
            Tag::F => "F",
            Tag::L => "L",
        }
    }
}

/// What an operation does to a side's order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpKind {
    /// Send a new order.
    Place,
    /// Amend the live order to a new price.
    Move,
    /// Cancel the live order.
    Cancel,
}

/// One operation requested by the quoting layer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct QlOp {
    /// Rule that produced it.
    pub tag: Tag,
    /// Side index ([`BUY`] or [`SELL`]).
    pub side: usize,
    /// Place, move or cancel.
    pub kind: OpKind,
    /// Target price (`None` for a cancel).
    pub price: Option<i64>,
    /// Anchor in force when the operation was planned.
    pub anchor: i64,
}

/// State of the own order on one side, as seen by the engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct QlSide {
    /// An order is resting.
    pub live: bool,
    /// A request on this side has not been answered yet.
    pub inflight: bool,
    /// Price of the resting order, if any.
    pub price: Option<i64>,
}

/// Market and inventory inputs of one evaluation.
#[derive(Clone, Copy, Debug)]
pub struct QlInput {
    /// Fair value in ticks.
    pub f: f64,
    /// Reservation price in ticks.
    pub r: f64,
    /// Quoted spread in ticks.
    pub s: f64,
    /// Lots that can still be bought.
    pub room_buy: i64,
    /// Lots that can still be sold.
    pub room_sell: i64,
    /// Best bid of the adopted view.
    pub bid: Option<i64>,
    /// Best ask of the adopted view.
    pub ask: Option<i64>,
    /// State of the own order on each side.
    pub sides: [QlSide; 2],
    /// Signed order-flow indicator.
    pub u: f64,
}

/// Result of one evaluation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QlPlan {
    /// Operations to execute, in order.
    pub ops: Vec<QlOp>,
    /// Rules that fired a decision.
    pub decisions: Vec<Tag>,
    /// A decision is pending until the decision interval elapses.
    pub defer: bool,
}

#[inline]
fn fl(x: f64) -> i64 {
    x.floor() as i64
}
#[inline]
fn cl(x: f64) -> i64 {
    x.ceil() as i64
}

/// Rule J prices `[bid, ask]`: join the touch.
pub fn join_prices(bb: Option<i64>, ba: Option<i64>, r: f64, s: f64) -> [i64; 2] {
    let raw_bid = fl(r - s / 2.0);
    let raw_ask = cl(r + s / 2.0);
    let bid = match (bb, ba) {
        (Some(b), _) => b,
        (None, Some(a)) => raw_bid.min(a - 1),
        (None, None) => raw_bid,
    };
    let ask = match (ba, bb) {
        (Some(a), _) => a,
        (None, Some(b)) => raw_ask.max(b + 1),
        (None, None) => raw_ask,
    };
    [bid.max(1), ask.max(1)]
}

/// Rule S / G prices `[bid, ask]`: the touch, pulled inside the reservation spread.
pub fn jump_prices(bb: Option<i64>, ba: Option<i64>, r: f64, s: f64) -> [i64; 2] {
    let raw_bid = fl(r - s / 2.0);
    let raw_ask = cl(r + s / 2.0);
    let (bid, ask) = match (bb, ba) {
        (Some(b), Some(a)) => (b.max(raw_bid.min(a - 1)), a.min(raw_ask.max(b + 1))),
        (None, Some(a)) => (raw_bid.min(a - 1), a.min(raw_ask)),
        (Some(b), None) => (b.max(raw_bid), raw_ask.max(b + 1)),
        (None, None) => (raw_bid, raw_ask),
    };
    [bid.max(1), ask.max(1)]
}

/// The condition of rule G: a gap of at least two ticks with the reservation price strictly inside.
pub fn gap_open(bb: Option<i64>, ba: Option<i64>, r: f64) -> bool {
    match (bb, ba) {
        (Some(b), Some(a)) => a - b >= 2 && (b as f64) < r && r < (a as f64),
        _ => false,
    }
}

/// Whether a threat counts under the clause-2 expiry: it does while within `expiry_ns` of the
/// first withdrawal instant `tau`, and afterwards only if the flow indicator `u` agrees.
pub fn clause2_counts(side: usize, u: f64, now: i64, tau: Option<i64>, expiry_ns: Option<i64>) -> bool {
    let Some(e) = expiry_ns else { return true };
    if let Some(t) = tau {
        if now - t < e {
            return true;
        }
    }
    if side == BUY {
        u > CLAUSE2_GUARD_U
    } else {
        u < -CLAUSE2_GUARD_U
    }
}

/// Why a side is currently out of the market.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Retired {
    /// Withdrawn by rule R.
    R,
    /// Retired by the inventory limit (rule L).
    L,
}

/// State machine of the quoting layer.
#[derive(Clone, Debug)]
pub struct QlEngine {
    /// Clause-2 expiry in ns (`None`: threats never expire).
    pub clause2_expiry_ns: Option<i64>,
    /// First instant each side was threatened by drift.
    pub tau: [Option<i64>; 2],
    /// Jump threshold in ticks.
    pub theta_j: i64,
    /// Withdrawal threshold in ticks.
    pub theta_w: i64,
    /// Return threshold in ticks.
    pub theta_r: i64,
    /// Decision interval in ns.
    pub interval_ns: i64,
    /// Minimum notional in price ticks times lots.
    pub min_notional_ticks: i64,
    /// Fair-value anchor in ticks.
    pub anchor: Option<i64>,
    /// Why each side is out of the market, if it is.
    pub retired: [Option<Retired>; 2],
    /// Rule S fired while the side was withdrawn.
    pub s_since: [bool; 2],
    /// Per-side instant until which a retreat of the touch blocks new orders.
    pub wait_until: [i64; 2],
    /// Pending fill candidate per side: `(price, fill time)`.
    pub cand: [Option<(i64, i64)>; 2],
    /// Instant of the last decision.
    pub last_dec_ns: Option<i64>,
    /// Reservation price at the last decision.
    pub last_dec_r: Option<f64>,
    /// A gap was open at the previous evaluation.
    pub gap_prev: bool,
    /// Per-side flag: a newly opened gap has not been acted on yet.
    pub gap_pending: [bool; 2],
    /// Number of evaluations that fired rule S.
    pub s_decisions: u64,
    /// Last adopted L1 view.
    pub l1: Option<L1Quote>,
}

impl QlEngine {
    /// Creates an engine with the given thresholds (ticks), decision interval and minimum notional.
    pub fn new(
        theta_j: i64,
        theta_w: i64,
        theta_r: i64,
        interval_ns: i64,
        min_notional_ticks: i64,
        clause2_expiry_ns: Option<i64>,
    ) -> Self {
        QlEngine {
            clause2_expiry_ns,
            tau: [None, None],
            theta_j,
            theta_w,
            theta_r,
            interval_ns,
            min_notional_ticks,
            anchor: None,
            retired: [None, None],
            s_since: [false, false],
            wait_until: [0, 0],
            cand: [None, None],
            last_dec_ns: None,
            last_dec_r: None,
            gap_prev: false,
            gap_pending: [false, false],
            s_decisions: 0,
            l1: None,
        }
    }

    /// Fold an adopted L1 view; returns whether a retreat wait started.
    pub fn observe_l1(&mut self, e: &L1Quote) -> bool {
        let mut started = false;
        if let Some(prev) = &self.l1 {
            for (side, old, new) in [(BUY, prev.bid_price, e.bid_price), (SELL, prev.ask_price, e.ask_price)] {
                let Some(old) = old else { continue };
                let retreat = if side == BUY {
                    new.is_none_or(|n| n < old)
                } else {
                    new.is_none_or(|n| n > old)
                };
                if retreat && e.time_ns >= self.wait_until[side] {
                    self.wait_until[side] = e.time_ns + self.interval_ns;
                    started = true;
                }
            }
        }
        self.l1 = Some(*e);
        started
    }

    /// Records an own fill on `side` as a replacement candidate (rule F).
    pub fn note_fill(&mut self, side: usize, price: i64, time_ns: i64) {
        self.cand[side] = Some((price, time_ns));
    }

    /// Whether the candidate of `side` can be evaluated against an L1 view at or after the fill.
    pub fn candidate_ready(&self, side: usize) -> bool {
        match (&self.cand[side], &self.l1) {
            (Some(c), Some(l1)) => l1.time_ns >= c.1,
            _ => false,
        }
    }

    /// Whether any side has a pending fill candidate.
    pub fn has_candidate(&self) -> bool {
        self.cand[BUY].is_some() || self.cand[SELL].is_some()
    }

    /// One evaluation of the quoting layer at `now`: returns the operations to execute, the rules
    /// that fired and whether a decision is deferred to the end of the decision interval.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn plan(&mut self, now: i64, input: &QlInput) -> QlPlan {
        if self.anchor.is_none() {
            self.anchor = Some(fl(input.f + 0.5));
        }
        let a = self.anchor.unwrap();
        let c = PlanCtx::new(now, input, a, self.min_notional_ticks);
        let mut w = Work {
            ops: Vec::new(),
            decisions: Vec::new(),
            touched: [false, false],
            cur_a: a,
        };

        self.rule_l(&c, &mut w);
        let f_places = self.rule_f_candidates(&c, &w);

        let allowed = self.last_dec_ns.is_none_or(|t| now - t >= self.interval_ns);
        let sig = self.signals(&c);
        let s_flag = [self.s_since[BUY] || sig.s_cond, self.s_since[SELL] || sig.s_cond];
        let returning = self.returning_sides(&c, &sig, &w, s_flag);
        let mut withdraw = self.withdrawing_sides(&c, &sig, &w, &returning);
        for &(x, price) in &f_places {
            if allowed && withdraw.contains(&x) {
                continue;
            }
            w.push(Tag::F, x, OpKind::Place, Some(price), w.cur_a);
        }
        withdraw.retain(|&x| !w.touched[x]);

        let mut defer = false;
        if allowed {
            if sig.s_cond {
                self.apply_jump(&c, &mut w, &withdraw);
            }
            if !returning.is_empty() {
                self.apply_returns(&c, &mut w, &returning, s_flag);
            }
            if !withdraw.is_empty() {
                self.apply_withdrawals(&c, &mut w, &withdraw);
            }
            let live_moves = returning.is_empty() && withdraw.is_empty();
            let (fired, g_ops, consumed) = self.gap_targets(&c, &sig, live_moves, &w);
            if fired {
                w.decisions.push(Tag::G);
                for op in g_ops {
                    w.touched[op.side] = true;
                    w.ops.push(op);
                }
                for x in consumed {
                    w.touched[x] = true;
                }
            }
        } else {
            let (fired, _, _) = self.gap_targets(&c, &sig, true, &w);
            defer = sig.s_cond || !returning.is_empty() || !withdraw.is_empty() || fired;
        }

        self.rule_j(&c, &sig, &mut w);

        if !w.decisions.is_empty() {
            self.last_dec_ns = Some(now);
            self.last_dec_r = Some(c.r);
            if w.decisions.contains(&Tag::S) {
                self.s_decisions += 1;
            }
        }
        self.gap_prev = sig.gap_now;
        for x in SIDES {
            if w.touched[x] {
                self.gap_pending[x] = false;
            }
        }
        QlPlan {
            ops: w.ops,
            decisions: w.decisions,
            defer,
        }
    }

    /// Whether side `x` may place a new order now: nothing live or in flight, no retreat wait
    /// running and no fill candidate pending.
    fn free(&self, c: &PlanCtx, x: usize) -> bool {
        let st = c.sides[x];
        !st.live && !st.inflight && c.now >= self.wait_until[x] && self.cand[x].is_none()
    }

    /// Rule L: retire a side that no longer has room for a sendable order, and bring it back
    /// when room returns.
    fn rule_l(&mut self, c: &PlanCtx, w: &mut Work) {
        for x in SIDES {
            let st = c.sides[x];
            if self.retired[x].is_none() {
                let rf = match st.price {
                    Some(p) if st.live => p,
                    _ => c.join[x],
                };
                if !c.room_ok(x, rf) && !st.inflight {
                    if st.live {
                        w.push(Tag::L, x, OpKind::Cancel, None, w.cur_a);
                    }
                    self.retired[x] = Some(Retired::L);
                }
            } else if self.retired[x] == Some(Retired::L) && c.room_ok(x, c.join[x]) && self.free(c, x) {
                w.push(Tag::L, x, OpKind::Place, Some(c.join[x]), w.cur_a);
                self.retired[x] = None;
            }
        }
    }

    /// Rule F, candidate selection: sides whose own fill left the touch at the fill price with
    /// quantity remaining, to be replaced by a new order at that price. Consumes the candidates.
    fn rule_f_candidates(&mut self, c: &PlanCtx, w: &Work) -> Vec<(usize, i64)> {
        let l1 = self.l1;
        let mut f_places: Vec<(usize, i64)> = Vec::new();
        for x in SIDES {
            let Some((price, fill_ns)) = self.cand[x] else { continue };
            let l1v = match l1 {
                Some(q) if q.time_ns >= fill_ns => q,
                _ => {
                    if c.now - fill_ns >= self.interval_ns {
                        self.cand[x] = None;
                    }
                    continue;
                }
            };
            self.cand[x] = None;
            if l1v.time_ns - fill_ns >= self.interval_ns {
                continue;
            }
            let (best, qty) = if x == BUY {
                (l1v.bid_price, l1v.bid_qty)
            } else {
                (l1v.ask_price, l1v.ask_qty)
            };
            if best != Some(price) || qty == 0 {
                continue;
            }
            if self.retired[x].is_some() || w.touched[x] || !self.free(c, x) || !c.room_ok(x, price) {
                continue;
            }
            f_places.push((x, price));
        }
        f_places
    }

    /// Evaluates the conditions of the evaluation (jump condition, drift `d`, gap state) and
    /// updates the first-withdrawal instants `tau` and the pending-gap flags.
    fn signals(&mut self, c: &PlanCtx) -> Signals {
        let s_cond = (c.f - c.a as f64).abs() >= self.theta_j as f64;
        let a_eff = if s_cond { fl(c.f + 0.5) } else { c.a };
        let d = c.f - a_eff as f64;
        let gap_now = gap_open(c.bb, c.ba, c.r);
        if !gap_now {
            self.gap_pending = [false, false];
        } else if !self.gap_prev {
            self.gap_pending = [true, true];
        }
        let sig = Signals {
            s_cond,
            d,
            gap_now,
            th_w: self.theta_w as f64,
            th_r: self.theta_r as f64,
            tau: self.tau,
            expiry: self.clause2_expiry_ns,
        };
        for x in SIDES {
            if sig.first(x) {
                self.tau[x] = Some(c.now);
            }
        }
        Signals { tau: self.tau, ..sig }
    }

    /// Sides in the withdrawn state (rule R) that may come back now.
    fn returning_sides(&self, c: &PlanCtx, sig: &Signals, w: &Work, s_flag: [bool; 2]) -> Vec<usize> {
        let mut returning: Vec<usize> = Vec::new();
        for x in SIDES {
            if self.retired[x] != Some(Retired::R) || w.touched[x] || !self.free(c, x) {
                continue;
            }
            let gap_ok = match sig.dist(c, x) {
                None => true,
                Some(g) => g < sig.th_r || !sig.counts(c, x),
            };
            if (sig.d.abs() < sig.th_r || s_flag[x]) && gap_ok && !sig.threatened(c, x) {
                let price = if s_flag[x] { c.jump[x] } else { c.join[x] };
                if c.room_ok(x, price) {
                    returning.push(x);
                }
            }
        }
        returning
    }

    /// Threatened live sides that rule R withdraws.
    fn withdrawing_sides(&self, c: &PlanCtx, sig: &Signals, w: &Work, returning: &[usize]) -> Vec<usize> {
        let still_r = |x: usize| self.retired[x] == Some(Retired::R) && !returning.contains(&x);
        let still_r_arr = [still_r(BUY), still_r(SELL)];
        let mut holding: Vec<usize> = SIDES
            .iter()
            .copied()
            .filter(|&x| self.retired[x].is_none() && sig.threatened(c, x))
            .collect();
        holding.retain(|&x| !still_r_arr[1 - x]);
        if holding.len() == 2 {
            let keep = match self.last_dec_r {
                Some(prev) if c.r < prev => SELL,
                _ => BUY,
            };
            holding.retain(|&x| x != keep);
        }
        holding
            .into_iter()
            .filter(|&x| !c.sides[x].inflight && !w.touched[x])
            .collect()
    }

    /// Rule S: move or place every live side at the jump price and re-anchor.
    fn apply_jump(&mut self, c: &PlanCtx, w: &mut Work, withdraw: &[usize]) {
        w.decisions.push(Tag::S);
        for x in SIDES {
            if self.retired[x] == Some(Retired::R) {
                self.s_since[x] = true;
            }
        }
        for x in SIDES {
            let st = c.sides[x];
            if self.retired[x].is_some() || withdraw.contains(&x) || w.touched[x] || st.inflight {
                continue;
            }
            let target = c.jump[x];
            if st.live {
                if c.now >= self.wait_until[x] && st.price.is_some() && st.price != Some(target) {
                    w.push(Tag::S, x, OpKind::Move, Some(target), c.a);
                }
            } else if self.free(c, x) && c.room_ok(x, target) {
                w.push(Tag::S, x, OpKind::Place, Some(target), c.a);
            }
        }
        w.cur_a = fl(c.f + 0.5);
        self.anchor = Some(w.cur_a);
    }

    /// Rule R_RETURN: re-enter the returning sides.
    fn apply_returns(&mut self, c: &PlanCtx, w: &mut Work, returning: &[usize], s_flag: [bool; 2]) {
        w.decisions.push(Tag::RReturn);
        for &x in returning {
            let price = if s_flag[x] { c.jump[x] } else { c.join[x] };
            w.push(Tag::RReturn, x, OpKind::Place, Some(price), w.cur_a);
            self.retired[x] = None;
        }
    }

    /// Rule R: withdraw the threatened sides.
    fn apply_withdrawals(&mut self, c: &PlanCtx, w: &mut Work, withdraw: &[usize]) {
        w.decisions.push(Tag::R);
        for &x in withdraw {
            if c.sides[x].live {
                w.push(Tag::R, x, OpKind::Cancel, None, w.cur_a);
            }
            self.retired[x] = Some(Retired::R);
            self.s_since[x] = false;
            w.touched[x] = true;
        }
    }

    /// Rule J: join the touch on every free side (only without an open gap).
    fn rule_j(&self, c: &PlanCtx, sig: &Signals, w: &mut Work) {
        if sig.gap_now {
            return;
        }
        for x in SIDES {
            if w.touched[x] || self.retired[x].is_some() || !self.free(c, x) {
                continue;
            }
            if c.room_ok(x, c.join[x]) {
                w.push(Tag::J, x, OpKind::Place, Some(c.join[x]), w.cur_a);
            }
        }
    }

    /// Rule G: whether it fires, the operations that move the sides into an open gap and the sides
    /// whose pending-gap flag it consumes.
    fn gap_targets(&self, c: &PlanCtx, sig: &Signals, live_moves: bool, w: &Work) -> (bool, Vec<QlOp>, Vec<usize>) {
        let mut fired = false;
        let mut found = Vec::new();
        let mut consumed = Vec::new();
        if !sig.gap_now || sig.s_cond {
            return (fired, found, consumed);
        }
        for x in SIDES {
            let st = c.sides[x];
            if self.retired[x].is_some() || w.touched[x] || st.inflight {
                continue;
            }
            let target = c.jump[x];
            if st.live {
                if live_moves && self.gap_pending[x] && c.now >= self.wait_until[x] {
                    fired = true;
                    consumed.push(x);
                    if st.price.is_some() && st.price != Some(target) {
                        found.push(QlOp {
                            tag: Tag::G,
                            side: x,
                            kind: OpKind::Move,
                            price: Some(target),
                            anchor: w.cur_a,
                        });
                    }
                }
            } else if !st.live
                && !st.inflight
                && c.now >= self.wait_until[x]
                && self.cand[x].is_none()
                && c.room_ok(x, target)
            {
                fired = true;
                consumed.push(x);
                found.push(QlOp {
                    tag: Tag::G,
                    side: x,
                    kind: OpKind::Place,
                    price: Some(target),
                    anchor: w.cur_a,
                });
            }
        }
        (fired, found, consumed)
    }
}

/// Immutable inputs of one evaluation, plus the prices derived from them.
struct PlanCtx {
    now: i64,
    f: f64,
    r: f64,
    u: f64,
    bb: Option<i64>,
    ba: Option<i64>,
    sides: [QlSide; 2],
    rooms: [i64; 2],
    min_notional_ticks: i64,
    /// The anchor at the start of the evaluation.
    a: i64,
    join: [i64; 2],
    jump: [i64; 2],
}

impl PlanCtx {
    fn new(now: i64, input: &QlInput, a: i64, min_notional_ticks: i64) -> Self {
        PlanCtx {
            now,
            f: input.f,
            r: input.r,
            u: input.u,
            bb: input.bid,
            ba: input.ask,
            sides: input.sides,
            rooms: [input.room_buy, input.room_sell],
            min_notional_ticks,
            a,
            join: join_prices(input.bid, input.ask, input.r, input.s),
            jump: jump_prices(input.bid, input.ask, input.r, input.s),
        }
    }

    /// Whether side `x` has room for an order of the minimum sendable size at `price`.
    fn room_ok(&self, x: usize, price: i64) -> bool {
        self.rooms[x] >= min_sendable_lots(self.min_notional_ticks, price)
    }
}

/// Mutable working state of one evaluation.
struct Work {
    ops: Vec<QlOp>,
    decisions: Vec<Tag>,
    touched: [bool; 2],
    /// The anchor stamped on the operations (moves to the new anchor after rule S).
    cur_a: i64,
}

impl Work {
    /// Appends an operation and marks its side as touched.
    fn push(&mut self, tag: Tag, side: usize, kind: OpKind, price: Option<i64>, anchor: i64) {
        self.ops.push(QlOp {
            tag,
            side,
            kind,
            price,
            anchor,
        });
        self.touched[side] = true;
    }
}

/// Conditions evaluated once per evaluation.
#[derive(Clone, Copy)]
struct Signals {
    /// The drift of the fair value from the anchor reached `theta_j`.
    s_cond: bool,
    /// Drift of the fair value from the (possibly re-anchored) anchor.
    d: f64,
    gap_now: bool,
    th_w: f64,
    th_r: f64,
    tau: [Option<i64>; 2],
    expiry: Option<i64>,
}

impl Signals {
    /// The drift already passes the withdrawal threshold against side `x`.
    fn first(&self, x: usize) -> bool {
        if x == SELL {
            self.d >= self.th_w
        } else {
            self.d <= -self.th_w
        }
    }

    /// Distance of the reference price beyond the touch of side `x`, if there is a touch.
    fn dist(&self, c: &PlanCtx, x: usize) -> Option<f64> {
        if x == SELL {
            c.ba.map(|b| c.r - b as f64)
        } else {
            c.bb.map(|b| b as f64 - c.r)
        }
    }

    fn counts(&self, c: &PlanCtx, x: usize) -> bool {
        clause2_counts(x, c.u, c.now, self.tau[x], self.expiry)
    }

    fn threatened(&self, c: &PlanCtx, x: usize) -> bool {
        self.first(x) || (self.dist(c, x).is_some_and(|g| g >= self.th_w) && self.counts(c, x))
    }
}

/// The three thresholds `(theta_j, theta_w, theta_r)` given the one standard-normal draw `z` of
/// the `"ql_theta"` stream.
pub fn ql_thetas_from_z(median: i64, sigma: f64, z: f64) -> (i64, i64, i64) {
    let theta_j = ((median as f64 * (sigma * z).exp() + 0.5).floor() as i64).max(1);
    (theta_j, (theta_j + 1).div_euclid(2), (theta_j + 3).div_euclid(4))
}
