//! Transparent probes: a decorator of the agent factory that wraps every agent in a [`Probe`].
//!
//! A probe forwards every callback to the agent it wraps and re-emits the same actions in the same
//! order, so a world with probes produces the same event log, bit for bit, as one without. What it adds
//! is measurement (the real inbound and outbound latencies of the agent, counts of what it emitted) and
//! a control point reached through a reserved timer.
//!
//! # Why it is transparent
//! * The agent runs with a private action buffer through a context that carries the same host view
//!   (latency profiles and subscriptions) as the kernel's, the pattern the reference model already uses
//!   for its own wrapper (`marketlab-c99h1/src/stale_cancel.rs:382-394`). The kernel only sees the final
//!   action vector of a callback, so the same actions in the same order give the same latency draws.
//! * `on_market_data` is forwarded as such, never split into `on_l1` / `on_trade`: the wrapped agent may
//!   override it.
//! * The probe never adds, drops or reorders an action, and arms no timer of its own.
//! * [`ProbeFactory`] must be the OUTERMOST decorator (`ProbeFactory(ExtFactory(RegistryFactory))`): a
//!   sidecar behaviour that replaces an agent never goes through the inner factory's `build`. It forwards
//!   every method of [`AgentFactory`]; dropping `extra_reference_feed` alone would leave some groups
//!   without their reference sampler.
//!
//! # Control channel
//! A timer whose id starts with [`CONTROL_PREFIX`] is addressed to the probe: it is consumed and never
//! forwarded to the agent. The host arms it from outside with `Kernel::schedule_external`, so the control
//! message lives in the kernel's queue: it is cloned with the world and replayed from the action log,
//! and no state is shared between worlds. The probe records every command it receives and implements
//! three of them (the exact timer id after the prefix; anything else is only recorded):
//!
//! * [`CMD_FREEZE`]: the probe cancels every order of the agent resting in the book and holds the
//!   agent's logic: every callback (market data, execution reports, timers) is queued instead of being
//!   forwarded. A report that reveals a live order the probe has not withdrawn yet (a submission or a
//!   cancel-and-replace that was in flight) makes the probe cancel that order too.
//! * [`CMD_RESUME`]: the probe hands the queue to the agent, in order, within the resume callback, and
//!   the agent quotes again on its own. Two adjustments keep a market maker coherent (see below).
//! * [`CMD_RETIRE`]: like a freeze that never ends: the orders are cancelled and every later callback
//!   is dropped.
//!
//! # Why the replay is adjusted
//! A market maker tracks each quoted side with a request/report state machine
//! (`marketlab-agents-mm/src/quote_side.rs`). A `Canceled` report that arrives while an amend of the
//! same order is in flight is ignored there, because a cancel-and-replace of the exchange reports the
//! cancel of the old order before the new one; an unsolicited cancel would leave that side waiting for
//! the answer to an amend that the exchange rejects to nobody, and the side would never quote again.
//! So:
//!
//! 1. every `Canceled` report of an order the probe withdrew is delivered as `Expired`, the native
//!    path of a self-trade expiry, which retires the side whatever request is in flight
//!    (`quote_side.rs:99-107`); these forced terminals are delivered after the rest of the queue, so
//!    that the agent re-quotes from the freshest state it was sent;
//! 2. a cancel or amend the agent emits for an order the probe withdrew is swallowed: the exchange
//!    would only reject it. Its answer is the forced terminal of point 1.
//!
//! Both rules only touch orders the probe withdrew, so a world in which no withdrawal command arrives
//! is unchanged, bit for bit. [`CMD_FREEZE_RAW`] is a freeze without them, kept to measure what they
//! fix.
//!
//! # Statistics and clones
//! The statistics of a probe live in a [`ProbeCell`] shared with the host. Cloning a probe (which
//! `Kernel::clone` does) gives the clone a cell of its own, holding a copy of the statistics, and leaves
//! it in the original cell for the host to collect ([`ProbeCell::take_clone`]): the worlds of a fork
//! never write into the same statistics.

use marketlab_agents::AgentEnv;
use marketlab_config::{CustomAgentTypes, ResolvedGroup};
use marketlab_core::kernel::{Action, AgentLogic, Ctx, DynAgent, Kernel, MarketEvent, ReferenceFeed};
use marketlab_core::types::{ExecutionReport, OrderStatus, Side};
use marketlab_host::{AgentFactory, BuildEnv};
use serde_json::{Map, Value};
use std::any::Any;
use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

/// Prefix of the timer ids addressed to the probe instead of the agent it wraps. It starts with a
/// control character, which no agent uses in a timer id.
pub const CONTROL_PREFIX: &str = "\u{1}mlive:";

