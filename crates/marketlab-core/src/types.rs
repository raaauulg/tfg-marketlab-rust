//! Core value types shared by the engine, the exchange and the kernel.
//!
//! Prices are integer ticks, quantities integer lots, times integer nanoseconds. Every enum
//! has a canonical upper-case name (identical to its variant name in upper snake case) exposed
//! through `as_str` and parsed by `from_name`; those names are what logs and output files contain.

use std::fmt;
use std::sync::Arc;

macro_rules! str_enum {
    ($(#[$m:meta])* $name:ident { $($(#[$vm:meta])* $var:ident => $s:literal),+ $(,)? }) => {
        $(#[$m])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub enum $name { $($(#[$vm])* $var),+ }
        impl $name {
            /// The canonical upper-case name used in logs and files (identical to the member name).
            pub fn as_str(&self) -> &'static str {
                match self { $(Self::$var => $s),+ }
            }
            /// Parses a member name (`"FILLED"`, ...).
            pub fn from_name(s: &str) -> Option<Self> {
                match s { $($s => Some(Self::$var),)+ _ => None }
            }
        }
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(self.as_str()) }
        }
    };
}

str_enum!(
    /// Side of the book or of an order.
    Side {
        /// Bid side.
        Buy => "BUY",
        /// Ask side.
        Sell => "SELL",
    }
);
str_enum!(
    /// Order type.
    OrderType {
        /// Limit order with a price.
        Limit => "LIMIT",
        /// Market order: executes against the book at any price.
        Market => "MARKET",
        /// Stop order that becomes a market order when triggered.
        StopMarket => "STOP_MARKET",
        /// Stop order that becomes a limit order when triggered.
        StopLimit => "STOP_LIMIT",
    }
);
str_enum!(
    /// Time in force of a limit order.
    TimeInForce {
        /// Good till cancelled: the unfilled remainder rests in the book.
        Gtc => "GTC",
        /// Immediate or cancel: the unfilled remainder expires.
        Ioc => "IOC",
        /// Fill or kill: the order fills completely or not at all.
        Fok => "FOK",
    }
);
str_enum!(
    /// Self-trade prevention mode.
    StpMode {
        /// No prevention: an agent may trade against its own orders.
        None => "NONE",
        /// The incoming (taker) order is expired.
        ExpireTaker => "EXPIRE_TAKER",
        /// The resting (maker) order is expired.
        ExpireMaker => "EXPIRE_MAKER",
        /// Both the taker and the maker order are expired.
        ExpireBoth => "EXPIRE_BOTH",
    }
);
str_enum!(
    /// Lifecycle status carried by an execution report.
    OrderStatus {
        /// The order was accepted (and rests, if it has a remainder).
        Accepted => "ACCEPTED",
        /// The order was rejected; see the report reason.
        Rejected => "REJECTED",
        /// The order traded part of its quantity.
        PartiallyFilled => "PARTIALLY_FILLED",
        /// The order traded its whole quantity.
        Filled => "FILLED",
        /// The order was cancelled on request.
        Canceled => "CANCELED",
        /// The order expired (IOC/FOK remainder or self-trade prevention).
        Expired => "EXPIRED",
        /// The order was amended in place.
        Amended => "AMENDED",
        /// A stop order was triggered.
        Triggered => "TRIGGERED",
    }
);
str_enum!(
    /// Reason attached to a rejected order.
    RejectReason {
        /// Price is not a multiple of the tick size.
        InvalidTick => "INVALID_TICK",
        /// Quantity is not a multiple of the lot step.
        InvalidLot => "INVALID_LOT",
        /// Notional value is below the symbol minimum.
        BelowMinNotional => "BELOW_MIN_NOTIONAL",
        /// The account cannot lock the required funds.
        InsufficientBalance => "INSUFFICIENT_BALANCE",
        /// A post-only order would have crossed the book.
        PostOnlyWouldTake => "POST_ONLY_WOULD_TAKE",
        /// No liquidity to execute against (market order or FOK).
        NoLiquidity => "NO_LIQUIDITY",
        /// Cancel or amend of an order that is not resting.
        UnknownOrder => "UNKNOWN_ORDER",
        /// Malformed order or invalid amend.
        InvalidOrder => "INVALID_ORDER",
        /// The stop price is already on the triggered side of the market.
        StopWouldTriggerImmediately => "STOP_WOULD_TRIGGER_IMMEDIATELY",
    }
);

