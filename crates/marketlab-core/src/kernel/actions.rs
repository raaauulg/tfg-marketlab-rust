//! Actions an agent can emit and the market-data events delivered
//! to agents.

use crate::types::*;
use std::sync::Arc;

/// Kind of market-data stream an agent can subscribe to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MarketDataKind {
    /// Best bid and ask of the exchange's symbol.
    L1,
    /// Order-book deltas, delivered in fixed time windows.
    L2,
    /// Public trades of the symbol.
    Trades,
    /// Prints of the exogenous reference feed (see [`ReferenceFeed`](super::ReferenceFeed)).
    ReferenceTrades,
}

impl MarketDataKind {
    /// Number of kinds; the size of per-kind tables indexed with [`Self::index`].
    pub const COUNT: usize = 4;
    /// Dense index of the kind, in `0..COUNT`.
    pub fn index(self) -> usize {
        self as usize
    }
    /// Parses the wire name (`"L1"`, `"L2"`, `"TRADES"`, `"REFERENCE_TRADES"`).
    pub fn from_name(s: &str) -> Option<Self> {
        match s {
            "L1" => Some(Self::L1),
            "L2" => Some(Self::L2),
            "TRADES" => Some(Self::Trades),
            "REFERENCE_TRADES" => Some(Self::ReferenceTrades),
            _ => None,
        }
    }
}

/// Request to receive one kind of market data for one symbol.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Subscribe {
    /// Symbol to subscribe to.
    pub symbol: Arc<str>,
    /// Stream kind.
    pub kind: MarketDataKind,
    /// Required (> 0) for L2, must be `None` otherwise.
    pub interval_ms: Option<i64>,
    /// Per-subscription delivery filters (L1 only, Rust extension). Default: none, i.e. only
    /// the group's `l1_min_interval_ms` / `l1_price_changes_only` apply.
    pub filter: SubscriptionFilter,
}

/// Agent-chosen conflation of an L1 subscription, combined with the group's settings: the
/// larger minimum interval wins and the price-only flags are OR-ed. Filtered quotes never become
/// events (no log row, no latency draw). The effect lasts for the agent's lifetime.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SubscriptionFilter {
    /// Minimum interval between delivered L1 quotes (conflation: the latest held quote
    /// is flushed when the interval elapses). `None` or `Some(0)` = no extra conflation.
    pub min_interval_ms: Option<i64>,
    /// Deliver an L1 quote only when the best bid or ask PRICE changed.
    pub price_changes_only: bool,
}

impl SubscriptionFilter {
    /// Whether no per-subscription filter is set.
    pub fn is_default(&self) -> bool {
        *self == SubscriptionFilter::default()
    }
}

impl Subscribe {
    /// Creates a subscription.
    ///
    /// # Panics
    /// If `interval_ms` is missing or not positive for L2, or present for any other kind.
    pub fn new(symbol: Arc<str>, kind: MarketDataKind, interval_ms: Option<i64>) -> Self {
        if kind == MarketDataKind::L2 {
            assert!(
                matches!(interval_ms, Some(i) if i > 0),
                "interval_ms is required and must be positive for L2 subscriptions"
            );
        } else {
            assert!(interval_ms.is_none(), "interval_ms must be None for non-L2 kinds");
        }
        Subscribe {
            symbol,
            kind,
            interval_ms,
            filter: SubscriptionFilter::default(),
        }
    }

    /// L1 only: conflate deliveries to at most one per `ms` milliseconds (on top of the group's).
    ///
    /// # Panics
    /// If the subscription is not L1 or `ms` is negative.
    pub fn with_min_interval_ms(mut self, ms: i64) -> Self {
        assert!(
            self.kind == MarketDataKind::L1,
            "min_interval_ms is only supported on L1 subscriptions"
        );
        assert!(ms >= 0, "min_interval_ms must be >= 0");
        self.filter.min_interval_ms = Some(ms);
        self
    }

    /// L1 only: deliver only best-price changes (on top of the group's flag).
    ///
    /// # Panics
    /// If the subscription is not L1.
    pub fn price_changes_only(mut self) -> Self {
        assert!(
            self.kind == MarketDataKind::L1,
            "price_changes_only is only supported on L1 subscriptions"
        );
        self.filter.price_changes_only = true;
        self
    }
}

/// Request to place an order, as emitted by an agent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubmitOrder {
    /// Client-chosen order id, echoed in the reports.
    pub client_order_id: Arc<str>,
    /// Symbol to trade.
    pub symbol: Arc<str>,
    /// Order side.
    pub side: Side,
    /// Order type.
    pub otype: OrderType,
    /// Quantity in lots.
    pub quantity: i64,
    /// Limit price in ticks (limit orders).
    pub price: Option<i64>,
    /// Trigger price in ticks (stop orders).
    pub stop_price: Option<i64>,
    /// Time in force; `None` uses the exchange default.
    pub time_in_force: Option<TimeInForce>,
    /// Reject instead of taking liquidity.
    pub post_only: bool,
    /// `None` = use the exchange default.
    pub stp_mode: Option<StpMode>,
}

/// Something an agent asks the kernel to do after a callback.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// Start receiving a market-data stream.
    Subscribe(Subscribe),
    /// Arm a one-shot timer; `on_timer` is called with `timer_id` after `delay_ns`.
    SetTimer {
        /// Identifier passed back to `on_timer`.
        timer_id: Arc<str>,
        /// Delay in nanoseconds.
        delay_ns: i64,
    },
    /// Place an order.
    Submit(Box<SubmitOrder>),
    /// Cancel a resting order.
    Cancel {
        /// Symbol of the order.
        symbol: Arc<str>,
        /// Exchange-assigned order id.
        order_id: i64,
    },
    /// Amend the quantity and/or price of a resting order.
    Amend {
        /// Symbol of the order.
        symbol: Arc<str>,
        /// Exchange-assigned order id.
        order_id: i64,
        /// New quantity in lots, if changed.
        new_quantity: Option<i64>,
        /// New limit price in ticks, if changed.
        new_price: Option<i64>,
    },
}

/// A market-data event as delivered to an agent. `L1` carries no symbol (it is always the
/// exchange's symbol, see `Ctx::symbol`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MarketEvent {
    /// A public trade.
    Trade(Arc<PublicTrade>),
    /// A best-bid/ask quote.
    L1(L1Quote),
    /// An order-book delta.
    L2(Arc<L2Delta>),
    /// A print of the reference feed.
    Reference(Arc<ReferenceTrade>),
}