/// Control command: withdraw the agent's orders and hold its logic (see the module documentation).
pub const CMD_FREEZE: &str = "freeze";
/// Control command: hand the held callbacks to the agent and let it quote again.
pub const CMD_RESUME: &str = "resume";
/// Control command: withdraw the agent's orders and drop every later callback.
pub const CMD_RETIRE: &str = "retire";
/// Diagnostic control command: a [`CMD_FREEZE`] without the two adjustments of the replay (reports are
/// delivered as they came and nothing the agent emits is swallowed), to measure what they fix.
pub const CMD_FREEZE_RAW: &str = "freeze-raw";

/// Number of bins of a [`LatencyHist`].
pub const HIST_BINS: usize = 96;

/// Upper bound on the submissions a probe remembers while it waits for their first report.
const MAX_PENDING: usize = 65_536;

/// Histogram of latencies with two bins per octave: bin 0 holds 0 ns, and bin `b >= 1` holds the
/// latencies in `[2^((b-1)/2), 2^(b/2))` ns (to the integer nanosecond). The last bin also takes
/// everything beyond its range (about 2^47 ns).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LatencyHist {
    /// Number of samples per bin.
    pub counts: [u64; HIST_BINS],
    /// Number of samples.
    pub n: u64,
    /// Sum of the samples in nanoseconds.
    pub sum_ns: u128,
    /// Smallest sample (`i64::MAX` when empty).
    pub min_ns: i64,
    /// Largest sample (`i64::MIN` when empty).
    pub max_ns: i64,
}

impl Default for LatencyHist {
    fn default() -> Self {
        LatencyHist {
            counts: [0; HIST_BINS],
            n: 0,
            sum_ns: 0,
            min_ns: i64::MAX,
            max_ns: i64::MIN,
        }
    }
}

impl LatencyHist {
    /// Bin of a latency (negative values count as 0).
    pub fn bin_of(ns: i64) -> usize {
        if ns <= 0 {
            return 0;
        }
        let v = ns as u64;
        let octave = 63 - v.leading_zeros() as usize; // floor(log2 v)
                                                      // second half of the octave when v >= 2^octave * sqrt(2), compared exactly: v^2 >= 2^(2*octave+1)
        let upper = (v as u128) * (v as u128) >= 1u128 << (2 * octave + 1);
        (1 + 2 * octave + usize::from(upper)).min(HIST_BINS - 1)
    }

    /// Lower edge of a bin in nanoseconds (`2^((b-1)/2)`, 0 for bin 0).
    pub fn bin_floor_ns(bin: usize) -> f64 {
        if bin == 0 {
            0.0
        } else {
            2f64.powf((bin - 1) as f64 / 2.0)
        }
    }

    /// Adds one sample.
    #[inline]
    pub fn record(&mut self, ns: i64) {
        let ns = ns.max(0);
        self.counts[Self::bin_of(ns)] += 1;
        self.n += 1;
        self.sum_ns += ns as u128;
        self.min_ns = self.min_ns.min(ns);
        self.max_ns = self.max_ns.max(ns);
    }

    /// Adds every sample of `other`.
    pub fn merge(&mut self, other: &LatencyHist) {
        for (a, b) in self.counts.iter_mut().zip(&other.counts) {
            *a += b;
        }
        self.n += other.n;
        self.sum_ns += other.sum_ns;
        self.min_ns = self.min_ns.min(other.min_ns);
        self.max_ns = self.max_ns.max(other.max_ns);
    }

    /// Mean in nanoseconds (`None` when empty).
    pub fn mean_ns(&self) -> Option<f64> {
        (self.n > 0).then(|| self.sum_ns as f64 / self.n as f64)
    }

    /// Approximate quantile `q` in `[0, 1]`: the bin that holds it is located exactly and the value is
    /// interpolated geometrically inside the bin, then clamped to the observed range (`None` when
    /// empty). The error is bounded by the width of a bin (a factor of about 1.41).
    pub fn quantile_ns(&self, q: f64) -> Option<f64> {
        if self.n == 0 {
            return None;
        }
        let rank = q.clamp(0.0, 1.0) * (self.n - 1) as f64;
        let mut seen = 0u64;
        for (b, &c) in self.counts.iter().enumerate() {
            if c > 0 && rank < (seen + c) as f64 {
                let value = if b == 0 {
                    0.0
                } else {
                    let (lo, hi) = (Self::bin_floor_ns(b), Self::bin_floor_ns(b + 1));
                    let inside = (rank - seen as f64 + 0.5) / c as f64;
                    lo * (hi / lo).powf(inside)
                };
                return Some(value.clamp(self.min_ns as f64, self.max_ns as f64));
            }
            seen += c;
        }
        Some(self.max_ns as f64)
    }
}