impl Side {
    /// The other side of the book.
    pub fn opposite(self) -> Side {
        match self {
            Side::Buy => Side::Sell,
            Side::Sell => Side::Buy,
        }
    }
}

impl Default for StpMode {
    /// `ExpireMaker`, the default of a bare [`Order`] (the exchange applies its own configured default).
    fn default() -> Self {
        StpMode::ExpireMaker
    }
}

/// An order as seen by the matching engine. `symbol` and `client_order_id` are `Arc<str>` so that
/// the many clones made by reports are cheap.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Order {
    /// Exchange-assigned order id.
    pub order_id: i64,
    /// Identifier chosen by the submitting agent.
    pub client_order_id: Arc<str>,
    /// Owner of the order.
    pub agent_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Buy or sell.
    pub side: Side,
    /// Order type.
    pub otype: OrderType,
    /// Quantity in lots (positive).
    pub quantity: i64,
    /// Creation time in nanoseconds.
    pub created_ns: i64,
    /// Limit price in ticks (limit and stop-limit orders only).
    pub price: Option<i64>,
    /// Trigger price in ticks (stop orders only).
    pub stop_price: Option<i64>,
    /// Time in force (required for limit orders; `None` or IOC otherwise).
    pub time_in_force: Option<TimeInForce>,
    /// Post-only flag (only valid on GTC limit orders).
    pub post_only: bool,
    /// Self-trade prevention mode.
    pub stp_mode: StpMode,
    /// Time the exchange accepted the order, once known.
    pub accepted_ns: Option<i64>,
    /// Id of the order this one replaces, for cancel-replace flows.
    pub replaces_order_id: Option<i64>,
}

impl Order {
    /// Checks the structural invariants of the order (positive quantity, price and stop price
    /// present exactly where the order type needs them, consistent time in force and post-only).
    /// Malformed orders must never reach the engine.
    ///
    /// # Errors
    /// Returns a description of the first violated invariant.
    pub fn validate(&self) -> Result<(), String> {
        if self.quantity <= 0 {
            return Err("quantity must be positive".into());
        }
        if self.created_ns < 0 {
            return Err("created_ns must not be negative".into());
        }
        if matches!(self.accepted_ns, Some(a) if a < 0) {
            return Err("accepted_ns must not be negative".into());
        }
        let is_limit = matches!(self.otype, OrderType::Limit | OrderType::StopLimit);
        let is_stop = matches!(self.otype, OrderType::StopMarket | OrderType::StopLimit);
        if is_limit {
            match self.price {
                None => return Err(format!("price is required for {} orders", self.otype)),
                Some(p) if p <= 0 => return Err("price must be positive".into()),
                _ => {}
            }
        } else if self.price.is_some() {
            return Err(format!("price must be None for {} orders", self.otype));
        }
        if is_stop {
            match self.stop_price {
                None => return Err(format!("stop_price is required for {} orders", self.otype)),
                Some(p) if p <= 0 => return Err("stop_price must be positive".into()),
                _ => {}
            }
        } else if self.stop_price.is_some() {
            return Err(format!("stop_price must be None for {} orders", self.otype));
        }
        if is_limit {
            if self.time_in_force.is_none() {
                return Err(format!("time_in_force is required for {} orders", self.otype));
            }
        } else if !matches!(self.time_in_force, None | Some(TimeInForce::Ioc)) {
            return Err(format!("time_in_force must be None or IOC for {} orders", self.otype));
        }
        if self.post_only && (self.otype != OrderType::Limit || self.time_in_force != Some(TimeInForce::Gtc)) {
            return Err("post_only is only valid on LIMIT orders with GTC".into());
        }
        Ok(())
    }
}

