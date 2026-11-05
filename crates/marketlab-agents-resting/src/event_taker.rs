//! The event taker (`event_taker` in the configuration): IOC orders at the threatened touch
//! after an isolated move of the reference perpetual. Modes: `children` (a plan of timed child
//! orders), `block` (one block order) and `conditional` (decision conditioned on measured
//! probabilities).
//!
//! Reports never feed a decision: the inventory and the counters live in [`EtDiag`] (shared
//! handle, read by the host after the run).

use crate::common::*;
use crate::inputs::*;
use anyhow::{bail, Result};
use marketlab_config::EventTakerMode;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use std::cell::{RefCell, RefMut};
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::Arc;

/// Timer id of the periodic step (part of the event format).
pub const STEP_TIMER: &str = "arb_step";
/// Prefix of the timer ids of the child orders of a plan (part of the event format).
pub const CHILD_TIMER: &str = "arb_child_";
const BLOCK_NS: i64 = 600 * SEC_NS;
/// Reasons for not acting on an event, indexed like the `no_action` counters.
pub const NO_ACTION_REASONS: [&str; 5] = [
    "empty",
    "no_prior_view",
    "renewed_touch",
    "plan_active",
    "below_min_notional",
];
/// Additional reasons of the conditional mode.
pub const CONDITIONAL_NO_ACTION_REASONS: [&str; 2] = ["retreat", "improvement"];
const NA_EMPTY: usize = 0;
const NA_NO_PRIOR: usize = 1;
const NA_RENEWED: usize = 2;
const NA_PLAN: usize = 3;
const NA_BELOW: usize = 4;
const NA_RETREAT: usize = 5;
const NA_IMPROVEMENT: usize = 6;
const NA_NAMES: [&str; 7] = [
    "empty",
    "no_prior_view",
    "renewed_touch",
    "plan_active",
    "below_min_notional",
    "retreat",
    "improvement",
];

/// The configuration name of a mode.
pub fn mode_name(m: EventTakerMode) -> &'static str {
    match m {
        EventTakerMode::Children => "children",
        EventTakerMode::Block => "block",
        EventTakerMode::Conditional => "conditional",
    }
}

/// `EventTakerParams` with the files loaded.
#[derive(Clone, Debug)]
pub struct EtParams {
    /// Mode of the agent.
    pub mode: EventTakerMode,
    /// Measured taken-volume table.
    pub inputs: Arc<EventTakerInputs>,
    /// Aggressor notional grid (USDT), `children` only.
    pub sizes_usdt: Option<Arc<Vec<f64>>>,
    /// Symbol of the reference perpetual feed.
    pub feed_symbol: Arc<str>,
    /// `1 / (tick_size * step_size)` as a float (lots x ticks per USDT).
    pub inverse: f64,
    /// Minimum notional in price ticks times lots.
    pub min_notional_ticks: i64,
    /// Conditional-event table (conditional mode).
    pub conditional: Option<Arc<ArbConditional>>,
}

/// One row of `event_taker_events.parquet`.
#[derive(Clone, Debug, PartialEq)]
pub struct EtRow {
    /// Time of the candidate in ns.
    pub ts_ns: i64,
    /// Previous reference price in ticks.
    pub p0: i64,
    /// Current reference price in ticks.
    pub p1: i64,
    /// Whether the candidate is an isolated event (no other candidate in the previous second).
    pub is_event: bool,
    /// Threatened side (`bid` or `ask`).
    pub side: &'static str,
    /// Size class of the move.
    pub mv: &'static str,
    /// Queue bucket of the threatened touch.
    pub bucket: Option<&'static str>,
    /// Outcome (`not_event`, `skipped`, `planned`, ...).
    pub status: &'static str,
    /// Reason when skipped.
    pub reason: Option<&'static str>,
}

