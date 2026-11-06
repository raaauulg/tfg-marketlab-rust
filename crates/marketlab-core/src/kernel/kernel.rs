//! The discrete-event kernel.
//!
//! The [`Kernel`] owns the exchange, the event queue, one latency sampler per agent (plus an
//! optional reference-feed sampler), the subscriber lists, the L1 conflation state and the event
//! log. Everything is `Clone` (checkpoint-ready: payloads are pure data).
//!
//! # Message flow
//! Agents never call the exchange directly. An action emitted by an agent callback becomes a
//! message scheduled `inbound latency` later; the exchange serves it at that instant, and the
//! resulting reports and market-data events are scheduled `outbound latency` later for the
//! recipients. All messages go through one queue ordered by `(time_ns, seq)`, so a run is a pure
//! function of the configuration and the seed.
//!
//! # Driving the kernel step by step
//! [`Kernel::run`] dispatches every queued message strictly before a bound and can be called
//! again with a later bound, so a host (for example a live dashboard or a test) can advance
//! the simulation in slices, inspect [`Kernel::exchange`] and [`Kernel::log`] between slices and
//! inject external orders with [`Kernel::schedule_external`]. External actions are applied as if
//! the hosted agent had emitted them in a callback, at an instant not earlier than
//! [`Kernel::now_ns`].
//!
//! ```
//! use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
//! use marketlab_core::kernel::*;
//! use marketlab_core::rng::stream_rng;
//! use marketlab_core::types::*;
//! use std::collections::HashMap;
//!
//! const MS: i64 = 1_000_000;
//! let params = SymbolParams {
//!     symbol: "BTCUSDT".into(),
//!     base_asset: "BTC".into(),
//!     quote_asset: "USDT".into(),
//!     base_units_per_lot: 1000,
//!     quote_units_per_notional: 10,
//!     min_notional_native: 50_000_000,
//! };
//! let exchange = SimulatedExchange::new(
//!     params,
//!     FeeSchedule::from_bps(10, 10).unwrap(),
//!     HashMap::new(),
//!     StpMode::ExpireMaker,
//! );
//! let mut kernel = Kernel::new(exchange, EventLog::hash_only());
//!
//! // Host an agent with a 1 ms constant latency in both directions and some funds.
//! let latency = LatencyProfile { inbound: LatencyDist::Constant(MS), outbound: LatencyDist::Constant(MS) };
//! let mut cfg = HostConfig::new(Sampler::random(latency, stream_rng(1, "doc", 0, "latency")));
//! cfg.quote = 1_000_000_000_000_000;
//! cfg.base = 1_000_000_000_000;
//! kernel.host(7, Agent::Scripted(ScriptedAgent::new(vec![])), cfg).unwrap();
//!
//! // Advance to 10 ms, inject a limit buy on behalf of agent 7, advance again and look at the book.
//! kernel.run(10 * MS);
//! let order = SubmitOrder {
//!     client_order_id: "external-1".into(),
//!     symbol: "BTCUSDT".into(),
//!     side: Side::Buy,
//!     otype: OrderType::Limit,
//!     quantity: 100,
//!     price: Some(8_000_000),
//!     stop_price: None,
//!     time_in_force: Some(TimeInForce::Gtc),
//!     post_only: false,
//!     stp_mode: None,
//! };
//! kernel.schedule_external(11 * MS, 7, vec![Action::Submit(Box::new(order))]).unwrap();
//! kernel.run(20 * MS);
//! assert_eq!(kernel.exchange().engine().book().best_bid(), Some(8_000_000));
//! assert!(kernel.log().event_count() > 0);
//! ```
//!
//! Hosting must happen before the first [`Kernel::run`]; external actions can be scheduled at any
//! later time. L1 quotes always refer to the exchange's symbol, so the per-agent L1 hold and
//! price-filter state is stored once per agent; L2 and trade subscriptions are keyed by symbol.

use super::actions::*;
use super::agent::{Agent, AgentLogic, AgentSubscriptions, Ctx};
use super::feed::ReferenceFeed;
use super::latency::{LatencySource, Sampler};
use super::log::{EventLog, LogKind, LogPayload};
use super::queue::*;
use super::subscriptions::SubscriptionBook;
use crate::engine::OrderBook;
use crate::exchange::SimulatedExchange;
use crate::fxhash::FxHashMap;
use crate::types::*;
use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;
use std::sync::Arc;

/// Failure of a kernel operation.
#[derive(Debug)]
pub enum KernelError {
    /// A message was scheduled before the current time.
    TimeTravel(TimeTravelError),
    /// An agent with this id is already hosted.
    DuplicateAgent(i64),
    /// The agent's account could not be opened.
    Account(String),
}

impl fmt::Display for KernelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            KernelError::TimeTravel(e) => write!(f, "{e}"),
            KernelError::DuplicateAgent(i) => write!(f, "agent {i} is already hosted"),
            KernelError::Account(s) => write!(f, "cannot open account: {s}"),
        }
    }
}
impl std::error::Error for KernelError {}
impl From<TimeTravelError> for KernelError {
    fn from(e: TimeTravelError) -> Self {
        KernelError::TimeTravel(e)
    }
}

