//! The world's observer of the exchange ([`ExchangeTap`]): observation only, it never touches the
//! exchange and nothing it records feeds back into the simulation, so installing it does not change
//! the event log.
//!
//! It keeps two things:
//!
//! * the trade tape as the simulator's own observer records it (same values as the rows of
//!   `trades.parquet`), encoded for the economic hash and folded into a running trajectory digest;
//! * a queue of what happened since the last drain ([`TapBatch`]): every trade with the ids of maker
//!   and taker and the touch just before the call that produced it, the L2 level changes, the reference
//!   prints, the exchange calls by kind and requester, the rejections and the reports of the seats. The
//!   caller drains the queue at every step boundary.
//!
//! The observer does not see the initial liquidity: it is placed against the exchange before the
//! kernel exists. A consumer takes the book at `t = 0` from the exchange itself.

use crate::econ::TradeRow;
use marketlab_core::exchange::SimulatedExchange;
use marketlab_core::kernel::{CallKind, ExchangeTap, ReferenceFeed};
use marketlab_core::types::{EngineResult, ExecutionReport, OrderStatus, RejectReason, Side};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// How much the observer of a world records.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TapMode {
    /// No observer is installed: no economic hash, no trajectory digest, no queue.
    Off,
    /// Only the trade tape (economic hash and trajectory digest).
    Hashes,
    /// The trade tape and the queue of events.
    #[default]
    Full,
}

/// Best bid and ask with their sizes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Touch {
    /// Best bid in ticks, if any.
    pub bid: Option<i64>,
    /// Quantity at the best bid, in lots (0 without a bid).
    pub bid_qty: i64,
    /// Best ask in ticks, if any.
    pub ask: Option<i64>,
    /// Quantity at the best ask, in lots (0 without an ask).
    pub ask_qty: i64,
}

impl Touch {
    /// The touch of `exchange`'s book right now.
    pub fn of(exchange: &SimulatedExchange) -> Self {
        let book = exchange.book();
        let (bid, ask) = (book.best_bid(), book.best_ask());
        Touch {
            bid,
            bid_qty: bid.map_or(0, |p| book.level_quantity(Side::Buy, p)),
            ask,
            ask_qty: ask.map_or(0, |p| book.level_quantity(Side::Sell, p)),
        }
    }
}

/// One trade, never merged with another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TradeEv {
    /// Sequential trade id.
    pub trade_id: i64,
    /// Execution time in nanoseconds.
    pub time_ns: i64,
    /// Execution price in ticks.
    pub price: i64,
    /// Executed quantity in lots.
    pub qty: i64,
    /// Side of the taker order.
    pub aggressor: Side,
    /// Owner of the resting order.
    pub maker_agent: i64,
    /// Owner of the incoming order.
    pub taker_agent: i64,
    /// Resting order id.
    pub maker_order: i64,
    /// Incoming order id.
    pub taker_order: i64,
    /// Touch just before the exchange call that produced the trade.
    pub pre: Touch,
}

/// One order-book level change; `qty` is the aggregate at the level after the change (0 = removed).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LevelDelta {
    /// Time of the change in nanoseconds.
    pub time_ns: i64,
    /// Side of the level.
    pub side: Side,
    /// Price of the level in ticks.
    pub price: i64,
    /// Aggregate quantity after the change, in lots.
    pub qty: i64,
}

/// One print of a reference (perpetual) feed, as dispatched by the kernel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RefPrint {
    /// Dispatch instant in nanoseconds.
    pub time_ns: i64,
    /// Index of the feed in the world.
    pub feed: u16,
    /// Index of the print in the feed.
    pub index: u32,
    /// Print price in ticks.
    pub price: i64,
    /// +1 buyer aggressor, -1 seller.
    pub sign: i8,
}

/// One rejected request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RejectEv {
    /// Time of the rejection in nanoseconds.
    pub time_ns: i64,
    /// Agent the rejection counts for: the owner of the order or, for a cancel or amend of an order
    /// that no longer rests, the requester.
    pub agent: i64,
    /// Why the request was rejected.
    pub reason: RejectReason,
}

/// Number of [`CallKind`] values.
pub const CALL_KINDS: usize = 4;

