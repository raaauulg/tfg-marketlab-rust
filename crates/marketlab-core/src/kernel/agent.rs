//! Agent interface: the callbacks push `Action`s into a reusable buffer through `Ctx`.
//!
//! # Writing an agent
//! Implement [`AgentLogic`] (every method has a no-op default) and `Clone`; the blanket impl
//! makes it a [`DynAgent`] the kernel can host (`Agent::Dyn`). Callbacks:
//!
//! | callback | when |
//! |---|---|
//! | [`AgentLogic::on_start`] | once, at t = 0 (subscribe and arm the first timer here) |
//! | [`AgentLogic::on_timer`] | a timer set with `Action::SetTimer` fires (wake-ups) |
//! | [`AgentLogic::on_market_data`] | any subscribed market-data event; the default splits it into |
//! | [`AgentLogic::on_l1`] / [`AgentLogic::on_trade`] / [`AgentLogic::on_l2`] / [`AgentLogic::on_reference_trade`] | L1 quote, public trade, L2 delta, perpetual print (`REFERENCE_TRADES`) |
//! | [`AgentLogic::on_execution_report`] | a report about one of the agent's own orders (fills, acks, cancels, rejects) |
//!
//! Override either `on_market_data` (all kinds in one place) or the per-kind methods, not both.
//! Agents only see the world through [`Ctx`]: the dispatch instant, the symbol, a read-only
//! exchange view, their own latency profile ([`Ctx::latency`]) and their subscriptions
//! ([`Ctx::subscriptions`]); they act only by pushing [`Action`]s.

use super::actions::*;
use super::latency::LatencyProfile;
use crate::exchange::SimulatedExchange;
use crate::fxhash::FxHashMap;
use crate::types::*;
use std::collections::VecDeque;
use std::sync::Arc;

/// Per-kind subscriber lists of the kernel (slot indices), as seen by [`AgentSubscriptions`].
pub type SubscriberLists = [FxHashMap<Arc<str>, Vec<u32>>; MarketDataKind::COUNT];

/// Read-only view of one agent's market-data subscriptions and delivery filters.
#[derive(Clone, Copy)]
pub struct AgentSubscriptions<'a> {
    slot: u32,
    lists: Option<&'a SubscriberLists>,
    /// Effective L1 minimum interval (group `l1_min_interval_ms` combined with per-subscription
    /// `min_interval_ms`, the larger wins); 0 = every L1 change is delivered.
    pub l1_min_interval_ns: i64,
    /// Effective L1 price-only filter (group flag OR per-subscription flag).
    pub l1_price_changes_only: bool,
    /// Group `ordered_market_data` (per-recipient FIFO floor on every outbound hop).
    pub ordered_market_data: bool,
}

impl<'a> AgentSubscriptions<'a> {
    /// Builds the view for the subscriber slot `slot` of `lists` with the agent's effective L1 filters.
    pub fn new(
        slot: u32,
        lists: &'a SubscriberLists,
        l1_min_interval_ns: i64,
        l1_price_changes_only: bool,
        ordered_market_data: bool,
    ) -> Self {
        AgentSubscriptions {
            slot,
            lists: Some(lists),
            l1_min_interval_ns,
            l1_price_changes_only,
            ordered_market_data,
        }
    }
    /// A view with no subscriptions (agents driven outside a kernel, e.g. trace tests).
    pub fn empty() -> Self {
        AgentSubscriptions {
            slot: u32::MAX,
            lists: None,
            l1_min_interval_ns: 0,
            l1_price_changes_only: false,
            ordered_market_data: false,
        }
    }
    /// Whether the agent is on the fan-out list of `(kind, symbol)`.
    pub fn is_subscribed(&self, kind: MarketDataKind, symbol: &str) -> bool {
        self.lists
            .and_then(|l| l[kind.index()].get(symbol))
            .is_some_and(|v| v.contains(&self.slot))
    }
    /// Every `(kind, symbol)` the agent is subscribed to (kind order L1, L2, TRADES,
    /// REFERENCE_TRADES; symbols sorted).
    pub fn list(&self) -> Vec<(MarketDataKind, Arc<str>)> {
        let Some(lists) = self.lists else { return Vec::new() };
        let kinds = [
            MarketDataKind::L1,
            MarketDataKind::L2,
            MarketDataKind::Trades,
            MarketDataKind::ReferenceTrades,
        ];
        let mut out = Vec::new();
        for k in kinds {
            let mut syms: Vec<&Arc<str>> = lists[k.index()]
                .iter()
                .filter(|(_, v)| v.contains(&self.slot))
                .map(|(s, _)| s)
                .collect();
            syms.sort();
            out.extend(syms.into_iter().map(|s| (k, s.clone())));
        }
        out
    }
}