/// How an agent is hosted.
#[derive(Clone, Debug)]
pub struct HostConfig {
    /// Ordinary sampler (inbound AND outbound draws).
    pub sampler: Sampler,
    /// Reference-feed sampler (outbound draws of `ReferenceTrade`); required to subscribe to
    /// `REFERENCE_TRADES`.
    pub ref_sampler: Option<Sampler>,
    /// Initial quote-asset balance, in integer balance units.
    pub quote: i64,
    /// Initial base-asset balance, in integer balance units.
    pub base: i64,
    /// 0 = L1 conflation off.
    pub l1_min_interval_ns: i64,
    /// Deliver an L1 quote only when the best bid or ask price changed.
    pub l1_price_changes_only: bool,
    /// Keep market-data deliveries to this agent in FIFO order despite random latency.
    pub ordered_market_data: bool,
}

impl HostConfig {
    /// Host configuration with the given sampler, no funds and no L1 conflation.
    pub fn new(sampler: Sampler) -> Self {
        HostConfig {
            sampler,
            ref_sampler: None,
            quote: 0,
            base: 0,
            l1_min_interval_ns: 0,
            l1_price_changes_only: false,
            ordered_market_data: false,
        }
    }
}

/// Outcome of the initial-liquidity withdrawal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WithdrawalRecord {
    /// Instant of the withdrawal.
    pub at_ns: i64,
    /// Number of orders cancelled.
    pub orders_cancelled: i64,
    /// Total quantity cancelled, in lots.
    pub lots_cancelled: i64,
    /// Lots of the designated agent at the best bid just before the withdrawal.
    pub resting_lots_at_best_bid: i64,
    /// Lots of the designated agent at the best ask just before the withdrawal.
    pub resting_lots_at_best_ask: i64,
}

#[derive(Clone)]
struct Hosted {
    id: i64,
    logic: Agent,
    sampler: Sampler,
    ref_sampler: Option<Sampler>,
    conflated: bool,
    price_only: bool,
    ordered: bool,
    last_trade_delivery: Option<i64>,
    last_ref_delivery: Option<i64>,
    /// Per-`fan_out` memo of the single outbound draw and trade-floor membership.
    batch_stamp: u64,
    batch_delivery: i64,
    floor_stamp: u64,
    /// Price key of the last L1 that passed the price-only filter.
    l1_price_last: Option<(Option<i64>, Option<i64>)>,
    /// Armed conflation flush: `(flush_ns, latest held quote)`.
    l1_hold: Option<(i64, L1Quote)>,
}

type L1Key = (Option<i64>, i64, Option<i64>, i64);

/// What kind of exchange call a tap callback refers to. `Withdrawal` is a cancel issued by the
/// initial-liquidity withdrawal (it has no event-log record of its own).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CallKind {
    /// An order submission.
    Submit,
    /// A cancel request.
    Cancel,
    /// An amend request.
    Amend,
    /// A cancel issued by the initial-liquidity withdrawal.
    Withdrawal,
}

/// Read-only observer of every exchange call the kernel makes (submit, cancel, amend and the
/// initial-liquidity withdrawal), called right after the call and before the fan-out. Hosts use it
/// to record the trade tape, the L1 change log or rejection counters. It must not influence the
/// simulation.
pub trait ExchangeTap {
    /// Called right BEFORE the exchange serves a call (the book is exactly as the previous
    /// call left it). Default: nothing. `requester` is the calling agent
    /// (the owner for withdrawal cancels). It must not influence the simulation.
    fn before_call(&mut self, _event_ns: i64, _requester: i64, _kind: CallKind, _exchange: &SimulatedExchange) {}
    /// `requester` is the agent whose call was served (the owner for withdrawal cancels).
    fn after_call(&mut self, event_ns: i64, requester: i64, result: &EngineResult, exchange: &SimulatedExchange);
    /// Called when a reference-feed instant is dispatched (the moment the `reference_feed_tick`
    /// event is logged): `index` indexes the feed's full `t_ns` array. Pure observation; default:
    /// nothing.
    fn feed_tick(&mut self, _time_ns: i64, _symbol: &str, _index: usize) {}
}

const DENSE_LIMIT: i64 = 1 << 22;

/// The discrete-event kernel; see the [module docs](self) for the model and a stepping example.
#[derive(Clone)]
pub struct Kernel {
    exchange: SimulatedExchange,
    symbol: Arc<str>,
    queue: EventQueue,
    hosted: Vec<Hosted>,
    dense: Vec<u32>,
    sparse: FxHashMap<i64, u32>,
    /// Subscriber slots per kind and symbol, in order of first subscription.
    subs: [FxHashMap<Arc<str>, Vec<u32>>; MarketDataKind::COUNT],
    book: SubscriptionBook,
    feeds: Vec<ReferenceFeed>,
    feeds_started: bool,
    last_l1_key: Option<L1Key>,
    log: EventLog,
    withdrawal: Option<WithdrawalRecord>,
    actions_buf: Vec<Action>,
    l2_out: Vec<Arc<L2Delta>>,
    fan_id: u64,
    dispatched: u64,
    tap: Option<Rc<RefCell<dyn ExchangeTap>>>,
}