/// What a probe measured about one agent.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProbeStats {
    /// Inbound latency (agent to exchange): from the callback in which an order was emitted to the
    /// exchange time of the first report about it. An order that crosses gets no acknowledgement, so
    /// its first report is the fill.
    pub inbound: LatencyHist,
    /// Outbound latency of the agent's execution reports: delivery instant minus exchange time.
    pub outbound_reports: LatencyHist,
    /// Outbound latency of the public market data delivered to the agent (trades, L1 and L2). For a
    /// conflated L1 quote this includes the time the quote was held.
    pub outbound_market: LatencyHist,
    /// Outbound latency of the reference (perpetual) prints delivered to the agent.
    pub outbound_reference: LatencyHist,
    /// Callbacks forwarded to the agent.
    pub callbacks: u64,
    /// Orders submitted.
    pub submits: u64,
    /// Cancel requests.
    pub cancels: u64,
    /// Amend requests.
    pub amends: u64,
    /// Timers armed.
    pub timers: u64,
    /// Subscriptions requested.
    pub subscriptions: u64,
    /// Control timers consumed by the probe.
    pub controls: u64,
    /// Instant and command (the timer id without [`CONTROL_PREFIX`]) of the last control timer.
    pub last_control: Option<(i64, String)>,
}

/// Whether a probe forwards the callbacks of its agent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HoldState {
    /// Every callback is forwarded (the normal state).
    #[default]
    Active,
    /// Withdrawn and held: callbacks are queued until [`CMD_RESUME`].
    Frozen,
    /// Withdrawn for good: callbacks are dropped.
    Retired,
}

/// What a probe did for the liquidity withdrawal (see the module documentation).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WithdrawalStats {
    /// Current state.
    pub state: HoldState,
    /// Freezes applied.
    pub freezes: u64,
    /// Resumes applied.
    pub resumes: u64,
    /// Retirements applied.
    pub retires: u64,
    /// Withdrawal commands that did not apply in the current state (a freeze while frozen, a resume
    /// while active, ...).
    pub ignored_commands: u64,
    /// Cancels emitted by the probe for orders of the agent.
    pub cancels_sent: u64,
    /// Callbacks queued while frozen.
    pub held: u64,
    /// Callbacks dropped (while retired, or the queue of a freeze turned into a retirement).
    pub dropped_callbacks: u64,
    /// Queued callbacks handed to the agent at a resume, forced terminals included.
    pub replayed: u64,
    /// `Canceled` reports of withdrawn orders delivered as `Expired`.
    pub forced_terminals: u64,
    /// Cancels and amends of the agent for withdrawn orders, swallowed.
    pub dropped_actions: u64,
    /// Actions the agent emitted in the callback of its last resume.
    pub last_resume_actions: u64,
    /// Largest number of callbacks held at once.
    pub max_held: u64,
    /// Instant of the last freeze or retirement.
    pub last_freeze_ns: Option<i64>,
    /// Instant of the last resume.
    pub last_resume_ns: Option<i64>,
    /// Withdrawn orders whose terminal report has not reached the probe yet.
    pub outstanding: u64,
}

/// A callback held while the agent is frozen.
#[derive(Clone, Debug)]
enum Held {
    Market(MarketEvent),
    Report(ExecutionReport),
    Timer(Arc<str>, i64),
}

/// The withdrawal state of a probe.
#[derive(Clone, Debug, Default)]
struct Hold {
    state: HoldState,
    /// Callbacks held, in arrival order.
    queue: Vec<Held>,
    /// Forced terminals (already turned into `Expired`), in arrival order.
    forced: Vec<ExecutionReport>,
    /// Orders the probe cancelled whose terminal report has not arrived.
    withdrawn: BTreeSet<i64>,
    /// The last freeze was a [`CMD_FREEZE_RAW`].
    raw: bool,
    /// Withdrawn orders whose terminal report arrived while frozen; they leave `withdrawn` once the
    /// agent has been handed that report, at the resume.
    terminated: Vec<i64>,
}

/// The statistics of one probe, shared between the probe (which writes) and the host (which reads).
#[derive(Default)]
pub struct ProbeCell {
    stats: RefCell<ProbeStats>,
    withdrawal: RefCell<WithdrawalStats>,
    /// The cell of the most recent clone of the probe, until the host takes it.
    last_clone: RefCell<Option<ProbeHandle>>,
}

/// Shared handle to a [`ProbeCell`].
pub type ProbeHandle = Rc<ProbeCell>;