/// Counters and records of the run (never read by a decision).
#[derive(Clone, Debug, Default)]
pub struct EtDiag {
    /// Whether the agent runs in conditional mode.
    pub conditional: bool,
    /// One row per candidate.
    pub rows: Vec<EtRow>,
    /// Reference-price candidates seen.
    pub candidates: i64,
    /// Isolated events per side and move class.
    pub events: [[i64; 3]; 2],
    /// Events not acted on, by reason.
    pub no_action: [i64; 7],
    /// Conditional-mode decisions taken.
    pub cond_decisions: i64,
    /// Decisions whose observed response was non-negative.
    pub cond_r_ge_0: i64,
    /// Decisions that depleted the touch.
    pub cond_depleted: i64,
    /// per anchor cell `"side/move/bucket"`: `[decisions, r_obs >= 0, depleted]`.
    pub cond_cells: BTreeMap<String, [i64; 3]>,
    /// Plans started.
    pub plans: i64,
    /// Orders sent.
    pub orders_sent: i64,
    /// Lots requested by the orders sent.
    pub lots_requested: i64,
    /// Lots executed.
    pub lots_executed: i64,
    /// Child orders not sent because the plan had ended.
    pub not_sent_closed: i64,
    /// Rejections by reason.
    pub rejections: BTreeMap<String, i64>,
    /// Net executed inventory in lots.
    pub inventory: i64,
    /// Largest absolute inventory reached.
    pub max_abs_inventory: i64,
    /// Inventory at the end of each 10-minute block.
    pub blocks: Vec<i64>,
    /// client order id -> +1 (buy) / -1 (sell), live orders only.
    pub order_sign: HashMap<Arc<str>, i64>,
}

/// Shared handle of the run records.
pub type EtDiagHandle = Rc<RefCell<EtDiag>>;

/// What the host keeps of an event taker to write its outputs after the run.
#[derive(Clone)]
pub struct EtHandle {
    /// Shared run records.
    pub diag: EtDiagHandle,
    /// Loaded parameters.
    pub params: Arc<EtParams>,
}

#[derive(Clone, Copy, Debug)]
struct Plan {
    side: usize,
    price: i64,
    ended: bool,
}

#[derive(Clone, Copy, Debug)]
struct Pending {
    side: usize,
    mv: usize,
    price: i64,
    q0: i64,
    row: usize,
}

/// The event-taker agent.
#[derive(Clone)]
pub struct EventTaker {
    /// Account handle of the agent.
    pub agent_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Loaded parameters.
    pub params: Arc<EtParams>,
    /// The agent's draw source.
    pub draws: Draws,
    step_timer: Arc<str>,
    conditional: bool,
    t0: i64,
    /// Phase of the periodic step in ns (the first draw).
    pub phi_ns: i64,
    have_l1: bool,
    best: [Option<(i64, i64)>; 2],
    prev_view: Option<[Option<(i64, i64)>; 2]>,
    cur_price: Option<i64>,
    prev_p1: Option<i64>,
    last_cand_ns: Option<i64>,
    plan_end: [i64; 2],
    plans: Vec<Plan>,
    children: HashMap<Arc<str>, (usize, i64)>,
    child_counter: u64,
    counter: u64,
    pending: Option<Pending>,
    /// Shared run records.
    pub diag: EtDiagHandle,
}

impl EventTaker {
    /// Creates the agent after validating the parameters.
    ///
    /// # Errors
    /// Returns an error if the mode needs an input that is missing.
    pub fn new(agent_id: i64, symbol: Arc<str>, draws: Draws, params: Arc<EtParams>) -> Result<Self> {
        if (params.mode == EventTakerMode::Children) != params.sizes_usdt.is_some() {
            bail!("event_taker: aggressor sizes are required with 'children' only");
        }
        if (params.mode == EventTakerMode::Conditional) != params.conditional.is_some() {
            bail!("event_taker: arb_conditional inputs are required with 'conditional' only");
        }
        let conditional = params.mode == EventTakerMode::Conditional;
        let diag = EtDiag {
            conditional,
            ..EtDiag::default()
        };
        Ok(EventTaker {
            agent_id,
            symbol,
            params,
            draws,
            step_timer: Arc::from(STEP_TIMER),
            conditional,
            t0: 0,
            phi_ns: 0,
            have_l1: false,
            best: [None, None],
            prev_view: None,
            cur_price: None,
            prev_p1: None,
            last_cand_ns: None,
            plan_end: [0, 0],
            plans: Vec::new(),
            children: HashMap::new(),
            child_counter: 0,
            counter: 0,
            pending: None,
            diag: Rc::new(RefCell::new(diag)),
        })
    }

