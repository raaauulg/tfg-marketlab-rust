//! Own-order bookkeeping of the agents (two variants).

use super::num::signed;
use super::sizing::{base_fee_units, headroom_lots};
use marketlab_core::types::*;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Clone, Debug)]
struct OpenEntry {
    order_id: i64,
    remaining: i64,
    side: Option<Side>,
}

/// Variant A bookkeeping (ZI and Fundamentalist): own orders by `order_id` with the pending
/// (unreported) sends, applied fills and the executed position / base units.
#[derive(Clone, Debug)]
pub struct OrderBookA {
    prefix: String,
    counter: u64,
    pending: HashMap<Arc<str>, (Side, i64)>,
    /// Insertion-ordered (matters for the ZI random cancel).
    open: Vec<OpenEntry>,
    applied: HashMap<i64, i64>,
    /// Net executed position in lots.
    pub position: i64,
    /// Executed base-asset balance change in balance units, net of base-asset fees.
    pub base_units: i64,
    /// Total lots applied by `fill` (`filled_lots_gross` of the dead-band counters).
    pub gross_filled: i64,
    upl: i64,
    base_asset: Arc<str>,
}

impl OrderBookA {
    /// Creates an empty book; client order ids are `prefix` followed by a counter.
    pub fn new(prefix: String, upl: i64, base_asset: Arc<str>) -> Self {
        OrderBookA {
            prefix,
            counter: 0,
            pending: HashMap::new(),
            open: Vec::new(),
            applied: HashMap::new(),
            position: 0,
            base_units: 0,
            gross_filled: 0,
            upl,
            base_asset,
        }
    }

    /// Next client order id.
    pub fn next_cid(&mut self) -> Arc<str> {
        self.counter += 1;
        Arc::from(format!("{}{}", self.prefix, self.counter))
    }

    /// Registers an order that was sent but not yet acknowledged.
    pub fn add_pending(&mut self, cid: Arc<str>, side: Side, size: i64) {
        self.pending.insert(cid, (side, size));
    }

    /// Number of known open orders.
    pub fn n_open(&self) -> usize {
        self.open.len()
    }

    /// Exchange order ids of the open orders, in insertion order.
    pub fn open_order_ids(&self) -> Vec<i64> {
        self.open.iter().map(|e| e.order_id).collect()
    }

    /// Exchange order id of the `i`-th open order (insertion order).
    pub fn open_order_id_at(&self, i: usize) -> i64 {
        self.open[i].order_id
    }

    /// `(known, unknown)`: signed sum of pending and open orders of known side, and the sum of
    /// the open remainders of unknown side (absolute).
    pub fn known_and_unknown(&self) -> (i64, i64) {
        let mut known = 0;
        let mut unknown = 0;
        for (s, q) in self.pending.values() {
            known += signed(*s, *q);
        }
        for e in &self.open {
            match e.side {
                Some(s) => known += signed(s, e.remaining),
                None => unknown += e.remaining,
            }
        }
        (known, unknown)
    }

    /// `_net_open_exposure(candidate)`: unknown-side orders count in the candidate's direction.
    pub fn net_open_exposure(&self, cand: Side) -> i64 {
        let (k, u) = self.known_and_unknown();
        k + signed(cand, u)
    }

    /// Lots that can still be sent on `side` without exceeding `limit_lots` of inventory.
    pub fn room(&self, side: Side, limit_lots: i64) -> i64 {
        headroom_lots(
            side,
            self.base_units,
            self.net_open_exposure(side),
            limit_lots,
            self.upl,
        )
    }

    fn fill(&mut self, side: Side, q: i64) {
        self.position += signed(side, q);
        self.base_units += signed(side, q) * self.upl;
        self.gross_filled += q;
    }

    fn find(&self, oid: i64) -> Option<usize> {
        self.open.iter().position(|e| e.order_id == oid)
    }

    fn upsert(&mut self, oid: i64, remaining: i64, side: Option<Side>) {
        match self.find(oid) {
            Some(i) => {
                self.open[i].remaining = remaining;
                self.open[i].side = side;
            }
            None => self.open.push(OpenEntry {
                order_id: oid,
                remaining,
                side,
            }),
        }
    }

    fn remove(&mut self, oid: i64) {
        if let Some(i) = self.find(oid) {
            self.open.remove(i);
        }
    }