impl ProbeCell {
    /// A copy of the statistics so far. A copy, not a borrow: a borrow held while the world advances
    /// would make the probe's next write panic.
    pub fn stats(&self) -> ProbeStats {
        self.stats.borrow().clone()
    }

    /// A copy of what the probe did for the liquidity withdrawal so far.
    pub fn withdrawal(&self) -> WithdrawalStats {
        self.withdrawal.borrow().clone()
    }

    /// Takes the cell of the most recent clone of the probe (see the module documentation). `None` if
    /// the probe was not cloned since the last call.
    pub fn take_clone(&self) -> Option<ProbeHandle> {
        self.last_clone.borrow_mut().take()
    }
}

/// The cells of the probes a [`ProbeFactory`] built, indexed by agent id.
#[derive(Clone, Default)]
pub struct ProbeBoard {
    cells: Rc<RefCell<Vec<ProbeHandle>>>,
}

impl ProbeBoard {
    /// The cells in agent-id order.
    pub fn handles(&self) -> Vec<ProbeHandle> {
        self.cells.borrow().clone()
    }

    /// Number of probes built.
    pub fn len(&self) -> usize {
        self.cells.borrow().len()
    }

    /// Whether no probe was built yet.
    pub fn is_empty(&self) -> bool {
        self.cells.borrow().is_empty()
    }
}

/// An agent wrapped for measurement and control. See the module documentation.
pub struct Probe {
    inner: Box<dyn DynAgent>,
    /// Private action buffer of the wrapped agent (kept to reuse its allocation).
    buf: Vec<Action>,
    /// Emission instant of the submissions whose first report has not arrived, by client order id.
    pending: HashMap<Arc<str>, i64>,
    /// Withdrawal state (see the module documentation).
    hold: Hold,
    cell: ProbeHandle,
}

impl Probe {
    /// Wraps `inner`. The statistics are read through [`Probe::cell`].
    pub fn new(inner: Box<dyn DynAgent>) -> Self {
        Probe {
            inner,
            buf: Vec::new(),
            pending: HashMap::new(),
            hold: Hold::default(),
            cell: ProbeHandle::default(),
        }
    }

    /// The cell holding the statistics of this probe.
    pub fn cell(&self) -> ProbeHandle {
        self.cell.clone()
    }

    /// Runs `f` on the wrapped agent with a private action buffer and the kernel's host view, then
    /// re-emits what it pushed, in order.
    // Pattern of marketlab-c99h1/src/stale_cancel.rs:382-394 (`run_inner`).
    fn forward(&mut self, ctx: &mut Ctx, f: impl FnOnce(&mut dyn DynAgent, &mut Ctx)) {
        let mut buf = std::mem::take(&mut self.buf);
        buf.clear();
        Self::run_inner(&mut *self.inner, ctx, &mut buf, f);
        self.emit(ctx, buf, 1);
    }

    /// Runs `f` on `inner` with `buf` as its action buffer and the kernel's host view.
    fn run_inner(
        inner: &mut dyn DynAgent,
        ctx: &Ctx,
        buf: &mut Vec<Action>,
        f: impl FnOnce(&mut dyn DynAgent, &mut Ctx),
    ) {
        let mut ictx = Ctx::new(ctx.agent_id, ctx.now_ns, ctx.symbol, ctx.exchange, buf).with_host_view(
            ctx.latency(),
            ctx.reference_latency(),
            ctx.subscriptions(),
        );
        f(inner, &mut ictx);
    }

    /// Counts what the agent pushed into `buf` during `callbacks` callbacks and re-emits it, in order,
    /// leaving out the cancels and amends of withdrawn orders. Returns the number of actions emitted.
    fn emit(&mut self, ctx: &mut Ctx, mut buf: Vec<Action>, callbacks: u64) -> u64 {
        if !self.hold.withdrawn.is_empty() && !self.hold.raw {
            let withdrawn = &self.hold.withdrawn;
            let before = buf.len();
            buf.retain(|a| match a {
                Action::Cancel { order_id, .. } | Action::Amend { order_id, .. } => !withdrawn.contains(order_id),
                _ => true,
            });
            let dropped = (before - buf.len()) as u64;
            if dropped > 0 {
                self.cell.withdrawal.borrow_mut().dropped_actions += dropped;
            }
        }
        let emitted = buf.len() as u64;
        {
            let mut stats = self.cell.stats.borrow_mut();
            stats.callbacks += callbacks;
            for a in &buf {
                match a {
                    Action::Submit(order) => {
                        stats.submits += 1;
                        if self.pending.len() >= MAX_PENDING {
                            self.pending.clear();
                        }
                        self.pending.insert(order.client_order_id.clone(), ctx.now_ns);
                    }
                    Action::Cancel { .. } => stats.cancels += 1,
                    Action::Amend { .. } => stats.amends += 1,
                    Action::SetTimer { .. } => stats.timers += 1,
                    Action::Subscribe(_) => stats.subscriptions += 1,
                }
            }
        }
        for a in buf.drain(..) {
            ctx.push(a);
        }
        self.buf = buf;
        emitted
    }