/// Dense index of a call kind: 0 submit, 1 cancel, 2 amend, 3 withdrawal.
pub fn call_kind_index(kind: CallKind) -> usize {
    match kind {
        CallKind::Submit => 0,
        CallKind::Cancel => 1,
        CallKind::Amend => 2,
        CallKind::Withdrawal => 3,
    }
}

/// Exchange calls counted by requester and kind.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FlowCounts {
    /// Calls of the agents with a non-negative id: `by_agent[id][call_kind_index(kind)]`.
    pub by_agent: Vec<[u64; CALL_KINDS]>,
    /// Calls of every other requester (the owner of the initial liquidity).
    pub other: [u64; CALL_KINDS],
}

impl FlowCounts {
    fn add(&mut self, requester: i64, kind: CallKind) {
        let k = call_kind_index(kind);
        match usize::try_from(requester) {
            Ok(i) => {
                if self.by_agent.len() <= i {
                    self.by_agent.resize(i + 1, [0; CALL_KINDS]);
                }
                self.by_agent[i][k] += 1;
            }
            Err(_) => self.other[k] += 1,
        }
    }

    /// Total number of calls of each kind.
    pub fn totals(&self) -> [u64; CALL_KINDS] {
        let mut t = self.other;
        for a in &self.by_agent {
            for k in 0..CALL_KINDS {
                t[k] += a[k];
            }
        }
        t
    }
}

/// Everything the observer queued since the last drain, in the order it happened.
#[derive(Clone, Debug, Default)]
pub struct TapBatch {
    /// Trades.
    pub trades: Vec<TradeEv>,
    /// Level changes, unmerged (see [`merge_deltas`]).
    pub deltas: Vec<LevelDelta>,
    /// Reference prints.
    pub prints: Vec<RefPrint>,
    /// Rejections.
    pub rejections: Vec<RejectEv>,
    /// Exchange calls by requester and kind.
    pub flow: FlowCounts,
    /// Execution reports addressed to the seats.
    pub seat_reports: Vec<ExecutionReport>,
}

impl TapBatch {
    /// Whether nothing was queued.
    pub fn is_empty(&self) -> bool {
        self.trades.is_empty()
            && self.deltas.is_empty()
            && self.prints.is_empty()
            && self.rejections.is_empty()
            && self.seat_reports.is_empty()
            && self.flow.totals() == [0; CALL_KINDS]
    }
}

/// Merges level changes by `(side, price)`: the last change of a level wins and keeps its time. The
/// result is ordered by the position of the first change of each level, so merging is deterministic.
/// Applying the merged changes to a book mirror gives the same book as applying all of them.
pub fn merge_deltas(deltas: &[LevelDelta]) -> Vec<LevelDelta> {
    let mut slot: HashMap<(Side, i64), usize> = HashMap::with_capacity(deltas.len().min(1024));
    let mut out: Vec<LevelDelta> = Vec::new();
    for d in deltas {
        match slot.get(&(d.side, d.price)) {
            Some(&i) => out[i] = *d,
            None => {
                slot.insert((d.side, d.price), out.len());
                out.push(*d);
            }
        }
    }
    out
}

/// Running totals of the observer since `t = 0`.
///
/// What is counted depends on the [`TapMode`]: `trades` and `fees_by_agent` are counted with
/// [`TapMode::Hashes`] and [`TapMode::Full`] (they come from the trade tape the hashes need); `deltas`,
/// `prints`, `flow` and `rejections` only with [`TapMode::Full`], and stay zero or empty with
/// [`TapMode::Hashes`].
#[derive(Clone, Debug, Default)]
pub struct TapTotals {
    /// Number of trades (`Hashes` and `Full`).
    pub trades: u64,
    /// Number of level changes (`Full` only).
    pub deltas: u64,
    /// Number of reference prints dispatched (`Full` only).
    pub prints: u64,
    /// Exchange calls by requester and kind (`Full` only).
    pub flow: FlowCounts,
    /// Rejections per `(agent, reason)`, attributed as in [`RejectEv::agent`] (`Full` only).
    pub rejections: BTreeMap<(i64, RejectReason), u64>,
    /// Signed fees per `(agent, asset)` (`Hashes` and `Full`).
    pub fees_by_agent: BTreeMap<(i64, String), i64>,
}