impl Kernel {
    /// Creates a kernel around `exchange` that records into `log`.
    pub fn new(exchange: SimulatedExchange, log: EventLog) -> Self {
        let symbol = exchange.params().symbol.clone();
        Kernel {
            exchange,
            symbol,
            queue: EventQueue::new(),
            hosted: Vec::new(),
            dense: Vec::new(),
            sparse: FxHashMap::default(),
            subs: Default::default(),
            book: SubscriptionBook::new(),
            feeds: Vec::new(),
            feeds_started: false,
            last_l1_key: None,
            log,
            withdrawal: None,
            actions_buf: Vec::new(),
            l2_out: Vec::new(),
            fan_id: 0,
            dispatched: 0,
            tap: None,
        }
    }

    /// Installs the (shared) exchange-call observer.
    pub fn set_tap(&mut self, tap: Rc<RefCell<dyn ExchangeTap>>) {
        self.tap = Some(tap);
    }

    #[inline]
    fn tap_before(&self, t: i64, requester: i64, kind: CallKind) {
        if let Some(tap) = &self.tap {
            tap.borrow_mut().before_call(t, requester, kind, &self.exchange);
        }
    }

    #[inline]
    fn tap_call(&self, t: i64, requester: i64, result: &EngineResult) {
        if let Some(tap) = &self.tap {
            tap.borrow_mut().after_call(t, requester, result, &self.exchange);
        }
    }

    // ---- accessors ----------------------------------------------------------------------

    /// The simulated exchange.
    pub fn exchange(&self) -> &SimulatedExchange {
        &self.exchange
    }
    /// Mutable access to the exchange (set-up before the run; changing it mid-run breaks reproducibility).
    pub fn exchange_mut(&mut self) -> &mut SimulatedExchange {
        &mut self.exchange
    }
    /// The event log.
    pub fn log(&self) -> &EventLog {
        &self.log
    }
    /// Mutable access to the event log (to finish it and write the chunks).
    pub fn log_mut(&mut self) -> &mut EventLog {
        &mut self.log
    }
    /// Instant of the last dispatched message.
    pub fn now_ns(&self) -> i64 {
        self.queue.current_time_ns()
    }
    /// The event queue.
    pub fn queue(&self) -> &EventQueue {
        &self.queue
    }
    /// Number of messages dispatched so far.
    pub fn dispatched(&self) -> u64 {
        self.dispatched
    }
    /// Record of the initial-liquidity withdrawal, once it happened.
    pub fn withdrawal(&self) -> Option<WithdrawalRecord> {
        self.withdrawal
    }
    /// The hosted agent with this id.
    pub fn agent(&self, id: i64) -> Option<&Agent> {
        self.slot(id).map(|s| &self.hosted[s].logic)
    }
    /// Mutable access to the hosted agent with this id.
    pub fn agent_mut(&mut self, id: i64) -> Option<&mut Agent> {
        self.slot(id).map(move |s| &mut self.hosted[s].logic)
    }
    /// Number of hosted agents.
    pub fn n_agents(&self) -> usize {
        self.hosted.len()
    }

    #[inline]
    fn slot(&self, id: i64) -> Option<usize> {
        if (0..DENSE_LIMIT).contains(&id) {
            match self.dense.get(id as usize) {
                Some(&s) if s != u32::MAX => Some(s as usize),
                _ => None,
            }
        } else {
            self.sparse.get(&id).map(|&s| s as usize)
        }
    }

    // ---- setup ------------------------------------------------------------------------------

    /// Hosts `agent`: schedules its `on_start` at t=0 (sender -1), opens its account and
    /// registers its samplers. Only legal before the queue time passes 0. Atomic.
    ///
    /// # Errors
    /// [`KernelError::DuplicateAgent`] if `agent_id` is already hosted, [`KernelError::Account`] if
    /// the account cannot be opened, [`KernelError::TimeTravel`] if the queue time is past 0.
    ///
    /// # Panics
    /// If `cfg.l1_min_interval_ns` is negative.
    pub fn host(&mut self, agent_id: i64, agent: Agent, cfg: HostConfig) -> Result<(), KernelError> {
        if self.slot(agent_id).is_some() {
            return Err(KernelError::DuplicateAgent(agent_id));
        }
        if cfg.l1_min_interval_ns < 0 {
            panic!("l1_min_interval_ns must be >= 0");
        }
        self.queue.schedule(0, KERNEL_SENDER_ID, agent_id, Payload::Start)?;
        self.exchange
            .open_account(agent_id, cfg.quote, cfg.base)
            .map_err(KernelError::Account)?;
        let slot = self.hosted.len() as u32;
        if (0..DENSE_LIMIT).contains(&agent_id) {
            if self.dense.len() <= agent_id as usize {
                self.dense.resize(agent_id as usize + 1, u32::MAX);
            }
            self.dense[agent_id as usize] = slot;
        } else {
            self.sparse.insert(agent_id, slot);
        }
        let conflated = cfg.l1_min_interval_ns > 0;
        if conflated {
            self.book.set_l1_min_interval(agent_id, cfg.l1_min_interval_ns);
        }
        self.hosted.push(Hosted {
            id: agent_id,
            logic: agent,
            sampler: cfg.sampler,
            ref_sampler: cfg.ref_sampler,
            conflated,
            price_only: cfg.l1_price_changes_only,
            ordered: cfg.ordered_market_data,
            last_trade_delivery: None,
            last_ref_delivery: None,
            batch_stamp: 0,
            batch_delivery: 0,
            floor_stamp: 0,
            l1_price_last: None,
            l1_hold: None,
        });
        Ok(())
    }