    /// A control timer: recorded and consumed. Only the withdrawal commands emit anything (the
    /// cancels of a withdrawal, or what the agent answers to its held callbacks at a resume).
    fn on_control(&mut self, command: &str, t_ns: i64, ctx: &mut Ctx) {
        {
            let mut stats = self.cell.stats.borrow_mut();
            stats.controls += 1;
            stats.last_control = Some((t_ns, command.to_string()));
        }
        let state = self.hold.state;
        match (command, state) {
            (CMD_FREEZE | CMD_FREEZE_RAW, HoldState::Active) => {
                self.hold.state = HoldState::Frozen;
                self.hold.raw = command == CMD_FREEZE_RAW;
                {
                    let mut w = self.cell.withdrawal.borrow_mut();
                    w.freezes += 1;
                    w.last_freeze_ns = Some(t_ns);
                }
                self.withdraw_resting(ctx);
            }
            (CMD_RETIRE, HoldState::Active | HoldState::Frozen) => {
                let dropped = (self.hold.queue.len() + self.hold.forced.len()) as u64;
                self.hold.queue.clear();
                self.hold.forced.clear();
                for id in std::mem::take(&mut self.hold.terminated) {
                    self.hold.withdrawn.remove(&id);
                }
                self.hold.state = HoldState::Retired;
                {
                    let mut w = self.cell.withdrawal.borrow_mut();
                    w.retires += 1;
                    w.dropped_callbacks += dropped;
                    if state == HoldState::Active {
                        w.last_freeze_ns = Some(t_ns);
                    }
                }
                self.withdraw_resting(ctx);
            }
            (CMD_RESUME, HoldState::Frozen) => self.resume(t_ns, ctx),
            (CMD_FREEZE | CMD_FREEZE_RAW | CMD_RETIRE | CMD_RESUME, _) => {
                self.cell.withdrawal.borrow_mut().ignored_commands += 1
            }
            _ => {}
        }
        self.sync_withdrawal_state();
    }

    /// Copies the state and the number of outstanding withdrawn orders into the statistics.
    fn sync_withdrawal_state(&self) {
        let mut w = self.cell.withdrawal.borrow_mut();
        w.state = self.hold.state;
        w.outstanding = self.hold.withdrawn.len() as u64;
        w.max_held = w.max_held.max((self.hold.queue.len() + self.hold.forced.len()) as u64);
    }

    /// Cancels every order of the agent resting in the book that the probe has not withdrawn yet, in
    /// order id order.
    fn withdraw_resting(&mut self, ctx: &mut Ctx) {
        let book = ctx.exchange.book();
        let mut own: Vec<i64> = Vec::new();
        for (side, levels) in [(Side::Buy, book.bid_levels()), (Side::Sell, book.ask_levels())] {
            for level in levels {
                own.extend(
                    book.level_orders(side, level.price)
                        .iter()
                        .filter(|o| o.agent_id == ctx.agent_id)
                        .map(|o| o.order_id),
                );
            }
        }
        own.sort_unstable();
        for order_id in own {
            self.withdraw(order_id, ctx);
        }
    }

    /// Cancels one order of the agent, unless it was already withdrawn.
    fn withdraw(&mut self, order_id: i64, ctx: &mut Ctx) {
        if self.hold.withdrawn.insert(order_id) {
            ctx.push(Action::Cancel {
                symbol: ctx.symbol.clone(),
                order_id,
            });
            self.cell.withdrawal.borrow_mut().cancels_sent += 1;
        }
    }