/// Read-only view for the callbacks plus the output action buffer.
pub struct Ctx<'a> {
    /// Id of the agent being called.
    pub agent_id: i64,
    /// Dispatch instant of the message being handled.
    pub now_ns: i64,
    /// The exchange's symbol (the symbol of every `MarketEvent::L1`).
    pub symbol: &'a Arc<str>,
    /// Read-only view of the exchange (book, accounts).
    pub exchange: &'a SimulatedExchange,
    actions: &'a mut Vec<Action>,
    latency: Option<&'a LatencyProfile>,
    ref_latency: Option<&'a LatencyProfile>,
    subs: AgentSubscriptions<'a>,
}

impl<'a> Ctx<'a> {
    /// Creates a context with no host view (no latency profiles, no subscriptions).
    pub fn new(
        agent_id: i64,
        now_ns: i64,
        symbol: &'a Arc<str>,
        exchange: &'a SimulatedExchange,
        actions: &'a mut Vec<Action>,
    ) -> Self {
        Ctx {
            agent_id,
            now_ns,
            symbol,
            exchange,
            actions,
            latency: None,
            ref_latency: None,
            subs: AgentSubscriptions::empty(),
        }
    }
    /// Attaches the agent's latency profiles (ordinary, reference feed) and subscriptions view.
    pub fn with_host_view(
        mut self,
        latency: Option<&'a LatencyProfile>,
        ref_latency: Option<&'a LatencyProfile>,
        subs: AgentSubscriptions<'a>,
    ) -> Self {
        self.latency = latency;
        self.ref_latency = ref_latency;
        self.subs = subs;
        self
    }
    /// Queues an action; the kernel applies the actions in order after the callback returns.
    #[inline]
    pub fn push(&mut self, a: Action) {
        self.actions.push(a);
    }
    /// Balances of the calling agent, per asset.
    pub fn account(&self) -> Vec<(Arc<str>, crate::exchange::accounts::Balance)> {
        self.exchange.account_snapshot(self.agent_id)
    }
    /// The agent's latency profile (inbound: agent -> exchange; outbound: exchange -> agent).
    /// `None` when the agent runs with a scripted latency source or outside a kernel. Reading it
    /// never consumes a latency draw.
    pub fn latency(&self) -> Option<&'a LatencyProfile> {
        self.latency
    }
    /// The latency profile of the agent's perpetual (`REFERENCE_TRADES`) stream, if hosted with one.
    pub fn reference_latency(&self) -> Option<&'a LatencyProfile> {
        self.ref_latency
    }
    /// The agent's current subscriptions and effective delivery filters.
    pub fn subscriptions(&self) -> AgentSubscriptions<'a> {
        self.subs
    }

    // ---- convenience emitters (plain `push` of the corresponding `Action`) ----------------

    /// Pushes [`Action::Subscribe`].
    pub fn subscribe(&mut self, s: Subscribe) {
        self.push(Action::Subscribe(s));
    }
    /// Pushes [`Action::SetTimer`].
    pub fn set_timer(&mut self, timer_id: Arc<str>, delay_ns: i64) {
        self.push(Action::SetTimer { timer_id, delay_ns });
    }
    /// Pushes [`Action::Submit`].
    pub fn submit(&mut self, order: SubmitOrder) {
        self.push(Action::Submit(Box::new(order)));
    }
    /// Pushes a cancel of `order_id` on the exchange's symbol.
    pub fn cancel(&mut self, order_id: i64) {
        let symbol = self.symbol.clone();
        self.push(Action::Cancel { symbol, order_id });
    }
}

/// The agent callbacks. Every method defaults to a no-op; `on_market_data` defaults to the
/// per-kind dispatch below, so an agent overrides only what it consumes.
pub trait AgentLogic {
    /// Once at t = 0 (dispatch order = hosting order).
    fn on_start(&mut self, _t_ns: i64, _ctx: &mut Ctx) {}
    /// A timer armed with `Action::SetTimer` fired (`timer_id` as given).
    fn on_timer(&mut self, _timer_id: &str, _t_ns: i64, _ctx: &mut Ctx) {}
    /// Any subscribed market-data event. Default: dispatch to `on_l1` / `on_trade` / `on_l2` /
    /// `on_reference_trade`.
    fn on_market_data(&mut self, event: &MarketEvent, ctx: &mut Ctx) {
        match event {
            MarketEvent::L1(q) => self.on_l1(q, ctx),
            MarketEvent::Trade(t) => self.on_trade(t, ctx),
            MarketEvent::L2(d) => self.on_l2(d, ctx),
            MarketEvent::Reference(r) => self.on_reference_trade(r, ctx),
        }
    }
    /// An L1 quote of the exchange's symbol (after the agent's conflation / price-only filters).
    fn on_l1(&mut self, _quote: &L1Quote, _ctx: &mut Ctx) {}
    /// A public trade of a subscribed symbol.
    fn on_trade(&mut self, _trade: &PublicTrade, _ctx: &mut Ctx) {}
    /// An L2 delta (windowed delivery).
    fn on_l2(&mut self, _delta: &L2Delta, _ctx: &mut Ctx) {}
    /// A print of the exogenous perpetual feed (`REFERENCE_TRADES`).
    fn on_reference_trade(&mut self, _trade: &ReferenceTrade, _ctx: &mut Ctx) {}
    /// A report about one of the agent's own orders.
    fn on_execution_report(&mut self, _report: &ExecutionReport, _ctx: &mut Ctx) {}
}

