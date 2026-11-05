//! Independent coherence checker of the quoting layer.
//! Observation only: it is fed what the agent receives and produces and never influences a
//! decision. Sides are indexed `0 = BUY`, `1 = SELL`.

use crate::ql::{Tag, BUY, SELL};
use marketlab_core::types::{ExecutionReport, L1Quote, OrderStatus, RejectReason};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

const SIDES: [usize; 2] = [BUY, SELL];
const MAX_EXAMPLES: usize = 20;
const NS_PER_S: i64 = 1_000_000_000;
const CHECKER_INVENTORY_GUARD_U: f64 = 0.5;
const TAG_NAMES: [&str; 7] = ["J", "S", "R", "R_RETURN", "G", "F", "L"];

fn tag_index(t: Tag) -> usize {
    match t {
        Tag::J => 0,
        Tag::S => 1,
        Tag::R => 2,
        Tag::RReturn => 3,
        Tag::G => 4,
        Tag::F => 5,
        Tag::L => 6,
    }
}

fn opposite(s: usize) -> usize {
    if s == BUY {
        SELL
    } else {
        BUY
    }
}

fn side_name(s: Option<usize>) -> Value {
    match s {
        None => Value::Null,
        Some(BUY) => json!("BUY"),
        Some(_) => json!("SELL"),
    }
}

fn opt(p: Option<i64>) -> String {
    p.map_or_else(|| "None".to_string(), |v| v.to_string())
}

/// The facts about one audited action that rules F and L need.
#[derive(Clone, Copy)]
struct Judged<'a> {
    submit: bool,
    cancel: bool,
    empty: bool,
    waiting: bool,
    st: &'a CSide,
    side: usize,
    price: Option<i64>,
}

fn price_reason(label: &str, price: Option<i64>, expected: i64) -> Option<String> {
    if price != Some(expected) {
        Some(format!("{label} at {}, the rule gives {expected}", opt(price)))
    } else {
        None
    }
}

/// Snapshot of the evaluation inputs (fair value, reservation price, spread, anchor, rooms and flow indicator).
#[derive(Clone, Copy, Debug)]
pub struct Snap {
    /// Fair value in ticks.
    pub f: f64,
    /// Reservation price in ticks.
    pub r: f64,
    /// Quoted spread in ticks.
    pub s: f64,
    /// Anchor in ticks.
    pub a: i64,
    /// Lots that can still be bought.
    pub room_buy: i64,
    /// Lots that can still be sold.
    pub room_sell: i64,
    /// Signed inventory indicator (inventory over limit).
    pub u: f64,
}