    /// Hands the held callbacks to the agent in one callback: the queue in arrival order, then the
    /// forced terminals.
    fn resume(&mut self, t_ns: i64, ctx: &mut Ctx) {
        self.hold.state = HoldState::Active;
        let queue = std::mem::take(&mut self.hold.queue);
        let forced = std::mem::take(&mut self.hold.forced);
        let n = (queue.len() + forced.len()) as u64;
        let mut buf = std::mem::take(&mut self.buf);
        buf.clear();
        let inner = &mut *self.inner;
        for held in &queue {
            match held {
                Held::Market(event) => Self::run_inner(inner, ctx, &mut buf, |a, c| a.on_market_data(event, c)),
                Held::Report(report) => Self::run_inner(inner, ctx, &mut buf, |a, c| a.on_execution_report(report, c)),
                Held::Timer(id, t) => Self::run_inner(inner, ctx, &mut buf, |a, c| a.on_timer(id, *t, c)),
            }
        }
        for report in &forced {
            Self::run_inner(inner, ctx, &mut buf, |a, c| a.on_execution_report(report, c));
        }
        let emitted = self.emit(ctx, buf, n);
        for id in std::mem::take(&mut self.hold.terminated) {
            self.hold.withdrawn.remove(&id);
        }
        let mut w = self.cell.withdrawal.borrow_mut();
        w.resumes += 1;
        w.last_resume_ns = Some(t_ns);
        w.replayed += n;
        w.last_resume_actions = emitted;
    }

    /// Holds or drops a callback of a withdrawn agent.
    fn hold(&mut self, held: Held) {
        match self.hold.state {
            HoldState::Frozen => {
                self.hold.queue.push(held);
                self.cell.withdrawal.borrow_mut().held += 1;
            }
            HoldState::Retired => self.cell.withdrawal.borrow_mut().dropped_callbacks += 1,
            HoldState::Active => unreachable!("an active probe forwards its callbacks"),
        }
        self.sync_withdrawal_state();
    }
}

impl Clone for Probe {
    /// The clone gets a cell of its own with a copy of the statistics; the new cell is left in the
    /// original one for the host ([`ProbeCell::take_clone`]).
    fn clone(&self) -> Self {
        let cell: ProbeHandle = Rc::new(ProbeCell {
            stats: RefCell::new(self.cell.stats.borrow().clone()),
            withdrawal: RefCell::new(self.cell.withdrawal.borrow().clone()),
            last_clone: RefCell::new(None),
        });
        *self.cell.last_clone.borrow_mut() = Some(cell.clone());
        Probe {
            inner: self.inner.clone(),
            buf: Vec::new(),
            pending: self.pending.clone(),
            hold: self.hold.clone(),
            cell,
        }
    }
}

impl AgentLogic for Probe {
    fn on_start(&mut self, t_ns: i64, ctx: &mut Ctx) {
        self.forward(ctx, |inner, ictx| inner.on_start(t_ns, ictx));
    }

    fn on_timer(&mut self, timer_id: &str, t_ns: i64, ctx: &mut Ctx) {
        if let Some(command) = timer_id.strip_prefix(CONTROL_PREFIX) {
            self.on_control(command, t_ns, ctx);
            return;
        }
        if self.hold.state != HoldState::Active {
            self.hold(Held::Timer(Arc::from(timer_id), t_ns));
            return;
        }
        self.forward(ctx, |inner, ictx| inner.on_timer(timer_id, t_ns, ictx));
    }

    fn on_market_data(&mut self, event: &MarketEvent, ctx: &mut Ctx) {
        {
            let mut stats = self.cell.stats.borrow_mut();
            match event {
                MarketEvent::Trade(t) => stats.outbound_market.record(ctx.now_ns - t.time_ns),
                MarketEvent::L1(q) => stats.outbound_market.record(ctx.now_ns - q.time_ns),
                MarketEvent::L2(d) => stats.outbound_market.record(ctx.now_ns - d.time_ns),
                MarketEvent::Reference(r) => stats.outbound_reference.record(ctx.now_ns - r.time_ns),
            }
        }
        if self.hold.state != HoldState::Active {
            self.hold(Held::Market(event.clone()));
            return;
        }
        self.forward(ctx, |inner, ictx| inner.on_market_data(event, ictx));
    }