/// The observer of one world. See the module documentation.
#[derive(Clone)]
pub struct LiveTap {
    queue_events: bool,
    first_seat_id: i64,
    feeds: Vec<ReferenceFeed>,
    /// Touch captured by `before_call` for the call being served.
    pre: Touch,
    /// Encoded trade rows since `t = 0` (see [`TradeRow::encode`]).
    trade_bytes: Vec<u8>,
    trajectory: Sha256,
    row_buf: Vec<u8>,
    totals: TapTotals,
    batch: TapBatch,
}

impl LiveTap {
    /// An observer for a world whose seats have the ids `first_seat_id..` and whose reference feeds
    /// are `feeds` (in kernel order). `queue_events` turns the event queue on.
    pub fn new(queue_events: bool, first_seat_id: i64, feeds: Vec<ReferenceFeed>) -> Self {
        LiveTap {
            queue_events,
            first_seat_id,
            feeds,
            pre: Touch::default(),
            trade_bytes: Vec::new(),
            trajectory: Sha256::new(),
            row_buf: Vec::with_capacity(128),
            totals: TapTotals::default(),
            batch: TapBatch::default(),
        }
    }

    /// Takes everything queued since the last drain.
    pub fn drain(&mut self) -> TapBatch {
        std::mem::take(&mut self.batch)
    }

    /// Running totals since `t = 0`.
    pub fn totals(&self) -> &TapTotals {
        &self.totals
    }

    /// The encoded trade rows since `t = 0`, for [`crate::econ::economic_hash`].
    pub fn trade_bytes(&self) -> &[u8] {
        &self.trade_bytes
    }

    /// SHA-256 of the encoded trade rows since `t = 0`: two worlds with the same digest have traded
    /// the same quantities at the same prices and instants between the same orders and agents.
    pub fn trajectory_digest(&self) -> [u8; 32] {
        self.trajectory.clone().finalize().into()
    }

    // Adapted from marketlab-host/src/tap.rs:47-94 (`RunTap::record`): the same fee lookup in the fill
    // reports of the result, the same accumulation of signed fees and the same row values; the row is
    // encoded and hashed here instead of being kept for the parquet writer.
    fn record(&mut self, result: &EngineResult) {
        if result.trades.is_empty() {
            return;
        }
        let mut fills: HashMap<(i64, i64), (i64, Arc<str>)> = HashMap::new();
        for r in &result.reports {
            if let (Some(tid), OrderStatus::Filled | OrderStatus::PartiallyFilled) = (r.trade_id, r.status) {
                let asset = r
                    .fee_asset
                    .clone()
                    .expect("the exchange always stamps the fee asset of a fill");
                fills.insert((tid, r.order_id), (r.fee_paid, asset));
            }
        }
        for t in &result.trades {
            let (maker_fee, maker_asset) = fills
                .get(&(t.trade_id, t.maker_order_id))
                .cloned()
                .unwrap_or_else(|| panic!("no fill report of order {} for trade {}", t.maker_order_id, t.trade_id));
            let (taker_fee, taker_asset) = fills
                .get(&(t.trade_id, t.taker_order_id))
                .cloned()
                .unwrap_or_else(|| panic!("no fill report of order {} for trade {}", t.taker_order_id, t.trade_id));
            *self
                .totals
                .fees_by_agent
                .entry((t.maker_agent_id, maker_asset.to_string()))
                .or_insert(0) += maker_fee;
            *self
                .totals
                .fees_by_agent
                .entry((t.taker_agent_id, taker_asset.to_string()))
                .or_insert(0) += taker_fee;
            let row = TradeRow {
                trade_id: t.trade_id,
                time_ns: t.time_ns,
                price_ticks: t.price,
                qty_lots: t.quantity,
                buyer_is_maker: t.aggressor_side == Side::Sell,
                maker_order_id: t.maker_order_id,
                taker_order_id: t.taker_order_id,
                maker_agent_id: t.maker_agent_id,
                taker_agent_id: t.taker_agent_id,
                maker_fee,
                maker_fee_asset: maker_asset,
                taker_fee,
                taker_fee_asset: taker_asset,
            };
            self.row_buf.clear();
            row.encode(&mut self.row_buf);
            self.trajectory.update(&self.row_buf);
            self.trade_bytes.extend_from_slice(&self.row_buf);
            self.totals.trades += 1;
            if self.queue_events {
                self.batch.trades.push(TradeEv {
                    trade_id: t.trade_id,
                    time_ns: t.time_ns,
                    price: t.price,
                    qty: t.quantity,
                    aggressor: t.aggressor_side,
                    maker_agent: t.maker_agent_id,
                    taker_agent: t.taker_agent_id,
                    maker_order: t.maker_order_id,
                    taker_order: t.taker_order_id,
                    pre: self.pre,
                });
            }
        }
    }
}