    /// Process one execution report (every report of the agent, in arrival order).
    pub fn on_report(&mut self, r: &ExecutionReport) {
        self.base_units -= base_fee_units(r, &self.base_asset);
        let is_open = matches!(r.status, OrderStatus::Accepted | OrderStatus::PartiallyFilled);
        let is_term = matches!(
            r.status,
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected
        );
        if !is_open && !is_term {
            return;
        }
        let oid = r.order_id;
        let side = match self.pending.get(&r.client_order_id) {
            Some((s, _)) => Some(*s),
            None => self.find(oid).and_then(|i| self.open[i].side),
        };
        let Some(side) = side else {
            if r.client_order_id.starts_with(&self.prefix) {
                return;
            }
            if r.status == OrderStatus::Accepted {
                self.upsert(oid, r.remaining_qty, None);
            } else if is_term {
                self.remove(oid);
            }
            return;
        };
        self.pending.remove(&r.client_order_id);
        let is_fill = matches!(r.status, OrderStatus::PartiallyFilled | OrderStatus::Filled);
        if is_fill && r.last_filled_qty > 0 {
            *self.applied.entry(oid).or_insert(0) += r.last_filled_qty;
            self.fill(side, r.last_filled_qty);
        }
        if is_open {
            self.upsert(oid, r.remaining_qty, Some(side));
        } else {
            let missing = r.cumulative_filled_qty - self.applied.remove(&oid).unwrap_or(0);
            if missing > 0 {
                self.fill(side, missing);
            }
            self.remove(oid);
        }
    }
}

// ----------------------------------------------------------------- own-order book (B)

/// Variant B bookkeeping (Noise and Chartist): MARKET orders tracked by `client_order_id`.
#[derive(Clone, Debug)]
pub struct InflightB {
    prefix: String,
    counter: u64,
    inflight: HashMap<Arc<str>, (Side, i64)>,
    applied: HashMap<Arc<str>, i64>,
    /// Net executed position in lots.
    pub position: i64,
    /// Executed base-asset balance change in balance units, net of base-asset fees.
    pub base_units: i64,
    upl: i64,
    base_asset: Arc<str>,
}

impl InflightB {
    /// Creates an empty book; client order ids are `prefix` followed by a counter.
    pub fn new(prefix: String, upl: i64, base_asset: Arc<str>) -> Self {
        InflightB {
            prefix,
            counter: 0,
            inflight: HashMap::new(),
            applied: HashMap::new(),
            position: 0,
            base_units: 0,
            upl,
            base_asset,
        }
    }

    /// Next client order id.
    pub fn next_cid(&mut self) -> Arc<str> {
        self.counter += 1;
        Arc::from(format!("{}{}", self.prefix, self.counter))
    }

    /// Registers a sent order.
    pub fn add(&mut self, cid: Arc<str>, side: Side, size: i64) {
        self.inflight.insert(cid, (side, size));
    }

    /// Signed lots of the orders still in flight.
    pub fn net_inflight(&self) -> i64 {
        self.inflight.values().map(|(s, q)| signed(*s, *q)).sum()
    }

    /// Lots that can still be sent on `side` without exceeding `limit_lots` of inventory.
    pub fn room(&self, side: Side, limit_lots: i64) -> i64 {
        headroom_lots(side, self.base_units, self.net_inflight(), limit_lots, self.upl)
    }

    fn apply(&mut self, side: Side, q: i64) {
        self.position += signed(side, q);
        self.base_units += signed(side, q) * self.upl;
    }

    /// Processes one execution report (every report of the agent, in arrival order).
    pub fn on_report(&mut self, r: &ExecutionReport) {
        self.base_units -= base_fee_units(r, &self.base_asset);
        let Some(&(side, _)) = self.inflight.get(&r.client_order_id) else {
            return;
        };
        let is_fill = matches!(r.status, OrderStatus::PartiallyFilled | OrderStatus::Filled);
        if is_fill && r.last_filled_qty > 0 {
            *self.applied.entry(r.client_order_id.clone()).or_insert(0) += r.last_filled_qty;
            self.apply(side, r.last_filled_qty);
        }
        if matches!(
            r.status,
            OrderStatus::Filled | OrderStatus::Expired | OrderStatus::Rejected | OrderStatus::Canceled
        ) {
            let missing = r.cumulative_filled_qty - self.applied.get(&r.client_order_id).copied().unwrap_or(0);
            if missing > 0 {
                self.apply(side, missing);
            }
            self.applied.remove(&r.client_order_id);
            self.inflight.remove(&r.client_order_id);
        }
    }
}