    fn on_execution_report(&mut self, report: &ExecutionReport, ctx: &mut Ctx) {
        {
            let mut stats = self.cell.stats.borrow_mut();
            stats.outbound_reports.record(ctx.now_ns - report.time_ns);
            if let Some(emitted_ns) = self.pending.remove(&*report.client_order_id) {
                stats.inbound.record(report.time_ns - emitted_ns);
            }
        }
        // Fast path: nothing withdrawn and nothing held, the probe is transparent.
        if self.hold.state == HoldState::Active && self.hold.withdrawn.is_empty() {
            self.forward(ctx, |inner, ictx| inner.on_execution_report(report, ictx));
            return;
        }
        let id = report.order_id;
        let mut forced = None;
        if self.hold.withdrawn.contains(&id) {
            let terminal = matches!(
                report.status,
                OrderStatus::Canceled | OrderStatus::Filled | OrderStatus::Expired
            );
            if report.status == OrderStatus::Canceled && !self.hold.raw {
                let mut expired = report.clone();
                expired.status = OrderStatus::Expired;
                forced = Some(expired);
            }
            if terminal {
                if self.hold.state == HoldState::Frozen {
                    // the agent learns about it at the resume: until then (and during the replay) its
                    // cancels and amends of this order must still be swallowed
                    self.hold.terminated.push(id);
                } else {
                    self.hold.withdrawn.remove(&id);
                }
            }
        } else if self.hold.state != HoldState::Active
            && matches!(
                report.status,
                OrderStatus::Accepted | OrderStatus::PartiallyFilled | OrderStatus::Amended
            )
            && ctx
                .exchange
                .book()
                .get_order(id)
                .is_some_and(|o| o.agent_id == ctx.agent_id)
        {
            // a submission or a replacement that was in flight when the agent was withdrawn
            self.withdraw(id, ctx);
        }
        match (self.hold.state, forced) {
            (HoldState::Active, None) => {
                self.forward(ctx, |inner, ictx| inner.on_execution_report(report, ictx));
                self.sync_withdrawal_state();
            }
            (HoldState::Active, Some(expired)) => {
                self.cell.withdrawal.borrow_mut().forced_terminals += 1;
                self.forward(ctx, |inner, ictx| inner.on_execution_report(&expired, ictx));
                self.sync_withdrawal_state();
            }
            (HoldState::Frozen, Some(expired)) => {
                self.cell.withdrawal.borrow_mut().forced_terminals += 1;
                self.hold.forced.push(expired);
                self.cell.withdrawal.borrow_mut().held += 1;
                self.sync_withdrawal_state();
            }
            (_, _) => self.hold(Held::Report(report.clone())),
        }
    }
}

/// [`AgentFactory`] over another one that wraps every agent it builds in a [`Probe`]. It must be the
/// outermost decorator of the factory handed to the runner (see the module documentation).
pub struct ProbeFactory {
    inner: Box<dyn AgentFactory>,
    board: ProbeBoard,
}

impl ProbeFactory {
    /// Decorates `inner`.
    pub fn new(inner: Box<dyn AgentFactory>) -> Self {
        ProbeFactory {
            inner,
            board: ProbeBoard::default(),
        }
    }

    /// The cells of the probes built so far (a shared view: it fills as the population is built).
    pub fn board(&self) -> ProbeBoard {
        self.board.clone()
    }
}

impl AgentFactory for ProbeFactory {
    fn custom_agent_types(&self) -> Option<&dyn CustomAgentTypes> {
        self.inner.custom_agent_types()
    }

    fn shared_process(&mut self, env: &BuildEnv) -> anyhow::Result<Option<Rc<dyn Any>>> {
        self.inner.shared_process(env)
    }

    fn build(
        &mut self,
        group: &ResolvedGroup,
        replica: u64,
        agent_id: i64,
        env: &BuildEnv,
    ) -> anyhow::Result<Box<dyn DynAgent>> {
        let probe = Probe::new(self.inner.build(group, replica, agent_id, env)?);
        let mut cells = self.board.cells.borrow_mut();
        if agent_id != cells.len() as i64 {
            anyhow::bail!(
                "probe factory: agent {agent_id} built out of order (expected {})",
                cells.len()
            );
        }
        cells.push(probe.cell());
        Ok(Box::new(probe))
    }

    fn agent_env(&self) -> Option<Rc<AgentEnv>> {
        self.inner.agent_env()
    }

    fn extra_reference_feed(&self, group: &ResolvedGroup) -> Option<String> {
        self.inner.extra_reference_feed(group)
    }

    fn reference_feeds(&mut self, env: &BuildEnv) -> anyhow::Result<Vec<ReferenceFeed>> {
        self.inner.reference_feeds(env)
    }