impl ExchangeTap for LiveTap {
    fn before_call(&mut self, _event_ns: i64, requester: i64, kind: CallKind, exchange: &SimulatedExchange) {
        if !self.queue_events {
            return;
        }
        self.pre = Touch::of(exchange);
        self.totals.flow.add(requester, kind);
        self.batch.flow.add(requester, kind);
    }

    fn after_call(&mut self, event_ns: i64, requester: i64, result: &EngineResult, _exchange: &SimulatedExchange) {
        self.record(result);
        if !self.queue_events {
            return;
        }
        for r in &result.reports {
            if let (OrderStatus::Rejected, Some(reason)) = (r.status, r.reason) {
                // an ownerless report answers a cancel/amend of a vanished order: it counts for the
                // requester (same attribution as marketlab-host/src/tap.rs:99-108)
                let agent = if r.agent_id < 0 { requester } else { r.agent_id };
                *self.totals.rejections.entry((agent, reason)).or_insert(0) += 1;
                self.batch.rejections.push(RejectEv {
                    time_ns: event_ns,
                    agent,
                    reason,
                });
            }
            if r.agent_id >= self.first_seat_id {
                self.batch.seat_reports.push(r.clone());
            }
        }
        self.totals.deltas += result.deltas.len() as u64;
        for d in &result.deltas {
            self.batch.deltas.push(LevelDelta {
                time_ns: d.time_ns,
                side: d.side,
                price: d.price,
                qty: d.quantity,
            });
        }
    }

    fn feed_tick(&mut self, time_ns: i64, symbol: &str, index: usize) {
        if !self.queue_events {
            return;
        }
        self.totals.prints += 1;
        if let Some((i, feed)) = self.feeds.iter().enumerate().find(|(_, f)| &*f.symbol == symbol) {
            self.batch.prints.push(RefPrint {
                time_ns,
                feed: i as u16,
                index: index as u32,
                price: feed.price_ticks[index],
                sign: if feed.sign[index] > 0 { 1 } else { -1 },
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(time_ns: i64, side: Side, price: i64, qty: i64) -> LevelDelta {
        LevelDelta {
            time_ns,
            side,
            price,
            qty,
        }
    }

    #[test]
    fn merging_keeps_the_last_change_of_each_level() {
        let raw = [
            d(1, Side::Buy, 100, 5),
            d(2, Side::Sell, 101, 7),
            d(3, Side::Buy, 100, 0),
            d(4, Side::Buy, 99, 2),
            d(5, Side::Sell, 101, 9),
            d(6, Side::Buy, 100, 4),
        ];
        let merged = merge_deltas(&raw);
        assert_eq!(
            merged,
            [
                d(6, Side::Buy, 100, 4),
                d(5, Side::Sell, 101, 9),
                d(4, Side::Buy, 99, 2)
            ]
        );
        assert!(merge_deltas(&[]).is_empty());
    }

    #[test]
    fn flow_counts_split_agents_from_the_liquidity_owner() {
        let mut f = FlowCounts::default();
        f.add(2, CallKind::Submit);
        f.add(2, CallKind::Cancel);
        f.add(0, CallKind::Amend);
        f.add(-1000, CallKind::Withdrawal);
        assert_eq!(f.by_agent.len(), 3);
        assert_eq!(f.by_agent[2], [1, 1, 0, 0]);
        assert_eq!(f.by_agent[0], [0, 0, 1, 0]);
        assert_eq!(f.other, [0, 0, 0, 1]);
        assert_eq!(f.totals(), [1, 1, 1, 1]);
    }
}