/// The order action of a `QLAction`, reduced to what the checker reads.
#[derive(Clone, Copy, Debug)]
pub enum CAct {
    /// A new order.
    Submit {
        /// Side index.
        side: usize,
        /// Quantity in lots.
        quantity: i64,
        /// Limit price.
        price: Option<i64>,
    },
    /// An amendment of a resting order.
    Amend {
        /// Exchange order id.
        order_id: i64,
        /// New limit price.
        new_price: Option<i64>,
    },
    /// A cancellation.
    Cancel {
        /// Exchange order id.
        order_id: i64,
    },
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Req {
    Submit,
    Amend,
    Cancel,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Ret {
    R,
    L,
}

#[derive(Clone, Default)]
struct CSide {
    live_id: Option<i64>,
    live_price: Option<i64>,
    req: Option<Req>,
    req_price: Option<i64>,
    newest_id: Option<i64>,
    empty_since: Option<i64>,
    flagged: bool,
    retired: Option<Ret>,
    s_since: bool,
    wait_until: i64,
    cand: Option<(i64, i64)>,
}

/// The checker: judges every action of the quoting layer against the rules and counts omissions.
#[derive(Clone)]
pub struct Checker {
    expiry_ns: Option<i64>,
    tau: [Option<i64>; 2],
    theta_j: i64,
    theta_w: i64,
    theta_r: i64,
    interval: i64,
    min_notional: i64,
    omission_ns: i64,
    sides: [CSide; 2],
    view_bid: Option<i64>,
    view_ask: Option<i64>,
    bid_guard: Option<i64>,
    ask_guard: Option<i64>,
    raw: Option<L1Quote>,
    last_l1_ns: Option<i64>,
    t0: Option<i64>,
    dec_t: Option<i64>,
    dec_r: Option<f64>,
    prev_dec_t: Option<i64>,
    prev_dec_r: Option<f64>,
    closed_t: Option<i64>,
    gap_prev: bool,
    gap_pending: [bool; 2],
    acted: [bool; 2],
    known_a: Option<i64>,
    a_before: Option<(i64, i64)>,
    claim: Option<(i64, i64)>,
    s_marked_t: Option<i64>,
    false_decl: HashSet<(i64, &'static str)>,
    s_decisions: u64,
    by_tag: [u64; 7],
    bad_actions: u64,
    omissions: [u64; 3], // no_live_order, r_missing, s_missing
    examples: Vec<Value>,
}

impl Checker {
    /// Creates a checker with the thresholds, decision interval and minimum notional of the engine it audits.
    pub fn new(
        theta_j: i64,
        theta_w: i64,
        theta_r: i64,
        min_interval_ns: i64,
        min_notional_ticks: i64,
        clause2_expiry_ns: Option<i64>,
    ) -> Self {
        Checker {
            expiry_ns: clause2_expiry_ns,
            tau: [None, None],
            theta_j,
            theta_w,
            theta_r,
            interval: min_interval_ns,
            min_notional: min_notional_ticks,
            omission_ns: NS_PER_S,
            sides: [CSide::default(), CSide::default()],
            view_bid: None,
            view_ask: None,
            bid_guard: None,
            ask_guard: None,
            raw: None,
            last_l1_ns: None,
            t0: None,
            dec_t: None,
            dec_r: None,
            prev_dec_t: None,
            prev_dec_r: None,
            closed_t: None,
            gap_prev: false,
            gap_pending: [false; 2],
            acted: [false; 2],
            known_a: None,
            a_before: None,
            claim: None,
            s_marked_t: None,
            false_decl: HashSet::new(),
            s_decisions: 0,
            by_tag: [0; 7],
            bad_actions: 0,
            omissions: [0; 3],
            examples: Vec::new(),
        }
    }

    // ---- summary ----

    /// Number of decisions in which the checker saw rule S fire.
    pub fn s_decisions(&self) -> u64 {
        self.s_decisions
    }

    /// The `summary()` fields as JSON values: `(actions_by_tag, incoherences, incoherent_actions,
    /// incoherence_examples, omissions)`.
    pub fn summary_into(&self, out: &mut Map<String, Value>) {
        let om: u64 = self.omissions.iter().sum();
        let mut by_tag = Map::new();
        for (i, n) in TAG_NAMES.iter().enumerate() {
            by_tag.insert((*n).into(), json!(self.by_tag[i]));
        }
        out.insert("actions_by_tag".into(), Value::Object(by_tag));
        out.insert("checker_s_decisions".into(), json!(self.s_decisions));
        out.insert("incoherences".into(), json!(self.bad_actions + om));
        out.insert("incoherent_actions".into(), json!(self.bad_actions));
        out.insert("incoherence_examples".into(), Value::Array(self.examples.clone()));
        let mut o = Map::new();
        o.insert("no_live_order".into(), json!(self.omissions[0]));
        o.insert("r_missing".into(), json!(self.omissions[1]));
        o.insert("s_missing".into(), json!(self.omissions[2]));
        out.insert("omissions".into(), Value::Object(o));
    }

    // ---- entry points ----

    /// Feeds an L1 view received by the agent.
    pub fn feed_l1(&mut self, e: &L1Quote) {
        self.touch(e.time_ns);
        self.on_l1(e);
    }

    /// Feeds an execution report received by the agent.
    pub fn feed_report(&mut self, r: &ExecutionReport) {
        self.touch(r.time_ns);
        self.on_report(r);
    }

    /// Feeds an order action produced by the agent, with the rule that tagged it and the evaluation snapshot.
    pub fn feed_action(&mut self, time_ns: i64, tag: Tag, action: CAct, snap: Snap) {
        self.touch(time_ns);
        self.on_action(time_ns, tag, action, snap);
    }

    /// Feeds the end of an evaluation with the rules that fired a decision.
    pub fn feed_evaluation(&mut self, time_ns: i64, snap: Snap, decisions: &[Tag]) {
        self.touch(time_ns);
        self.on_evaluation(time_ns, snap, decisions);
    }

    // ---- bookkeeping ----

    fn touch(&mut self, t: i64) {
        if self.t0.is_none() {
            self.t0 = Some(t);
        }
    }

    fn example(&mut self, rec: Value) {
        if self.examples.len() < MAX_EXAMPLES {
            self.examples.push(rec);
        }
    }

    fn flag(&mut self, t: i64, tag: &str, side: Option<usize>, reason: &str) {
        self.bad_actions += 1;
        self.example(json!({"time_ns": t, "tag": tag, "side": side_name(side), "reason": reason}));
    }

    fn omit(&mut self, kind: usize, t: i64, side: Option<usize>) {
        self.omissions[kind] += 1;
        let name = ["no_live_order", "r_missing", "s_missing"][kind];
        self.example(json!({"time_ns": t, "tag": "omission", "side": side_name(side), "kind": name}));
    }

    fn register(&mut self, t: i64, r: f64) {
        if self.dec_t.is_some_and(|d| t <= d) {
            return;
        }
        self.prev_dec_t = self.dec_t;
        self.prev_dec_r = self.dec_r;
        self.dec_t = Some(t);
        self.dec_r = Some(r);
    }

    fn prior(&self, t: i64) -> (Option<i64>, Option<f64>) {
        if self.dec_t == Some(t) && self.closed_t != Some(t) {
            (self.prev_dec_t, self.prev_dec_r)
        } else {
            (self.dec_t, self.dec_r)
        }
    }

    fn allowed(&self, t: i64) -> bool {
        match self.prior(t).0 {
            None => true,
            Some(p) => t - p >= self.interval,
        }
    }

    fn kept_side(&self, r: f64, t: i64) -> usize {
        match self.prior(t).1 {
            Some(prev) if r < prev => SELL,
            _ => BUY,
        }
    }

    fn mark_s(&mut self, t: i64) {
        self.s_marked_t = Some(t);
        for st in self.sides.iter_mut() {
            if st.retired == Some(Ret::R) {
                st.s_since = true;
            }
        }
    }

    fn set_anchor(&mut self, t: i64, anchor: i64) {
        if let Some(k) = self.known_a {
            if self.a_before.is_none_or(|(bt, _)| bt != t) {
                self.a_before = Some((t, k));
            }
        }
        self.known_a = Some(anchor);
    }

    fn anchor_before(&self, t: i64) -> Option<i64> {
        match self.a_before {
            Some((bt, a)) if bt == t => Some(a),
            _ => self.known_a,
        }
    }

    fn resolve_claim(&mut self, t: i64, decisions: &[Tag], f: f64) {
        let Some(claim) = self.claim.take() else { return };
        if claim.0 != t {
            return;
        }
        if !decisions.contains(&Tag::S) {
            self.flag(t, "anchor", None, "the anchor changed without an S in the decisions");
        } else if claim.1 != (f + 0.5).floor() as i64 {
            self.flag(t, "anchor", None, "the anchor set by S is not floor(f + 0.5)");
        }
    }

    fn observe_anchor(&mut self, snap: &Snap, t: i64, tag: &str, pre_jump: bool) {
        let Some(known) = self.known_a else {
            self.known_a = Some(snap.a);
            return;
        };
        let expected = if pre_jump { self.anchor_before(t) } else { Some(known) };
        if Some(snap.a) == expected {
            return;
        }
        if tag == "evaluation" {
            self.flag(t, tag, None, "the anchor changed without an S in the decisions");
            self.known_a = Some(snap.a);
            return;
        }
        if self.claim.is_some_and(|c| c.0 == t && c.1 != snap.a) {
            self.flag(t, tag, None, "the anchor changed twice within one instant");
        }
        self.claim = Some((t, snap.a));
        self.set_anchor(t, snap.a);
        self.mark_s(t);
    }

    // ---- prices and conditions ----

    fn join(&self, snap: &Snap, side: usize) -> i64 {
        let (bid, ask) = (self.view_bid, self.view_ask);
        if side == BUY {
            if let Some(b) = bid {
                return b.max(1);
            }
            let low = (snap.r - snap.s / 2.0).floor() as i64;
            return (match ask {
                None => low,
                Some(a) => low.min(a - 1),
            })
            .max(1);
        }
        if let Some(a) = ask {
            return a.max(1);
        }
        let high = (snap.r + snap.s / 2.0).ceil() as i64;
        (match bid {
            None => high,
            Some(b) => high.max(b + 1),
        })
        .max(1)
    }

    fn jump(&self, snap: &Snap, side: usize) -> i64 {
        let (bid, ask) = (self.view_bid, self.view_ask);
        if side == BUY {
            let mut target = (snap.r - snap.s / 2.0).floor() as i64;
            if let Some(a) = ask {
                target = target.min(a - 1);
            }
            if let Some(b) = bid {
                target = b.max(target);
            }
            return target.max(1);
        }
        let mut target = (snap.r + snap.s / 2.0).ceil() as i64;
        if let Some(b) = bid {
            target = target.max(b + 1);
        }
        if let Some(a) = ask {
            target = a.min(target);
        }
        target.max(1)
    }

    fn gap_holds(&self, snap: &Snap) -> bool {
        match (self.view_bid, self.view_ask) {
            (Some(b), Some(a)) => a - b >= 2 && (b as f64) < snap.r && snap.r < (a as f64),
            _ => false,
        }
    }

    fn dist(&self, snap: &Snap, side: usize) -> Option<f64> {
        if side == SELL {
            self.view_ask.map(|a| snap.r - a as f64)
        } else {
            self.view_bid.map(|b| b as f64 - snap.r)
        }
    }

    fn tau_sync(&mut self, snap: &Snap, t: i64) {
        if self.expiry_ns.is_none() {
            return;
        }
        let a_eff = if (snap.f - snap.a as f64).abs() >= self.theta_j as f64 {
            (snap.f + 0.5).floor()
        } else {
            snap.a as f64
        };
        let d = snap.f - a_eff;
        if d >= self.theta_w as f64 {
            self.tau[SELL] = Some(t);
        }
        if d <= -(self.theta_w as f64) {
            self.tau[BUY] = Some(t);
        }
    }

    fn counts(&self, snap: &Snap, side: usize, t: i64) -> bool {
        let Some(e) = self.expiry_ns else { return true };
        if let Some(tau) = self.tau[side] {
            if t - tau < e {
                return true;
            }
        }
        if side == BUY {
            snap.u > CHECKER_INVENTORY_GUARD_U
        } else {
            snap.u < -CHECKER_INVENTORY_GUARD_U
        }
    }

    fn threatened(&self, snap: &Snap, a: f64, side: usize, t: i64) -> bool {
        let d = snap.f - a;
        let first = if side == SELL {
            d >= self.theta_w as f64
        } else {
            d <= -(self.theta_w as f64)
        };
        let gap = self.dist(snap, side);
        first || gap.is_some_and(|g| g >= self.theta_w as f64 && self.counts(snap, side, t))
    }

    fn need(&self, price: i64) -> i64 {
        if price <= 0 {
            return 1;
        }
        // max(1, ceil(min_notional / price)) with floor division
        (-((-self.min_notional).div_euclid(price))).max(1)
    }

    fn room(snap: &Snap, side: usize) -> i64 {
        if side == BUY {
            snap.room_buy
        } else {
            snap.room_sell
        }
    }

    fn silent_l(&mut self, snap: &Snap) {
        for x in SIDES {
            let st = &self.sides[x];
            if st.retired.is_none()
                && st.live_id.is_none()
                && st.req.is_none()
                && Self::room(snap, x) < self.need(self.join(snap, x))
            {
                self.sides[x].retired = Some(Ret::L);
            }
        }
    }

    // ---- L1 views ----

    fn on_l1(&mut self, ev: &L1Quote) {
        if self.last_l1_ns.is_some_and(|l| ev.time_ns < l) {
            return;
        }
        self.last_l1_ns = Some(ev.time_ns);
        if let Some(prev) = self.raw {
            for (side, old, new) in [
                (BUY, prev.bid_price, ev.bid_price),
                (SELL, prev.ask_price, ev.ask_price),
            ] {
                let Some(old) = old else { continue };
                let retreat = if side == BUY {
                    new.is_none_or(|n| n < old)
                } else {
                    new.is_none_or(|n| n > old)
                };
                let st = &mut self.sides[side];
                if retreat && ev.time_ns >= st.wait_until {
                    st.wait_until = ev.time_ns + self.interval;
                }
            }
        }
        if self.bid_guard.is_none_or(|g| ev.time_ns >= g) {
            self.view_bid = ev.bid_price;
            self.bid_guard = None;
        }
        if self.ask_guard.is_none_or(|g| ev.time_ns >= g) {
            self.view_ask = ev.ask_price;
            self.ask_guard = None;
        }
        self.raw = Some(*ev);
    }

    // ---- execution reports ----

    fn side_of_report(&self, rep: &ExecutionReport) -> Option<usize> {
        let c = &*rep.client_order_id;
        if c.contains("bid") {
            return Some(BUY);
        }
        if c.contains("ask") {
            return Some(SELL);
        }
        for s in SIDES {
            if self.sides[s].live_id == Some(rep.order_id) {
                return Some(s);
            }
        }
        if let Some(link) = rep.replaces_order_id {
            for s in SIDES {
                if self.sides[s].live_id == Some(link) {
                    return Some(s);
                }
            }
        }
        SIDES
            .into_iter()
            .find(|&s| self.sides[s].newest_id.is_some_and(|n| rep.order_id <= n))
    }

    fn gone(st: &mut CSide, t: i64, keep_request: bool) {
        if let Some(l) = st.live_id {
            if st.newest_id.is_none_or(|n| l > n) {
                st.newest_id = Some(l);
            }
        }
        st.live_id = None;
        st.live_price = None;
        if !keep_request {
            st.req = None;
            st.req_price = None;
        }
        st.empty_since = Some(t);
    }

    fn on_report(&mut self, rep: &ExecutionReport) {
        let Some(side) = self.side_of_report(rep) else { return };
        let status = rep.status;
        let t = rep.time_ns;
        {
            let st = &mut self.sides[side];
            if st.live_id.is_some() && Some(rep.order_id) == st.live_id {
                match status {
                    OrderStatus::Filled => {
                        let price = rep.last_filled_price.or(st.live_price);
                        if let Some(p) = price {
                            st.cand = Some((p, t));
                        }
                        let keep = st.req == Some(Req::Submit);
                        Self::gone(st, t, keep);
                    }
                    OrderStatus::Expired => {
                        let keep = st.req == Some(Req::Submit);
                        Self::gone(st, t, keep);
                    }
                    OrderStatus::Canceled => {
                        if matches!(st.req, Some(Req::Amend) | Some(Req::Submit)) {
                            return;
                        }
                        let keep = st.req == Some(Req::Submit);
                        Self::gone(st, t, keep);
                    }
                    OrderStatus::Rejected => {
                        if matches!(st.req, Some(Req::Amend) | Some(Req::Cancel)) {
                            st.req = None;
                        }
                    }
                    OrderStatus::Amended if st.req == Some(Req::Amend) => {
                        st.req = None;
                    }
                    _ => {}
                }
                return;
            }
            if st.newest_id.is_some_and(|n| rep.order_id <= n) {
                return;
            }
        }
        let st_live = self.sides[side].live_id;
        let (req, req_price) = (self.sides[side].req, self.sides[side].req_price);
        let link = rep.replaces_order_id;
        let new_order = (req == Some(Req::Submit) && link.is_none())
            || (req == Some(Req::Amend) && link.is_some() && link == st_live);
        if !new_order {
            return;
        }
        if status == OrderStatus::Rejected && rep.reason == Some(RejectReason::PostOnlyWouldTake) {
            if let Some(price) = req_price {
                if side == BUY {
                    self.view_ask = Some(self.view_ask.map_or(price, |v| v.min(price)));
                    self.ask_guard = Some(t);
                } else {
                    self.view_bid = Some(self.view_bid.map_or(price, |v| v.max(price)));
                    self.bid_guard = Some(t);
                }
            }
        }
        let st = &mut self.sides[side];
        match status {
            OrderStatus::Accepted | OrderStatus::PartiallyFilled => {
                if let Some(l) = st.live_id {
                    if st.newest_id.is_none_or(|n| l > n) {
                        st.newest_id = Some(l);
                    }
                }
                st.live_id = Some(rep.order_id);
                st.live_price = st.req_price;
                st.req = None;
                st.req_price = None;
                st.newest_id = Some(rep.order_id);
                st.empty_since = None;
                st.flagged = false;
            }
            OrderStatus::Filled | OrderStatus::Expired | OrderStatus::Rejected | OrderStatus::Canceled => {
                Self::gone(st, t, false);
                if st.newest_id.is_none_or(|n| rep.order_id > n) {
                    st.newest_id = Some(rep.order_id);
                }
            }
            _ => {}
        }
    }

    // ---- order actions ----

    fn side_of_action(&self, a: &CAct) -> Option<usize> {
        match *a {
            CAct::Submit { side, .. } => Some(side),
            CAct::Amend { order_id, .. } | CAct::Cancel { order_id } => {
                SIDES.into_iter().find(|&s| self.sides[s].live_id == Some(order_id))
            }
        }
    }

    fn on_action(&mut self, t: i64, tag: Tag, action: CAct, snap: Snap) {
        let tag_s = tag.as_str();
        self.observe_anchor(&snap, t, tag_s, tag == Tag::S);
        self.silent_l(&snap);
        let side = self.side_of_action(&action);
        if let Some(s) = side {
            self.acted[s] = true;
        }
        let reason: Option<String> = match side {
            None => Some("an action on an order the stream never showed".into()),
            Some(s) => {
                let mut r = self.judge(tag, &action, s, &snap, t);
                if r.is_none() {
                    if let CAct::Submit { quantity, .. } = action {
                        if matches!(tag, Tag::J | Tag::F | Tag::RReturn | Tag::G) && quantity > Self::room(&snap, s) {
                            r = Some(format!("{tag_s} submits {quantity} lots over the room of the side"));
                        }
                    }
                }
                r
            }
        };
        if tag == Tag::S && (snap.f - snap.a as f64).abs() < self.theta_j as f64 {
            self.false_decl.insert((t, "S"));
        } else if tag == Tag::G && !self.gap_holds(&snap) {
            self.false_decl.insert((t, "G"));
        }
        self.by_tag[tag_index(tag)] += 1;
        if let Some(r) = reason {
            self.flag(t, tag_s, side, &r);
        }
        if let Some(s) = side {
            self.apply(tag, &action, s, &snap, t);
        }
    }

    fn judge(&mut self, tag: Tag, act: &CAct, side: usize, snap: &Snap, t: i64) -> Option<String> {
        self.tau_sync(snap, t);
        let st = self.sides[side].clone();
        let submit = matches!(act, CAct::Submit { .. });
        let amend = matches!(act, CAct::Amend { .. });
        let cancel = matches!(act, CAct::Cancel { .. });
        let price = match *act {
            CAct::Submit { price, .. } => price,
            CAct::Amend { new_price, .. } => new_price,
            CAct::Cancel { .. } => None,
        };
        let empty = st.req == Some(Req::Cancel) || (st.live_id.is_none() && st.req.is_none());
        let waiting = t < st.wait_until;
        let s = |m: &str| Some(m.to_string());
        match tag {
            Tag::J => {
                if !submit {
                    return s("J only places an order");
                }
                if !empty {
                    return s("J on a side that has an order");
                }
                if st.retired.is_some() {
                    return s("J on a withdrawn side");
                }
                if waiting {
                    return s("J inside the retreat wait");
                }
                if self.gap_holds(snap) {
                    return s("J with a gap open and r inside it (the side belongs to rule G)");
                }
                price_reason("J", price, self.join(snap, side))
            }
            Tag::F => self.judge_f(
                &Judged {
                    submit,
                    cancel,
                    empty,
                    waiting,
                    st: &st,
                    side,
                    price,
                },
                snap,
                t,
            ),
            Tag::L => self.judge_l(
                &Judged {
                    submit,
                    cancel,
                    empty,
                    waiting,
                    st: &st,
                    side,
                    price,
                },
                snap,
            ),
            Tag::R => self.judge_r(cancel, &st, side, snap, t),
            Tag::RReturn => {
                if !submit {
                    return s("R-return only places an order");
                }
                if !self.allowed(t) {
                    return s("R-return inside the decision interval");
                }
                if st.retired != Some(Ret::R) {
                    return s("R-return on a side not withdrawn by R");
                }
                if !empty || waiting {
                    return s("R-return on a side with an order or inside the retreat wait");
                }
                if !((snap.f - snap.a as f64).abs() < self.theta_r as f64 || st.s_since) {
                    return s("R-return with |d| not below theta_R and no S since the withdrawal");
                }
                if let Some(g) = self.dist(snap, side) {
                    if g >= self.theta_r as f64 && self.counts(snap, side, t) {
                        return s("R-return with r still too far beyond the own best price");
                    }
                }
                if self.threatened(snap, snap.a as f64, side, t) {
                    return s("R-return although the withdrawal condition still holds");
                }
                let expected = if st.s_since {
                    self.jump(snap, side)
                } else {
                    self.join(snap, side)
                };
                price_reason("R-return", price, expected)
            }
            Tag::S => {
                if !(submit || amend) {
                    return s("S only places or moves an order");
                }
                if !self.allowed(t) {
                    return s("S inside the decision interval");
                }
                if (snap.f - snap.a as f64).abs() < self.theta_j as f64 {
                    return s("S with |d| below theta_J");
                }
                if st.retired.is_some() || waiting {
                    return s("S on a withdrawn side or inside the retreat wait");
                }
                if submit != empty {
                    return s("S with the wrong kind of action for the side");
                }
                price_reason("S", price, self.jump(snap, side))
            }
            Tag::G => {
                if !(submit || amend) {
                    return s("G only places or moves an order");
                }
                if !self.allowed(t) {
                    return s("G inside the decision interval");
                }
                if !self.gap_holds(snap) {
                    return s("G without a gap");
                }
                if st.retired.is_some() || waiting {
                    return s("G on a withdrawn side or inside the retreat wait");
                }
                if submit != empty {
                    return s("G with the wrong kind of action for the side");
                }
                if amend && self.gap_prev && !self.gap_pending[side] {
                    return s("G moves a live order although the onset of the gap was already acted on");
                }
                price_reason("G", price, self.jump(snap, side))
            }
        }
    }

    fn judge_f(&self, j: &Judged, snap: &Snap, t: i64) -> Option<String> {
        let Judged {
            submit,
            empty,
            waiting,
            st,
            side,
            price,
            ..
        } = *j;
        let s = |m: &str| Some(m.to_string());
        if !submit {
            return s("F only places an order");
        }
        if !empty || st.retired.is_some() || waiting {
            return s("F on a side with an order, withdrawn or inside the retreat wait");
        }
        if self.allowed(t) && self.due_sides(snap, t).contains(&side) {
            return s("F replenishes a side that R must withdraw (R goes before F)");
        }
        let Some((cand_price, fill_ns)) = st.cand else {
            return s("F without an exhausted order to follow up");
        };
        let raw = self.raw;
        let Some(raw) = raw.filter(|r| !(r.time_ns < fill_ns || r.time_ns - fill_ns >= self.interval)) else {
            return s("F without a view that postdates the fill within the interval");
        };
        let (best, qty) = if side == BUY {
            (raw.bid_price, raw.bid_qty)
        } else {
            (raw.ask_price, raw.ask_qty)
        };
        if best != Some(cand_price) || qty == 0 {
            return s("F although the level of the fill is gone");
        }
        price_reason("F", price, cand_price)
    }

    fn judge_l(&self, j: &Judged, snap: &Snap) -> Option<String> {
        let Judged {
            submit,
            cancel,
            empty,
            waiting,
            st,
            side,
            price,
        } = *j;
        let s = |m: &str| Some(m.to_string());
        let room = Self::room(snap, side);
        if cancel {
            if st.retired.is_some() {
                return s("L cancel on a withdrawn side");
            }
            let r = st.live_price.unwrap_or_else(|| self.join(snap, side));
            if room >= self.need(r) {
                return s("L cancel although the side has room");
            }
            return None;
        }
        if !submit {
            return s("L only cancels or places an order");
        }
        if st.retired != Some(Ret::L) {
            return s("L return on a side not withdrawn by L");
        }
        if !empty || waiting {
            return s("L return on a side with an order or inside the retreat wait");
        }
        if let Some(p) = price {
            if room < self.need(p) {
                return s("L return without room");
            }
        }
        price_reason("L", price, self.join(snap, side))
    }

    fn judge_r(&self, cancel: bool, st: &CSide, side: usize, snap: &Snap, t: i64) -> Option<String> {
        let s = |m: &str| Some(m.to_string());
        if !cancel {
            return s("R only cancels an order");
        }
        if !self.allowed(t) {
            return s("R inside the decision interval");
        }
        if st.retired.is_some() {
            return s("R on a side already withdrawn");
        }
        let a_eff = snap.a as f64;
        let threatened = [
            self.threatened(snap, a_eff, BUY, t),
            self.threatened(snap, a_eff, SELL, t),
        ];
        if !threatened[side] {
            return s("R with neither condition true");
        }
        let other = opposite(side);
        let other_st = &self.sides[other];
        if other_st.retired == Some(Ret::R) {
            return s("R would leave both sides withdrawn");
        }
        let both = threatened[other] && other_st.retired.is_none();
        if both && side == self.kept_side(snap.r, t) {
            return s("R withdraws the side that r moved towards");
        }
        None
    }

    fn apply(&mut self, tag: Tag, act: &CAct, side: usize, snap: &Snap, t: i64) {
        {
            let st = &mut self.sides[side];
            match *act {
                CAct::Submit { price, .. } => {
                    st.req = Some(Req::Submit);
                    st.req_price = price;
                }
                CAct::Amend { new_price, .. } => {
                    st.req = Some(Req::Amend);
                    st.req_price = new_price;
                }
                CAct::Cancel { .. } => {
                    st.req = Some(Req::Cancel);
                    st.req_price = None;
                }
            }
            st.flagged = false;
        }
        match tag {
            Tag::R => {
                let st = &mut self.sides[side];
                st.retired = Some(Ret::R);
                st.s_since = false;
                self.register(t, snap.r);
            }
            Tag::RReturn => {
                self.sides[side].retired = None;
                self.register(t, snap.r);
            }
            Tag::L => {
                self.sides[side].retired = if matches!(act, CAct::Cancel { .. }) {
                    Some(Ret::L)
                } else {
                    None
                };
            }
            Tag::S => {
                self.mark_s(t);
                self.set_anchor(t, (snap.f + 0.5).floor() as i64);
                self.register(t, snap.r);
            }
            Tag::G => self.register(t, snap.r),
            Tag::F => self.sides[side].cand = None,
            Tag::J => {}
        }
    }

    // ---- evaluation records ----

    fn due_sides(&self, snap: &Snap, t: i64) -> Vec<usize> {
        let s_due = (snap.f - snap.a as f64).abs() >= self.theta_j as f64;
        let a_eff: f64 = if s_due { (snap.f + 0.5).floor() } else { snap.a as f64 };
        let mut due: Vec<usize> = SIDES
            .into_iter()
            .filter(|&x| self.sides[x].retired.is_none() && self.threatened(snap, a_eff, x, t))
            .collect();
        due.retain(|&x| self.sides[opposite(x)].retired != Some(Ret::R));
        if due.len() == 2 {
            let k = self.kept_side(snap.r, t);
            due.retain(|&x| x != k);
        }
        due
    }

    fn required(&self, snap: &Snap, t: i64) -> Vec<usize> {
        self.due_sides(snap, t)
            .into_iter()
            .filter(|&x| self.sides[x].req.is_none())
            .collect()
    }

    fn on_evaluation(&mut self, t: i64, snap: Snap, decisions: &[Tag]) {
        self.tau_sync(&snap, t);
        let has = |d: Tag| decisions.contains(&d);
        self.observe_anchor(&snap, t, "evaluation", has(Tag::S));
        self.resolve_claim(t, decisions, snap.f);
        let declared_s = has(Tag::S);
        if declared_s {
            self.s_decisions += 1;
        }
        let anchor_in_force = self.anchor_before(t).unwrap_or(snap.a);
        let theta_j = self.theta_j as f64;
        let false_s = declared_s && (snap.f - anchor_in_force as f64).abs() < theta_j;
        let false_g = has(Tag::G) && !self.gap_holds(&snap);
        if false_s && !self.false_decl.contains(&(t, "S")) {
            self.flag(t, "S", None, "S declared with |f - a| below theta_J");
        }
        if false_g && !self.false_decl.contains(&(t, "G")) {
            self.flag(t, "G", None, "G declared although the gap condition is false");
        }
        let real: Vec<Tag> = decisions
            .iter()
            .copied()
            .filter(|&d| !((d == Tag::S && false_s) || (d == Tag::G && false_g)))
            .collect();
        if real.contains(&Tag::S) {
            if self.s_marked_t != Some(t) {
                self.mark_s(t);
            }
            self.set_anchor(t, (snap.f + 0.5).floor() as i64);
        }
        self.silent_l(&snap);
        let permitted = self.allowed(t);
        let mut due = self.required(&snap, t);
        if has(Tag::R) {
            for &x in &due {
                let st = &mut self.sides[x];
                if st.live_id.is_none() {
                    st.retired = Some(Ret::R);
                    st.s_since = false;
                    self.acted[x] = true;
                }
            }
            due = self.required(&snap, t);
        }
        if permitted {
            for &x in &due {
                self.omit(1, t, Some(x));
            }
            if (snap.f - snap.a as f64).abs() >= theta_j && !has(Tag::S) {
                self.omit(2, t, None);
            }
        }
        for x in SIDES {
            let st = &mut self.sides[x];
            if st.live_id.is_some() || st.req.is_some() {
                st.flagged = false;
                continue;
            }
            if st.retired.is_some() || st.flagged || t < st.wait_until {
                continue;
            }
            let since = st.empty_since.or(self.t0);
            if since.is_some_and(|s| t - s > self.omission_ns) {
                st.flagged = true;
                self.omit(0, t, Some(x));
            }
        }
        if !real.is_empty() {
            self.register(t, snap.r);
            self.closed_t = Some(t);
        }
        let gap_now = self.gap_holds(&snap);
        if !gap_now {
            self.gap_pending = [false; 2];
        } else if !self.gap_prev {
            self.gap_pending = [true; 2];
        }
        if real.contains(&Tag::G) {
            for x in SIDES {
                let st = &self.sides[x];
                if st.retired.is_none() && t >= st.wait_until && st.req.is_none() {
                    self.acted[x] = true;
                }
            }
        }
        for x in SIDES {
            if self.acted[x] {
                self.gap_pending[x] = false;
            }
        }
        self.acted = [false; 2];
        self.gap_prev = gap_now;
        if !self.false_decl.is_empty() {
            self.false_decl.retain(|m| m.0 > t);
        }
    }
}