    fn manifest_extra(&mut self, kernel: &Kernel, env: &BuildEnv) -> anyhow::Result<Map<String, Value>> {
        self.inner.manifest_extra(kernel, env)
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, kernel: &Kernel, env: &BuildEnv) -> anyhow::Result<()> {
        self.inner.write_extra_outputs(run_dir, kernel, env)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
    use marketlab_core::kernel::ScriptedAgent;
    use marketlab_core::types::StpMode;

    fn exchange() -> SimulatedExchange {
        let params = SymbolParams {
            symbol: "BTCUSDT".into(),
            base_asset: "BTC".into(),
            quote_asset: "USDT".into(),
            base_units_per_lot: 1000,
            quote_units_per_notional: 10,
            min_notional_native: 50_000_000,
        };
        SimulatedExchange::new(
            params,
            FeeSchedule::from_bps(10, 10).unwrap(),
            HashMap::new(),
            StpMode::ExpireMaker,
        )
    }

    fn timer(id: &str) -> Action {
        Action::SetTimer {
            timer_id: id.into(),
            delay_ns: 5,
        }
    }

    #[test]
    fn histogram_bins_are_half_octaves() {
        assert_eq!(LatencyHist::bin_of(-3), 0);
        assert_eq!(LatencyHist::bin_of(0), 0);
        assert_eq!(LatencyHist::bin_of(1), 1);
        assert_eq!(LatencyHist::bin_of(2), 3);
        assert_eq!(LatencyHist::bin_of(3), 4); // 3 >= 2 * sqrt(2)
        assert_eq!(LatencyHist::bin_of(1_000), LatencyHist::bin_of(1_023));
        assert_eq!(LatencyHist::bin_of(1_024), LatencyHist::bin_of(1_000) + 1);
        assert_eq!(LatencyHist::bin_of(i64::MAX), HIST_BINS - 1);
        let mut h = LatencyHist::default();
        assert_eq!(h.quantile_ns(0.5), None);
        for ns in [100, 200, 200, 400, 100_000] {
            h.record(ns);
        }
        assert_eq!((h.n, h.min_ns, h.max_ns), (5, 100, 100_000));
        assert_eq!(h.mean_ns(), Some(20_180.0));
        let median = h.quantile_ns(0.5).unwrap();
        assert!((181.0..256.0).contains(&median), "median {median}");
        assert_eq!(h.quantile_ns(1.0), Some(100_000.0));
    }

    #[test]
    fn callbacks_are_forwarded_with_the_same_actions_in_order() {
        let script = vec![vec![timer("a"), timer("b")], vec![timer("c")]];
        let mut probe = Probe::new(Box::new(ScriptedAgent::new(script)));
        let cell = probe.cell();
        let (ex, symbol): (SimulatedExchange, Arc<str>) = (exchange(), "BTCUSDT".into());
        let mut out = Vec::new();
        probe.on_start(0, &mut Ctx::new(3, 0, &symbol, &ex, &mut out));
        assert_eq!(out, [timer("a"), timer("b")]);
        out.clear();
        probe.on_timer("a", 5, &mut Ctx::new(3, 5, &symbol, &ex, &mut out));
        assert_eq!(out, [timer("c")]);
        let stats = cell.stats();
        assert_eq!((stats.callbacks, stats.timers, stats.controls), (2, 3, 0));
    }

    #[test]
    fn control_timers_are_consumed_and_never_reach_the_agent() {
        let mut probe = Probe::new(Box::new(ScriptedAgent::new(vec![vec![timer("a")]])));
        let cell = probe.cell();
        let (ex, symbol): (SimulatedExchange, Arc<str>) = (exchange(), "BTCUSDT".into());
        let mut out = Vec::new();
        let control = format!("{CONTROL_PREFIX}freeze:5s");
        probe.on_timer(&control, 7, &mut Ctx::new(3, 7, &symbol, &ex, &mut out));
        assert!(out.is_empty(), "a control timer emits nothing");
        assert_eq!(cell.stats().controls, 1);
        assert_eq!(cell.stats().last_control, Some((7, "freeze:5s".to_string())));
        assert_eq!(cell.stats().callbacks, 0);
        // the agent's script is intact: its first callback still answers with the first entry
        probe.on_timer("x", 9, &mut Ctx::new(3, 9, &symbol, &ex, &mut out));
        assert_eq!(out, [timer("a")]);
        assert_eq!(cell.stats().callbacks, 1);
    }

    #[test]
    fn a_clone_gets_its_own_statistics() {
        let mut probe = Probe::new(Box::new(ScriptedAgent::new(vec![vec![timer("a")], vec![timer("b")]])));
        let cell = probe.cell();
        let (ex, symbol): (SimulatedExchange, Arc<str>) = (exchange(), "BTCUSDT".into());
        let mut out = Vec::new();
        probe.on_start(0, &mut Ctx::new(3, 0, &symbol, &ex, &mut out));
        assert!(cell.take_clone().is_none());
        let mut twin = probe.clone();
        let twin_cell = cell.take_clone().expect("the clone leaves its cell in the original");
        assert!(cell.take_clone().is_none(), "taken once");
        assert!(Rc::ptr_eq(&twin_cell, &twin.cell()));
        assert_eq!(twin_cell.stats().callbacks, 1, "the clone starts from a copy");
        twin.on_timer("a", 5, &mut Ctx::new(3, 5, &symbol, &ex, &mut out));
        assert_eq!(twin_cell.stats().callbacks, 2);
        assert_eq!(cell.stats().callbacks, 1, "the original is untouched");
        assert_eq!(out, [timer("a"), timer("b")], "the clone continues the same script");
    }
}