    /// The handle the runner keeps for the outputs.
    pub fn handle(&self) -> EtHandle {
        EtHandle {
            diag: self.diag.clone(),
            params: self.params.clone(),
        }
    }

    #[inline]
    fn d(&self) -> RefMut<'_, EtDiag> {
        self.diag.borrow_mut()
    }

    /// Actions at start `t`: the subscriptions and the first step timer. Draws the step phase.
    pub fn start_actions(&mut self, t: i64) -> Vec<Action> {
        self.t0 = t;
        self.phi_ns = self.draws.integers(0, PHASE_RANGE_NS);
        vec![
            Action::Subscribe(Subscribe::new(self.symbol.clone(), MarketDataKind::L1, None)),
            Action::Subscribe(Subscribe::new(
                self.params.feed_symbol.clone(),
                MarketDataKind::ReferenceTrades,
                None,
            )),
            Action::SetTimer {
                timer_id: self.step_timer.clone(),
                delay_ns: self.phi_ns,
            },
        ]
    }

    /// Reacts to a market-data event and returns the resulting actions.
    pub fn handle_market_data(&mut self, event: &MarketEvent) -> Vec<Action> {
        match event {
            MarketEvent::L1(q) => {
                self.best = [q.bid_price.map(|p| (p, q.bid_qty)), q.ask_price.map(|p| (p, q.ask_qty))];
                self.have_l1 = true;
            }
            MarketEvent::Reference(r) if *r.symbol == *self.params.feed_symbol => self.cur_price = Some(r.price),
            _ => {}
        }
        Vec::new()
    }

    /// Runs the periodic step or sends a child order, depending on `timer_id`.
    pub fn handle_timer(&mut self, timer_id: &str, t: i64) -> Vec<Action> {
        if timer_id == STEP_TIMER {
            return self.step(t);
        }
        let Some((plan, qty)) = self.children.remove(timer_id) else {
            return Vec::new();
        };
        self.send_child(plan, qty)
    }

    /// Applies an execution report (inventory and counters only) and returns the resulting actions.
    pub fn handle_report(&mut self, r: &ExecutionReport) -> Vec<Action> {
        let mut d = self.d();
        let sign = d.order_sign.get(&r.client_order_id).copied();
        if r.status == OrderStatus::Rejected {
            let key = r.reason.map_or("unspecified", |x| x.as_str()).to_string();
            *d.rejections.entry(key).or_insert(0) += 1;
        } else if matches!(r.status, OrderStatus::Filled | OrderStatus::PartiallyFilled) && r.last_filled_qty > 0 {
            if let Some(s) = sign {
                d.lots_executed += r.last_filled_qty;
                d.inventory += s * r.last_filled_qty;
                if d.inventory.abs() > d.max_abs_inventory {
                    d.max_abs_inventory = d.inventory.abs();
                }
            }
        }
        if matches!(
            r.status,
            OrderStatus::Filled | OrderStatus::Expired | OrderStatus::Rejected | OrderStatus::Canceled
        ) {
            d.order_sign.remove(&r.client_order_id);
        }
        Vec::new()
    }

    fn order(&mut self, side: usize, price: i64, qty: i64) -> Action {
        self.counter += 1;
        let cid: Arc<str> = Arc::from(format!("arb-{}-{}", self.agent_id, self.counter));
        {
            let mut d = self.d();
            d.order_sign.insert(cid.clone(), if side == ASK { 1 } else { -1 });
            d.orders_sent += 1;
            d.lots_requested += qty;
        }
        Action::Submit(Box::new(SubmitOrder {
            client_order_id: cid,
            symbol: self.symbol.clone(),
            side: if side == ASK { Side::Buy } else { Side::Sell },
            otype: OrderType::Limit,
            quantity: qty,
            price: Some(price),
            stop_price: None,
            time_in_force: Some(TimeInForce::Ioc),
            post_only: false,
            stp_mode: None,
        }))
    }

    fn step(&mut self, t: i64) -> Vec<Action> {
        let mut out = Vec::new();
        {
            let mut d = self.d();
            while t >= self.t0 + (d.blocks.len() as i64 + 1) * BLOCK_NS {
                let inv = d.inventory;
                d.blocks.push(inv);
            }
        }
        if let Some(p) = self.pending.take() {
            self.decide(p, &mut out);
        }
        let p1 = self.cur_price;
        let p0 = self.prev_p1;
        let prev_view = self.prev_view;
        self.prev_view = if self.have_l1 { Some(self.best) } else { None };
        self.prev_p1 = p1;
        if let (Some(p0), Some(p1)) = (p0, p1) {
            if is_candidate(p0, p1) {
                self.candidate(t, p0, p1, prev_view, &mut out);
            }
        }
        let next = self.phi_ns + ((t - self.phi_ns).div_euclid(STEP_NS) + 1) * STEP_NS;
        out.push(Action::SetTimer {
            timer_id: self.step_timer.clone(),
            delay_ns: next - t,
        });
        out
    }

    fn set_row(&self, row: usize, status: &'static str, reason: Option<usize>) {
        let mut d = self.d();
        let r = &mut d.rows[row];
        r.status = status;
        r.reason = reason.map(|x| NA_NAMES[x]);
    }

    fn no_action(&self, row: usize, reason: usize) {
        self.d().no_action[reason] += 1;
        self.set_row(row, "skipped", Some(reason));
    }

    fn candidate(
        &mut self,
        t: i64,
        p0: i64,
        p1: i64,
        prev_view: Option<[Option<(i64, i64)>; 2]>,
        out: &mut Vec<Action>,
    ) {
        let is_event = self.last_cand_ns.is_none_or(|c| c < t - SEC_NS);
        self.last_cand_ns = Some(t);
        let side = if p1 > p0 { ASK } else { BID };
        let mv = move_of(p0, p1);
        let row = {
            let mut d = self.d();
            d.candidates += 1;
            d.rows.push(EtRow {
                ts_ns: t,
                p0,
                p1,
                is_event,
                side: SIDES[side],
                mv: MOVES[mv],
                bucket: None,
                status: "not_event",
                reason: None,
            });
            d.rows.len() - 1
        };
        if !is_event {
            return;
        }
        let view = prev_view.and_then(|v| v[side]);
        {
            let mut d = self.d();
            d.events[side][mv] += 1;
            if let Some(v) = view.filter(|v| v.1 > 0) {
                d.rows[row].bucket = Some(BUCKETS[bucket_of(v.1)]);
            }
        }
        let latest = self.best[side];
        let mut reason: Option<usize> = if t < self.plan_end[side] {
            Some(NA_PLAN)
        } else if prev_view.is_none() {
            Some(NA_NO_PRIOR)
        } else if view.is_none_or(|v| v.1 == 0) {
            Some(NA_EMPTY)
        } else if latest.is_none_or(|l| l.0 != view.unwrap().0) {
            Some(NA_RENEWED)
        } else {
            None
        };
        if reason.is_none() && self.conditional {
            let v = view.unwrap();
            self.set_row(row, "pending", None);
            self.plan_end[side] = t + SEC_NS;
            self.pending = Some(Pending {
                side,
                mv,
                price: v.0,
                q0: v.1,
                row,
            });
            return;
        }
        let mut total = 0i64;
        if reason.is_none() {
            let (p_e, q) = view.unwrap();
            let mt = self.params.inputs.mt_ppm[ev_idx(side, mv, bucket_of(q))];
            total = ((mt as i128 * q as i128 + 500_000).div_euclid(1_000_000)) as i64;
            if (p_e as i128) * (total as i128) < self.params.min_notional_ticks as i128 {
                reason = Some(NA_BELOW);
            }
        }
        if let Some(r) = reason {
            self.no_action(row, r);
            return;
        }
        let price = view.unwrap().0;
        self.set_row(row, "acted", None);
        self.d().plans += 1;
        self.plan_end[side] = t + SEC_NS;
        if self.params.mode == EventTakerMode::Block {
            let a = self.order(side, price, total);
            out.push(a);
            return;
        }
        let sizes = self.split(total, price);
        let mut instants: Vec<i64> = (0..sizes.len())
            .map(|_| (self.draws.random() * 1e9).floor() as i64)
            .collect();
        instants.sort();
        let plan = self.plans.len();
        self.plans.push(Plan {
            side,
            price,
            ended: false,
        });
        for (delta, qty) in instants.into_iter().zip(sizes) {
            if delta == 0 {
                let a = self.order(side, price, qty);
                out.push(a);
            } else {
                self.child_counter += 1;
                let id: Arc<str> = Arc::from(format!("{CHILD_TIMER}{}", self.child_counter));
                self.children.insert(id.clone(), (plan, qty));
                out.push(Action::SetTimer {
                    timer_id: id,
                    delay_ns: delta,
                });
            }
        }
    }

    fn decide(&mut self, p: Pending, out: &mut Vec<Action>) {
        let latest = self.best[p.side];
        let Some((lp, q_now)) = latest.filter(|l| l.0 == p.price) else {
            let better = latest.is_some_and(|l| if p.side == ASK { l.0 < p.price } else { l.0 > p.price });
            self.no_action(p.row, if better { NA_IMPROVEMENT } else { NA_RETREAT });
            return;
        };
        let _ = lp;
        let cond = self.params.conditional.clone().expect("arb_conditional");
        let member = ev_idx(p.side, p.mv, bucket_of(p.q0));
        let cell = cond.cell(member);
        let anchor = ev_key_name(cond.anchor[member]);
        let r_obs = (q_now - p.q0) as f64 / p.q0 as f64;
        // bisect_left(edges, r_obs, 1, K) - 1 with K = len(edges) - 1
        let k = cell.edges.len() - 1;
        let (mut lo, mut hi) = (1usize, k);
        while lo < hi {
            let mid = (lo + hi) / 2;
            if cell.edges[mid] < r_obs {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let bin = lo - 1;
        {
            let mut d = self.d();
            d.cond_decisions += 1;
            let ge = q_now >= p.q0;
            if ge {
                d.cond_r_ge_0 += 1;
            }
            let c = d.cond_cells.entry(anchor.clone()).or_insert([0, 0, 0]);
            c[0] += 1;
            if ge {
                c[1] += 1;
            }
        }
        let qty = if self.draws.random() < cell.p_dep_ppm[bin] as f64 / 1e6 {
            let mut d = self.d();
            d.cond_depleted += 1;
            d.cond_cells.get_mut(&anchor).unwrap()[2] += 1;
            q_now
        } else {
            let tq = draw_grid_value(&cell.t_grids[bin], self.draws.random());
            q_now.min((tq * p.q0 as f64 + 0.5).floor() as i64)
        };
        if (p.price as i128) * (qty as i128) < self.params.min_notional_ticks as i128 {
            self.no_action(p.row, NA_BELOW);
            return;
        }
        self.set_row(p.row, "acted", None);
        self.d().plans += 1;
        let a = self.order(p.side, p.price, qty);
        out.push(a);
    }

    fn split(&mut self, total: i64, price: i64) -> Vec<i64> {
        let grid = self.params.sizes_usdt.clone().expect("aggressor sizes");
        let m = min_lots(self.params.min_notional_ticks, price);
        let inverse = self.params.inverse;
        let mut sizes = Vec::new();
        let mut done = 0i64;
        while done < total {
            let size = m.max((draw_grid_value(&grid, self.draws.random()) * inverse / price as f64).floor() as i64);
            sizes.push(size);
            done += size;
        }
        let last = sizes.len() - 1;
        sizes[last] -= done - total;
        if sizes[last] < m && sizes.len() > 1 {
            let tail = sizes.pop().unwrap();
            *sizes.last_mut().unwrap() += tail;
        }
        sizes
    }

    fn send_child(&mut self, plan: usize, qty: i64) -> Vec<Action> {
        let pl = self.plans[plan];
        if !pl.ended {
            if self.best[pl.side].is_some_and(|l| l.0 == pl.price) {
                return vec![self.order(pl.side, pl.price, qty)];
            }
            self.plans[plan].ended = true;
        }
        self.d().not_sent_closed += 1;
        Vec::new()
    }
}

impl AgentLogic for EventTaker {
    fn on_start(&mut self, t_ns: i64, ctx: &mut Ctx) {
        for a in self.start_actions(t_ns) {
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