/// Engine-issued lifecycle report. `fee_paid`/`fee_asset` are filled in by the exchange.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutionReport {
    /// Order the report refers to.
    pub order_id: i64,
    /// Client id of the order (empty for orphan reports).
    pub client_order_id: Arc<str>,
    /// Owner of the order (-1 for orphan reports).
    pub agent_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Status after the event.
    pub status: OrderStatus,
    /// Event time in nanoseconds.
    pub time_ns: i64,
    /// Quantity filled by this event, in lots.
    pub last_filled_qty: i64,
    /// Price of this fill in ticks, if any.
    pub last_filled_price: Option<i64>,
    /// Total quantity filled so far, in lots.
    pub cumulative_filled_qty: i64,
    /// Quantity still open, in lots.
    pub remaining_qty: i64,
    /// Fee charged for this fill, in the smallest unit of `fee_asset`.
    pub fee_paid: i64,
    /// Asset the fee is charged in.
    pub fee_asset: Option<Arc<str>>,
    /// Reject reason, for rejected orders.
    pub reason: Option<RejectReason>,
    /// Trade the fill belongs to, if any.
    pub trade_id: Option<i64>,
    /// Order replaced by this one, if any.
    pub replaces_order_id: Option<i64>,
}

impl ExecutionReport {
    /// Report about `order` with all quantities zero.
    pub fn for_order(order: &Order, status: OrderStatus, time_ns: i64) -> Self {
        ExecutionReport {
            order_id: order.order_id,
            client_order_id: order.client_order_id.clone(),
            agent_id: order.agent_id,
            symbol: order.symbol.clone(),
            status,
            time_ns,
            last_filled_qty: 0,
            last_filled_price: None,
            cumulative_filled_qty: 0,
            remaining_qty: 0,
            fee_paid: 0,
            fee_asset: None,
            reason: None,
            trade_id: None,
            replaces_order_id: order.replaces_order_id,
        }
    }

    /// Report about no order at all (agent_id -1, empty client id), e.g. `UNKNOWN_ORDER`.
    pub fn orphan(symbol: &Arc<str>, order_id: i64, time_ns: i64, reason: RejectReason) -> Self {
        Self::orphan_for(symbol, order_id, -1, time_ns, reason)
    }

    /// Like [`ExecutionReport::orphan`] but attributed to `agent_id`.
    pub fn orphan_for(symbol: &Arc<str>, order_id: i64, agent_id: i64, time_ns: i64, reason: RejectReason) -> Self {
        ExecutionReport {
            order_id,
            client_order_id: Arc::from(""),
            agent_id,
            symbol: symbol.clone(),
            status: OrderStatus::Rejected,
            time_ns,
            last_filled_qty: 0,
            last_filled_price: None,
            cumulative_filled_qty: 0,
            remaining_qty: 0,
            fee_paid: 0,
            fee_asset: None,
            reason: Some(reason),
            trade_id: None,
            replaces_order_id: None,
        }
    }
}

/// A trade between a maker and a taker order, with identities.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trade {
    /// Sequential trade id.
    pub trade_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Execution price in ticks (the maker's price).
    pub price: i64,
    /// Executed quantity in lots.
    pub quantity: i64,
    /// Execution time in nanoseconds.
    pub time_ns: i64,
    /// Side of the taker order.
    pub aggressor_side: Side,
    /// Resting order id.
    pub maker_order_id: i64,
    /// Incoming order id.
    pub taker_order_id: i64,
    /// Owner of the resting order.
    pub maker_agent_id: i64,
    /// Owner of the incoming order.
    pub taker_agent_id: i64,
}

impl Trade {
    /// True when the buyer was the resting side (the aggressor sold).
    pub fn buyer_is_maker(&self) -> bool {
        self.aggressor_side == Side::Sell
    }
}