/// Object-safe, cloneable agent, the form hosted by `Agent::Dyn`. Implemented automatically for
/// every `AgentLogic + Clone`.
pub trait DynAgent: AgentLogic {
    /// Clones the agent behind the trait object.
    fn clone_box(&self) -> Box<dyn DynAgent>;
}
impl<T: AgentLogic + Clone + 'static> DynAgent for T {
    fn clone_box(&self) -> Box<dyn DynAgent> {
        Box::new(self.clone())
    }
}
impl Clone for Box<dyn DynAgent> {
    fn clone(&self) -> Self {
        self.clone_box()
    }
}

/// An agent as hosted by the kernel: the built-in scripted test agent, or any user-defined
/// [`AgentLogic`] boxed as a trait object (`Dyn`; callbacks go through dynamic dispatch).
#[derive(Clone)]
pub enum Agent {
    /// A scripted agent, used by tests.
    Scripted(ScriptedAgent),
    /// Any user-defined agent.
    Dyn(Box<dyn DynAgent>),
}

macro_rules! delegate {
    ($self:ident, $m:ident($($a:expr),*)) => {
        match $self { Agent::Scripted(x) => x.$m($($a),*), Agent::Dyn(x) => x.$m($($a),*) }
    };
}

impl AgentLogic for Agent {
    #[inline]
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        delegate!(self, on_start(t, ctx))
    }
    #[inline]
    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        delegate!(self, on_timer(id, t, ctx))
    }
    #[inline]
    fn on_market_data(&mut self, e: &MarketEvent, ctx: &mut Ctx) {
        delegate!(self, on_market_data(e, ctx))
    }
    #[inline]
    fn on_execution_report(&mut self, r: &ExecutionReport, ctx: &mut Ctx) {
        delegate!(self, on_execution_report(r, ctx))
    }
}

/// What a `ScriptedAgent` saw, in callback order.
#[derive(Clone, Debug, PartialEq)]
pub enum Seen {
    /// `on_start` at the given instant.
    Start(i64),
    /// `on_timer` with the timer id and the instant.
    Timer(String, i64),
    /// A market-data event.
    Market(MarketEvent),
    /// An execution report: order id and new status.
    Report(i64, OrderStatus),
}

/// Test agent: callback number `k` (any kind, in invocation order) returns `script[k]`; after
/// the script is exhausted it returns nothing.
#[derive(Clone, Debug, Default)]
pub struct ScriptedAgent {
    script: VecDeque<Vec<Action>>,
    /// Number of callbacks received.
    pub calls: usize,
    /// Whether callbacks are recorded in `seen`.
    pub record: bool,
    /// Callbacks received, in order (only when `record` is set).
    pub seen: Vec<Seen>,
}

impl ScriptedAgent {
    /// Builds an agent that answers callback `k` with `script[k]`.
    pub fn new(script: Vec<Vec<Action>>) -> Self {
        ScriptedAgent {
            script: script.into(),
            calls: 0,
            record: false,
            seen: Vec::new(),
        }
    }
    /// Enables recording of the callbacks into `seen`.
    pub fn recording(mut self) -> Self {
        self.record = true;
        self
    }
    /// Number of script entries not yet consumed.
    pub fn remaining(&self) -> usize {
        self.script.len()
    }
    fn step(&mut self, ctx: &mut Ctx) {
        self.calls += 1;
        if let Some(acts) = self.script.pop_front() {
            for a in acts {
                ctx.push(a);
            }
        }
    }
}

impl AgentLogic for ScriptedAgent {
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        if self.record {
            self.seen.push(Seen::Start(t));
        }
        self.step(ctx);
    }
    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        if self.record {
            self.seen.push(Seen::Timer(id.to_string(), t));
        }
        self.step(ctx);
    }
    fn on_market_data(&mut self, e: &MarketEvent, ctx: &mut Ctx) {
        if self.record {
            self.seen.push(Seen::Market(e.clone()));
        }
        self.step(ctx);
    }
    fn on_execution_report(&mut self, r: &ExecutionReport, ctx: &mut Ctx) {
        if self.record {
            self.seen.push(Seen::Report(r.order_id, r.status));
        }
        self.step(ctx);
    }
}