    /// Registers an exogenous reference feed.
    ///
    /// # Panics
    /// If called after the first [`Kernel::run`].
    pub fn add_reference_feed(&mut self, feed: ReferenceFeed) {
        assert!(!self.feeds_started, "feeds must be added before the first run()");
        self.feeds.push(feed);
    }

    /// Schedules the initial-liquidity withdrawal at `at_ns`: all resting orders of `owner_id` are
    /// cancelled and the displayed size of `resting_agent_id` at the best prices is recorded.
    ///
    /// # Errors
    /// [`KernelError::TimeTravel`] if `at_ns` is in the past.
    pub fn schedule_initial_liquidity_withdrawal(
        &mut self,
        at_ns: i64,
        owner_id: i64,
        resting_agent_id: i64,
    ) -> Result<(), KernelError> {
        self.queue.schedule(
            at_ns,
            KERNEL_SENDER_ID,
            WITHDRAWAL_RECIPIENT_ID,
            Payload::Withdrawal {
                owner_id,
                resting_agent_id,
            },
        )?;
        Ok(())
    }

    /// Injects `actions` for hosted agent `agent_id` at instant `t`: they are applied exactly as
    /// the actions of one callback of that agent (one inbound draw if any is exchange-bound),
    /// ordered by `seq` like any other message. Sender is the kernel (-1). By design the
    /// injection message itself is NOT logged (there is no log kind for it; the exchange arrivals
    /// it causes are logged as usual), it only consumes a `seq`, so a run with injections cannot be
    /// audited from its event log alone. If the agent is not hosted the pop is logged as
    /// `undeliverable`.
    ///
    /// Returns the `seq` assigned to the message.
    ///
    /// # Errors
    /// [`KernelError::TimeTravel`] if `t` is earlier than [`Kernel::now_ns`].
    pub fn schedule_external(&mut self, t: i64, agent_id: i64, actions: Vec<Action>) -> Result<i64, KernelError> {
        Ok(self
            .queue
            .schedule(t, KERNEL_SENDER_ID, agent_id, Payload::External(actions))?)
    }

    // ---- main loop ------------------------------------------------------------------------

