//! The run's observer of the exchange calls: trade tape rows (fees taken from the fill reports of
//! the same result), signed fees per `(agent, asset)`, optional rejection counters and the
//! optional L1 change log. Observation only: it never touches the exchange.

use crate::outputs::{L1Writer, TapeRow};
use marketlab_core::exchange::SimulatedExchange;
use marketlab_core::kernel::ExchangeTap;
use marketlab_core::types::{EngineResult, OrderStatus, Side};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

#[derive(Default)]
pub struct RunTap {
    pub recorded: Vec<TapeRow>,
    /// Signed fees per `(agent_id, asset)` over the whole run.
    pub fees_by_agent: BTreeMap<(i64, String), i64>,
    /// `Some` only when some market maker has `maker_only`: REJECTED reports per
    /// `(agent_id, reason)`.
    pub rejections: Option<BTreeMap<(i64, String), u64>>,
    pub l1: Option<L1Writer>,
    pub error: Option<String>,
}

impl RunTap {
    pub fn new(count_rejections: bool) -> Self {
        RunTap {
            rejections: count_rejections.then(BTreeMap::new),
            ..Default::default()
        }
    }

    pub fn drain_trades(&mut self) -> Vec<TapeRow> {
        std::mem::take(&mut self.recorded)
    }

    /// Reads the book's L1 into the change log (no-op when the log is off).
    pub fn observe_l1(&mut self, ts_ns: i64, exchange: &SimulatedExchange) {
        let Some(l1) = self.l1.as_mut() else { return };
        let book = exchange.book();
        let bid = book.best_bid();
        let ask = book.best_ask();
        let bid_qty = bid.map(|p| book.level_quantity(Side::Buy, p));
        let ask_qty = ask.map(|p| book.level_quantity(Side::Sell, p));
        l1.observe(ts_ns, bid, bid_qty, ask, ask_qty);
    }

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
                .fees_by_agent
                .entry((t.maker_agent_id, maker_asset.to_string()))
                .or_insert(0) += maker_fee;
            *self
                .fees_by_agent
                .entry((t.taker_agent_id, taker_asset.to_string()))
                .or_insert(0) += taker_fee;
            self.recorded.push(TapeRow {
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
            });
        }
    }
}

impl ExchangeTap for RunTap {
    fn after_call(&mut self, event_ns: i64, requester: i64, result: &EngineResult, exchange: &SimulatedExchange) {
        if let Some(rej) = self.rejections.as_mut() {
            for r in &result.reports {
                if let (OrderStatus::Rejected, Some(reason)) = (r.status, r.reason) {
                    // an ownerless report answers a cancel/amend of a vanished order: it counts
                    // for the requester
                    let owner = if r.agent_id < 0 { requester } else { r.agent_id };
                    *rej.entry((owner, reason.as_str().to_string())).or_insert(0) += 1;
                }
            }
        }
        self.record(result);
        self.observe_l1(event_ns, exchange);
        if let Some(l1) = &self.l1 {
            if let Some(e) = &l1.error {
                self.error.get_or_insert(e.clone());
            }
        }
    }
}