/// Identity-free trade message for market-data subscribers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicTrade {
    /// Sequential trade id.
    pub trade_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Execution price in ticks.
    pub price: i64,
    /// Executed quantity in lots.
    pub quantity: i64,
    /// Execution time in nanoseconds.
    pub time_ns: i64,
    /// Side of the aggressing order.
    pub aggressor_side: Side,
}

impl From<&Trade> for PublicTrade {
    fn from(t: &Trade) -> Self {
        PublicTrade {
            trade_id: t.trade_id,
            symbol: t.symbol.clone(),
            price: t.price,
            quantity: t.quantity,
            time_ns: t.time_ns,
            aggressor_side: t.aggressor_side,
        }
    }
}

/// A print of the exogenous reference feed (a real market replayed into the simulation).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReferenceTrade {
    /// Symbol of the reference market.
    pub symbol: Arc<str>,
    /// Print time in nanoseconds.
    pub time_ns: i64,
    /// Price in ticks.
    pub price: i64,
    /// Side of the aggressor.
    pub aggressor_side: Side,
}

/// One order-book level change; `quantity` is the aggregate after the change (0 = removed).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct L2Delta {
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Side of the changed level.
    pub side: Side,
    /// Price of the changed level, in ticks.
    pub price: i64,
    /// Aggregate quantity at the level after the change, in lots.
    pub quantity: i64,
    /// First book update id covered by this delta.
    pub first_update_id: i64,
    /// Last book update id covered by this delta.
    pub final_update_id: i64,
    /// Time of the change in nanoseconds.
    pub time_ns: i64,
}

/// Best bid/ask quote (Copy, shared by the kernel fan-out later).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct L1Quote {
    /// Best bid in ticks, if any.
    pub bid_price: Option<i64>,
    /// Quantity at the best bid, in lots.
    pub bid_qty: i64,
    /// Best ask in ticks, if any.
    pub ask_price: Option<i64>,
    /// Quantity at the best ask, in lots.
    pub ask_qty: i64,
    /// Quote time in nanoseconds.
    pub time_ns: i64,
}

/// Everything one engine/exchange call produced, in emission order.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EngineResult {
    /// Execution reports in emission order.
    pub reports: Vec<ExecutionReport>,
    /// Trades in emission order.
    pub trades: Vec<Trade>,
    /// Level changes in emission order.
    pub deltas: Vec<L2Delta>,
}

impl EngineResult {
    /// A result with a single report and nothing else.
    pub fn single(report: ExecutionReport) -> Self {
        EngineResult {
            reports: vec![report],
            trades: Vec::new(),
            deltas: Vec::new(),
        }
    }
}

/// Read-only snapshots of the book.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BookLevel {
    /// Level price in ticks.
    pub price: i64,
    /// Aggregate quantity at the level, in lots.
    pub quantity: i64,
}

/// Snapshot of an order resting in the book.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RestingOrder {
    /// Order id.
    pub order_id: i64,
    /// Owner of the order.
    pub agent_id: i64,
    /// Side of the order.
    pub side: Side,
    /// Limit price in ticks.
    pub price: i64,
    /// Open quantity in lots.
    pub remaining_qty: i64,
    /// Acceptance time in nanoseconds.
    pub accepted_ns: i64,
    /// Self-trade prevention mode.
    pub stp_mode: StpMode,
}

/// Trading rules of the single symbol the engine books.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SymbolSpec {
    /// Symbol name.
    pub symbol: Arc<str>,
    /// Tick size in price units.
    pub price_tick: i64,
    /// Lot step in quantity units.
    pub lot_step: i64,
    /// Minimum notional value of an order.
    pub min_notional: i64,
}

impl SymbolSpec {
    /// Builds a symbol specification.
    pub fn new(symbol: &str, price_tick: i64, lot_step: i64, min_notional: i64) -> Self {
        SymbolSpec {
            symbol: Arc::from(symbol),
            price_tick,
            lot_step,
            min_notional,
        }
    }
}