    /// Dispatches every queued message with `time_ns < until_ns` (EXCLUSIVE bound). Resumable:
    /// call it again with a later bound to continue (see the module docs for a stepping example).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn run(&mut self, until_ns: i64) {
        if !self.feeds.is_empty() && !self.feeds_started {
            self.start_reference_feeds();
        }
        let t00 = crate::prof::now();
        while let Some(t) = self.queue.peek_time() {
            if t >= until_ns {
                break;
            }
            let t0 = crate::prof::now();
            let m = self.queue.pop().expect("peeked");
            crate::prof::add(1, t0);
            self.dispatched += 1;
            self.dispatch(m);
        }
        crate::prof::add(0, t00);
    }

    fn start_reference_feeds(&mut self) {
        self.feeds_started = true;
        for i in 0..self.feeds.len() {
            let first = self.feeds[i].first_index_at_or_after(0);
            if first < self.feeds[i].len() {
                self.schedule_feed_tick(i, first);
            }
        }
    }

    fn schedule_feed_tick(&mut self, feed: usize, index: usize) {
        let t = self.feeds[feed].t_ns[index];
        self.sched(
            t,
            KERNEL_SENDER_ID,
            FEED_RECIPIENT_ID,
            Payload::FeedTick {
                feed: feed as u32,
                index: index as u32,
            },
        );
    }

    #[inline]
    fn sched(&mut self, t: i64, s: i64, r: i64, p: Payload) {
        let t0 = crate::prof::now();
        self.queue
            .schedule(t, s, r, p)
            .expect("internal schedule cannot travel in time");
        crate::prof::add(17, t0);
    }

    fn dispatch(&mut self, m: Message) {
        if m.recipient_id == EXCHANGE_RECIPIENT_ID {
            self.dispatch_to_exchange(m);
            return;
        }
        if let Some(slot) = self.slot(m.recipient_id) {
            self.dispatch_to_agent(slot, m);
            return;
        }
        match (&m.payload, m.recipient_id) {
            (Payload::FeedTick { feed, index }, FEED_RECIPIENT_ID) => {
                let (feed, index) = (*feed as usize, *index as usize);
                self.dispatch_feed_tick(&m, feed, index);
            }
            (
                Payload::Withdrawal {
                    owner_id,
                    resting_agent_id,
                },
                WITHDRAWAL_RECIPIENT_ID,
            ) => {
                let (o, i) = (*owner_id, *resting_agent_id);
                self.dispatch_withdrawal(&m, o, i);
            }
            _ => self.log.record(
                m.time_ns,
                m.seq,
                LogKind::Undeliverable,
                m.sender_id,
                m.recipient_id,
                &LogPayload::Undeliverable,
            ),
        }
    }

    fn dispatch_to_agent(&mut self, slot: usize, m: Message) {
        let Message {
            time_ns: t,
            seq,
            sender_id,
            recipient_id,
            payload,
        } = m;
        let mut actions = std::mem::take(&mut self.actions_buf);
        let agent_id = self.hosted[slot].id;
        let l1_min_interval_ns = if self.hosted[slot].conflated {
            self.book.l1_min_interval_ns(agent_id)
        } else {
            0
        };
        // The callback gets read-only views of the agent's latency profiles and subscriptions
        // (disjoint field borrows of `Hosted`; nothing here draws or mutates).
        macro_rules! call {
            ($pi:expr, $m:ident($($a:expr),*)) => {{
                let t0 = crate::prof::now();
                let h = &mut self.hosted[slot];
                let subs = AgentSubscriptions::new(slot as u32, &self.subs, l1_min_interval_ns, h.price_only, h.ordered);
                let mut ctx = Ctx::new(agent_id, t, &self.symbol, &self.exchange, &mut actions).with_host_view(
                    h.sampler.profile(),
                    h.ref_sampler.as_ref().and_then(|r| r.profile()),
                    subs,
                );
                h.logic.$m($($a,)* &mut ctx);
                crate::prof::add_slot(slot, t0);
                crate::prof::add($pi, t0);
            }};
        }
        match payload {
            Payload::Start => {
                call!(20, on_start(t));
                self.log
                    .record(t, seq, LogKind::AgentStart, sender_id, recipient_id, &LogPayload::Empty);
            }
            Payload::Timer(id) => {
                call!(6, on_timer(&id, t));
                self.log.record(
                    t,
                    seq,
                    LogKind::AgentTimerFired,
                    sender_id,
                    recipient_id,
                    &LogPayload::Timer { timer_id: &id },
                );
            }
            Payload::ExecutionReport(r) => {
                call!(5, on_execution_report(&r));
                self.log.record(
                    t,
                    seq,
                    LogKind::AgentExecutionReport,
                    sender_id,
                    recipient_id,
                    &LogPayload::Report {
                        order_id: r.order_id,
                        status: r.status.as_str(),
                    },
                );
            }
            Payload::MarketData(ev) => {
                let pi = match &ev {
                    MarketEvent::Trade(_) => 4,
                    MarketEvent::L1(_) => 2,
                    MarketEvent::L2(_) => 3,
                    MarketEvent::Reference(_) => 7,
                };
                call!(pi, on_market_data(&ev));
                let (kind, p) = match &ev {
                    MarketEvent::Trade(x) => (
                        LogKind::AgentTrade,
                        LogPayload::Trade {
                            symbol: &x.symbol,
                            trade_id: x.trade_id,
                        },
                    ),
                    MarketEvent::L1(_) => (LogKind::AgentL1Quote, LogPayload::Quote { symbol: &self.symbol }),
                    MarketEvent::L2(x) => (
                        LogKind::AgentL2Delta,
                        LogPayload::L2 {
                            side: x.side.as_str(),
                            symbol: &x.symbol,
                        },
                    ),
                    MarketEvent::Reference(x) => (
                        LogKind::AgentReferenceTrade,
                        LogPayload::Reference {
                            aggressor_side: x.aggressor_side.as_str(),
                            price: x.price,
                            symbol: &x.symbol,
                            time_ns: x.time_ns,
                        },
                    ),
                };
                self.log.record(t, seq, kind, sender_id, recipient_id, &p);
            }
            Payload::L1Flush { symbol } => {
                self.actions_buf = actions;
                self.dispatch_l1_flush(slot, t, seq, sender_id, recipient_id, &symbol);
                return;
            }
            Payload::External(acts) => {
                actions.extend(acts);
            }
            _ => {
                self.log.record(
                    t,
                    seq,
                    LogKind::AgentLegacyNoop,
                    sender_id,
                    recipient_id,
                    &LogPayload::Empty,
                );
            }
        }
        let t0 = crate::prof::now();
        self.apply_actions(slot, &mut actions, t);
        crate::prof::add(18, t0);
        self.actions_buf = actions;
    }

    /// Applies one callback's actions in order: one lazily drawn inbound latency shared by all
    /// exchange-bound actions; `Subscribe` takes effect synchronously.
    fn apply_actions(&mut self, slot: usize, actions: &mut Vec<Action>, t: i64) {
        let agent_id = self.hosted[slot].id;
        let mut inbound: Option<i64> = None;
        for a in actions.drain(..) {
            match a {
                Action::Subscribe(s) => {
                    if s.kind == MarketDataKind::ReferenceTrades {
                        assert!(
                            self.hosted[slot].ref_sampler.is_some(),
                            "agent {agent_id} subscribed to REFERENCE_TRADES but was hosted without a reference sampler"
                        );
                    } else {
                        self.book.subscribe(agent_id, &s);
                    }
                    if !s.filter.is_default() {
                        self.apply_subscription_filter(slot, &s);
                    }
                    let list = self.subs[s.kind.index()].entry(s.symbol.clone()).or_default();
                    if !list.contains(&(slot as u32)) {
                        list.push(slot as u32);
                    }
                }
                Action::SetTimer { timer_id, delay_ns } => {
                    self.sched(t + delay_ns, agent_id, agent_id, Payload::Timer(timer_id));
                }
                Action::Submit(action) => {
                    let d = *inbound.get_or_insert_with(|| self.hosted[slot].sampler.sample_inbound());
                    self.sched(
                        t + d,
                        agent_id,
                        EXCHANGE_RECIPIENT_ID,
                        Payload::Submit { agent_id, action },
                    );
                }
                Action::Cancel { symbol, order_id } => {
                    let d = *inbound.get_or_insert_with(|| self.hosted[slot].sampler.sample_inbound());
                    self.sched(
                        t + d,
                        agent_id,
                        EXCHANGE_RECIPIENT_ID,
                        Payload::Cancel {
                            agent_id,
                            symbol,
                            order_id,
                        },
                    );
                }
                Action::Amend {
                    symbol,
                    order_id,
                    new_quantity,
                    new_price,
                } => {
                    let d = *inbound.get_or_insert_with(|| self.hosted[slot].sampler.sample_inbound());
                    self.sched(
                        t + d,
                        agent_id,
                        EXCHANGE_RECIPIENT_ID,
                        Payload::Amend {
                            agent_id,
                            symbol,
                            order_id,
                            new_quantity,
                            new_price,
                        },
                    );
                }
            }
        }
    }

    /// Per-subscription L1 filters (never reached with the default filter): the larger minimum interval wins, price-only
    /// flags are OR-ed.
    fn apply_subscription_filter(&mut self, slot: usize, s: &Subscribe) {
        assert!(
            s.kind == MarketDataKind::L1,
            "subscription filters are only supported on L1"
        );
        let id = self.hosted[slot].id;
        if let Some(ms) = s.filter.min_interval_ms {
            assert!(ms >= 0, "min_interval_ms must be >= 0");
            let ns = ms * 1_000_000;
            let cur = if self.hosted[slot].conflated {
                self.book.l1_min_interval_ns(id)
            } else {
                0
            };
            if ns > cur {
                self.book.set_l1_min_interval(id, ns);
                self.hosted[slot].conflated = true;
            }
        }
        if s.filter.price_changes_only {
            self.hosted[slot].price_only = true;
        }
    }

    // ---- exchange arrivals ------------------------------------------------------------------

    fn dispatch_to_exchange(&mut self, m: Message) {
        let t = m.time_ns;
        let requester: i64;
        let result = match m.payload {
            Payload::Submit { agent_id, action } => {
                requester = agent_id;
                self.tap_before(t, agent_id, CallKind::Submit);
                self.log.record(
                    t,
                    m.seq,
                    LogKind::ExchangeSubmitOrder,
                    agent_id,
                    EXCHANGE_RECIPIENT_ID,
                    &LogPayload::Submit {
                        agent_id,
                        symbol: &action.symbol,
                    },
                );
                let order = Order {
                    order_id: self.exchange.next_order_id(),
                    client_order_id: action.client_order_id,
                    agent_id,
                    symbol: action.symbol,
                    side: action.side,
                    otype: action.otype,
                    quantity: action.quantity,
                    created_ns: t,
                    price: action.price,
                    stop_price: action.stop_price,
                    time_in_force: action.time_in_force,
                    post_only: action.post_only,
                    stp_mode: action.stp_mode.unwrap_or_else(|| self.exchange.stp_default()),
                    accepted_ns: None,
                    replaces_order_id: None,
                };
                {
                    let t0 = crate::prof::now();
                    let r = self.exchange.submit(order, t);
                    crate::prof::add(13, t0);
                    r
                }
            }
            Payload::Cancel {
                agent_id,
                symbol,
                order_id,
            } => {
                requester = agent_id;
                self.tap_before(t, agent_id, CallKind::Cancel);
                self.log.record(
                    t,
                    m.seq,
                    LogKind::ExchangeCancelOrder,
                    agent_id,
                    EXCHANGE_RECIPIENT_ID,
                    &LogPayload::OrderRef { agent_id, order_id },
                );
                let sym = (symbol != self.symbol).then_some(&*symbol);
                {
                    let t0 = crate::prof::now();
                    let r = self.exchange.cancel(order_id, agent_id, t, sym);
                    crate::prof::add(13, t0);
                    r
                }
            }
            Payload::Amend {
                agent_id,
                symbol,
                order_id,
                new_quantity,
                new_price,
            } => {
                requester = agent_id;
                self.tap_before(t, agent_id, CallKind::Amend);
                self.log.record(
                    t,
                    m.seq,
                    LogKind::ExchangeAmendOrder,
                    agent_id,
                    EXCHANGE_RECIPIENT_ID,
                    &LogPayload::OrderRef { agent_id, order_id },
                );
                let sym = (symbol != self.symbol).then_some(&*symbol);
                {
                    let t0 = crate::prof::now();
                    let r = self.exchange.amend(order_id, agent_id, t, new_quantity, new_price, sym);
                    crate::prof::add(13, t0);
                    r
                }
            }
            other => panic!("unrecognised exchange-bound payload: {other:?}"),
        };
        let t0 = crate::prof::now();
        self.tap_call(t, requester, &result);
        crate::prof::add(19, t0);
        let t0 = crate::prof::now();
        self.fan_out(result, t);
        crate::prof::add(14, t0);
    }

    fn take_subs(&mut self, kind: MarketDataKind, symbol: &str) -> Vec<u32> {
        self.subs[kind.index()]
            .get_mut(symbol)
            .map(std::mem::take)
            .unwrap_or_default()
    }

    fn put_subs(&mut self, kind: MarketDataKind, symbol: &str, list: Vec<u32>) {
        if let Some(slot) = self.subs[kind.index()].get_mut(symbol) {
            *slot = list;
        }
    }

    /// Schedules the outbound hop of everything one exchange call produced.
    fn fan_out(&mut self, result: EngineResult, t: i64) {
        self.fan_id += 1;
        let fid = self.fan_id;
        let EngineResult {
            reports,
            trades,
            deltas,
        } = result;
        for tr in &trades {
            if let Some(list) = self.subs[MarketDataKind::Trades.index()].get(&*tr.symbol) {
                for &s in list {
                    self.hosted[s as usize].floor_stamp = fid;
                }
            }
        }
        for rep in reports {
            let r = rep.agent_id;
            self.schedule_outbound(r, t, Payload::ExecutionReport(Box::new(rep)), fid);
        }
        for tr in &trades {
            let list = self.take_subs(MarketDataKind::Trades, &tr.symbol);
            if !list.is_empty() {
                let pt = Arc::new(PublicTrade::from(tr));
                for &s in &list {
                    self.schedule_outbound_slot(
                        s as usize,
                        t,
                        Payload::MarketData(MarketEvent::Trade(pt.clone())),
                        fid,
                    );
                }
            }
            self.put_subs(MarketDataKind::Trades, &tr.symbol, list);
        }
        let any_deltas = !deltas.is_empty();
        for delta in deltas {
            let list = self.take_subs(MarketDataKind::L2, &delta.symbol);
            if !list.is_empty() {
                let d = Arc::new(delta);
                let mut out = std::mem::take(&mut self.l2_out);
                for &s in &list {
                    let id = self.hosted[s as usize].id;
                    self.book.poll_l2(id, &d.symbol, &d, &mut out);
                    for f in out.drain(..) {
                        self.schedule_outbound_slot(s as usize, t, Payload::MarketData(MarketEvent::L2(f)), fid);
                    }
                }
                self.l2_out = out;
                self.put_subs(MarketDataKind::L2, &d.symbol, list);
            } else {
                self.put_subs(MarketDataKind::L2, &delta.symbol, list);
            }
        }
        if any_deltas {
            let t0 = crate::prof::now();
            self.fan_out_l1(t, fid);
            crate::prof::add(15, t0);
        }
    }

    fn derive_l1_quote(&self, t: i64) -> L1Quote {
        let book: &OrderBook = self.exchange.book();
        let bid = book.best_bid();
        let ask = book.best_ask();
        L1Quote {
            bid_price: bid,
            bid_qty: bid.map_or(0, |p| book.level_quantity(Side::Buy, p)),
            ask_price: ask,
            ask_qty: ask.map_or(0, |p| book.level_quantity(Side::Sell, p)),
            time_ns: t,
        }
    }

    fn fan_out_l1(&mut self, t: i64, fid: u64) {
        let q = self.derive_l1_quote(t);
        let key: L1Key = (q.bid_price, q.bid_qty, q.ask_price, q.ask_qty);
        if self.last_l1_key == Some(key) {
            return;
        }
        self.last_l1_key = Some(key);
        let pk = (q.bid_price, q.ask_price);
        let symbol = self.symbol.clone();
        let list = self.take_subs(MarketDataKind::L1, &symbol);
        for &s in &list {
            let h = &mut self.hosted[s as usize];
            if h.price_only {
                if h.l1_price_last == Some(pk) {
                    continue;
                }
                h.l1_price_last = Some(pk);
            }
            if h.conflated {
                self.deliver_l1_conflated(s as usize, q, t, fid);
                continue;
            }
            self.schedule_outbound_slot(s as usize, t, Payload::MarketData(MarketEvent::L1(q)), fid);
        }
        self.put_subs(MarketDataKind::L1, &symbol, list);
    }

    fn deliver_l1_conflated(&mut self, slot: usize, q: L1Quote, t: i64, fid: u64) {
        let id = self.hosted[slot].id;
        if self.book.l1_due(id, &self.symbol, t) {
            self.hosted[slot].l1_hold = None;
            self.schedule_outbound(id, t, Payload::MarketData(MarketEvent::L1(q)), fid);
            let sym = self.symbol.clone();
            self.book.record_l1_delivery(id, &sym, t);
            return;
        }
        if let Some((flush_ns, _)) = self.hosted[slot].l1_hold {
            self.hosted[slot].l1_hold = Some((flush_ns, q));
            return;
        }
        let flush_ns = match self.book.l1_next_delivery_ns(id, &self.symbol) {
            None => t,
            Some(n) => n.max(t),
        };
        self.hosted[slot].l1_hold = Some((flush_ns, q));
        let symbol = self.symbol.clone();
        self.sched(flush_ns, KERNEL_SENDER_ID, id, Payload::L1Flush { symbol });
    }

    fn dispatch_l1_flush(&mut self, slot: usize, t: i64, seq: i64, sender: i64, recipient: i64, symbol: &Arc<str>) {
        let hold = match self.hosted[slot].l1_hold {
            Some((f, q)) if f == t => Some(q),
            _ => None,
        };
        self.log.record(
            t,
            seq,
            LogKind::KernelL1Flush,
            sender,
            recipient,
            &LogPayload::Flush {
                delivered: hold.is_some(),
                symbol,
            },
        );
        let Some(q) = hold else { return };
        self.hosted[slot].l1_hold = None;
        self.fan_id += 1;
        let fid = self.fan_id;
        let id = self.hosted[slot].id;
        self.schedule_outbound(id, t, Payload::MarketData(MarketEvent::L1(q)), fid);
        self.book.record_l1_delivery(id, symbol, t);
    }

    /// One outbound hop. At most one latency draw per recipient per `fan_out` (`fid`); the
    /// per-recipient floor applies to trade receivers of this batch and to ordered agents.
    fn schedule_outbound(&mut self, recipient: i64, t: i64, payload: Payload, fid: u64) {
        match self.slot(recipient) {
            None => self.sched(t, EXCHANGE_RECIPIENT_ID, recipient, payload),
            Some(s) => self.schedule_outbound_slot(s, t, payload, fid),
        }
    }

    /// [`Self::schedule_outbound`] for a hosted recipient already resolved to its slot.
    #[inline]
    fn schedule_outbound_slot(&mut self, slot: usize, t: i64, payload: Payload, fid: u64) {
        let t00 = crate::prof::now();
        let h = &mut self.hosted[slot];
        let recipient = h.id;
        let d = if h.batch_stamp == fid {
            h.batch_delivery
        } else {
            let t1 = crate::prof::now();
            let cand = t + h.sampler.sample_outbound();
            crate::prof::add(22, t1);
            let d = if h.floor_stamp == fid || h.ordered {
                let d = h.last_trade_delivery.map_or(cand, |f| cand.max(f));
                h.last_trade_delivery = Some(d);
                d
            } else {
                cand
            };
            h.batch_stamp = fid;
            h.batch_delivery = d;
            d
        };
        self.sched(d, EXCHANGE_RECIPIENT_ID, recipient, payload);
        crate::prof::add(16, t00);
    }

    // ---- reference feeds --------------------------------------------------------------

    fn dispatch_feed_tick(&mut self, m: &Message, feed: usize, index: usize) {
        let t = m.time_ns;
        let symbol = self.feeds[feed].symbol.clone();
        if let Some(tap) = &self.tap {
            tap.borrow_mut().feed_tick(t, &symbol, index);
        }
        self.log.record(
            t,
            m.seq,
            LogKind::ReferenceFeedTick,
            m.sender_id,
            m.recipient_id,
            &LogPayload::FeedTick {
                index: index as i64,
                symbol: &symbol,
            },
        );
        let list = self.take_subs(MarketDataKind::ReferenceTrades, &symbol);
        if !list.is_empty() {
            let f = &self.feeds[feed];
            let ev = Arc::new(ReferenceTrade {
                symbol: symbol.clone(),
                time_ns: t,
                price: f.price_ticks[index],
                aggressor_side: if f.sign[index] > 0 { Side::Buy } else { Side::Sell },
            });
            for &s in &list {
                let h = &mut self.hosted[s as usize];
                let cand = t + h.ref_sampler.as_mut().expect("reference sampler").sample_outbound();
                let d = h.last_ref_delivery.map_or(cand, |f| cand.max(f));
                h.last_ref_delivery = Some(d);
                let id = h.id;
                self.sched(
                    d,
                    FEED_RECIPIENT_ID,
                    id,
                    Payload::MarketData(MarketEvent::Reference(ev.clone())),
                );
            }
        }
        self.put_subs(MarketDataKind::ReferenceTrades, &symbol, list);
        if index + 1 < self.feeds[feed].len() {
            self.schedule_feed_tick(feed, index + 1);
        }
    }

    // ---- initial-liquidity withdrawal ------------------------------------------------

    fn dispatch_withdrawal(&mut self, m: &Message, owner: i64, resting: i64) {
        let now = m.time_ns;
        let (bid, ask, live, resting_bid, resting_ask) = {
            let book = self.exchange.book();
            let best = [book.best_bid(), book.best_ask()];
            let mut live: Vec<RestingOrder> = Vec::new();
            let mut resting_lots = [0i64; 2];
            for (i, (side, levels)) in [(Side::Buy, book.bid_levels()), (Side::Sell, book.ask_levels())]
                .into_iter()
                .enumerate()
            {
                for level in levels {
                    for o in book.level_orders(side, level.price) {
                        if o.agent_id == owner {
                            live.push(o);
                        }
                        if o.agent_id == resting && Some(level.price) == best[i] {
                            resting_lots[i] += o.remaining_qty;
                        }
                    }
                }
            }
            (best[0], best[1], live, resting_lots[0], resting_lots[1])
        };
        let _ = (bid, ask);
        let mut live = live;
        live.sort_by_key(|o| o.order_id);
        let lots: i64 = live.iter().map(|o| o.remaining_qty).sum();
        for o in &live {
            self.tap_before(now, owner, CallKind::Withdrawal);
            let res = self.exchange.cancel(o.order_id, owner, now, None);
            self.tap_call(now, owner, &res);
            self.fan_out(res, now);
        }
        let rec = WithdrawalRecord {
            at_ns: now,
            orders_cancelled: live.len() as i64,
            lots_cancelled: lots,
            resting_lots_at_best_bid: resting_bid,
            resting_lots_at_best_ask: resting_ask,
        };
        self.withdrawal = Some(rec);
        self.log.record(
            now,
            m.seq,
            LogKind::InitialLiquidityWithdrawn,
            m.sender_id,
            m.recipient_id,
            &LogPayload::Withdrawn {
                at_ns: rec.at_ns,
                resting_lots_at_best_ask: rec.resting_lots_at_best_ask,
                resting_lots_at_best_bid: rec.resting_lots_at_best_bid,
                lots_cancelled: rec.lots_cancelled,
                orders_cancelled: rec.orders_cancelled,
            },
        );
    }
}
