//! Price-time order book. Each side is a `BTreeMap<price, Level>`; each level is an intrusive
//! doubly linked FIFO over a slab of nodes, so cancel/fill/amend are O(1) after the O(log L)
//! level lookup. Pending stops live outside the book. All state is plain data (`Clone`).

use std::collections::{btree_map, BTreeMap, BTreeSet};

use crate::fxhash::FxHashMap;

use crate::types::{BookLevel, Order, RestingOrder, Side};

const NIL: u32 = u32::MAX;

/// Handle of a resting node inside the slab. Valid until the node is unlinked.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct NodeId(u32);

/// A resting order in the slab with its queue links.
#[derive(Clone, Debug)]
pub(crate) struct Node {
    /// The order as accepted.
    pub order: Order,
    /// Acceptance time in nanoseconds.
    pub accepted_ns: i64,
    /// Open quantity in lots.
    pub remaining_qty: i64,
    /// Total filled quantity of the order (including what it traded as taker before resting).
    pub filled_qty: i64,
    prev: u32,
    next: u32,
}

#[derive(Clone, Debug)]
struct Level {
    quantity: i64,
    head: u32,
    tail: u32,
}

/// The price-time book of one symbol: resting orders by level plus pending stop orders.
#[derive(Clone, Debug)]
pub struct OrderBook {
    /// Symbol the book belongs to.
    symbol: std::sync::Arc<str>,
    bids: BTreeMap<i64, Level>,
    asks: BTreeMap<i64, Level>,
    nodes: Vec<Option<Node>>,
    free: Vec<u32>,
    index: FxHashMap<i64, u32>,
    /// Pending stops by id, with an insertion sequence number.
    stops: FxHashMap<i64, (u64, Order)>,
    stop_seq: u64,
    buy_stops: BTreeSet<(i64, i64)>,
    sell_stops: BTreeSet<(i64, i64)>,
}

enum LevelIter<'a> {
    Bids(std::iter::Rev<btree_map::Iter<'a, i64, Level>>),
    Asks(btree_map::Iter<'a, i64, Level>),
}

impl<'a> Iterator for LevelIter<'a> {
    type Item = (&'a i64, &'a Level);
    fn next(&mut self) -> Option<Self::Item> {
        match self {
            LevelIter::Bids(i) => i.next(),
            LevelIter::Asks(i) => i.next(),
        }
    }
}

/// Lazy iterator over the opposite-side resting nodes an order could cross (best price first,
/// FIFO within a level), stopping at the limit price. Read-only.
pub(crate) struct PreviewNodes<'a> {
    book: &'a OrderBook,
    levels: LevelIter<'a>,
    order_side: Side,
    limit: Option<i64>,
    cur: u32,
    done: bool,
}

impl<'a> Iterator for PreviewNodes<'a> {
    type Item = &'a Node;
    fn next(&mut self) -> Option<&'a Node> {
        if self.done {
            return None;
        }
        loop {
            if self.cur != NIL {
                let node = self.book.nodes[self.cur as usize].as_ref().expect("live node");
                self.cur = node.next;
                return Some(node);
            }
            let (price, level) = self.levels.next()?;
            if let Some(limit) = self.limit {
                let beyond = match self.order_side {
                    Side::Buy => *price > limit,
                    Side::Sell => *price < limit,
                };
                if beyond {
                    self.done = true;
                    return None;
                }
            }
            self.cur = level.head;
        }
    }
}

impl OrderBook {
    /// Creates an empty book for `symbol`.
    pub fn new(symbol: std::sync::Arc<str>) -> Self {
        OrderBook {
            symbol,
            bids: BTreeMap::new(),
            asks: BTreeMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            index: FxHashMap::default(),
            stops: FxHashMap::default(),
            stop_seq: 0,
            buy_stops: BTreeSet::new(),
            sell_stops: BTreeSet::new(),
        }
    }

    /// Symbol the book belongs to.
    pub fn symbol(&self) -> &str {
        &self.symbol
    }

    // ---- read-only view -------------------------------------------------------------------

    /// Highest bid price in ticks, if any.
    pub fn best_bid(&self) -> Option<i64> {
        self.bids.keys().next_back().copied()
    }

    /// Lowest ask price in ticks, if any.
    pub fn best_ask(&self) -> Option<i64> {
        self.asks.keys().next().copied()
    }

    /// Best price of `side` (highest bid or lowest ask).
    pub fn best_price(&self, side: Side) -> Option<i64> {
        match side {
            Side::Buy => self.best_bid(),
            Side::Sell => self.best_ask(),
        }
    }

    /// Bid levels, best (highest) first.
    pub fn bid_levels(&self) -> Vec<BookLevel> {
        self.bids
            .iter()
            .rev()
            .map(|(p, l)| BookLevel {
                price: *p,
                quantity: l.quantity,
            })
            .collect()
    }

    /// Ask levels, best (lowest) first.
    pub fn ask_levels(&self) -> Vec<BookLevel> {
        self.asks
            .iter()
            .map(|(p, l)| BookLevel {
                price: *p,
                quantity: l.quantity,
            })
            .collect()
    }

    /// Number of price levels on `side`.
    pub fn n_levels(&self, side: Side) -> usize {
        self.side_map(side).len()
    }

    /// Resting orders at `(side, price)` in FIFO order.
    pub fn level_orders(&self, side: Side, price: i64) -> Vec<RestingOrder> {
        let mut out = Vec::new();
        if let Some(level) = self.side_map(side).get(&price) {
            let mut cur = level.head;
            while cur != NIL {
                let n = self.node_at(cur);
                out.push(Self::resting(n));
                cur = n.next;
            }
        }
        out
    }

    /// Snapshot of the resting order `order_id`, if it rests in the book.
    pub fn get_order(&self, order_id: i64) -> Option<RestingOrder> {
        self.index.get(&order_id).map(|&i| Self::resting(self.node_at(i)))
    }

    /// Pending stops in insertion (arrival) order.
    pub fn stop_orders(&self) -> Vec<&Order> {
        let mut v: Vec<&(u64, Order)> = self.stops.values().collect();
        v.sort_by_key(|(seq, _)| *seq);
        v.into_iter().map(|(_, o)| o).collect()
    }

    /// Number of pending stop orders.
    pub fn n_stops(&self) -> usize {
        self.stops.len()
    }

    /// Number of resting limit orders.
    pub fn n_resting(&self) -> usize {
        self.index.len()
    }

    fn resting(n: &Node) -> RestingOrder {
        RestingOrder {
            order_id: n.order.order_id,
            agent_id: n.order.agent_id,
            side: n.order.side,
            price: n.order.price.expect("resting order has a price"),
            remaining_qty: n.remaining_qty,
            accepted_ns: n.accepted_ns,
            stp_mode: n.order.stp_mode,
        }
    }

    // ---- engine helpers -------------------------------------------------------------------

    fn side_map(&self, side: Side) -> &BTreeMap<i64, Level> {
        match side {
            Side::Buy => &self.bids,
            Side::Sell => &self.asks,
        }
    }

    fn side_map_mut(&mut self, side: Side) -> &mut BTreeMap<i64, Level> {
        match side {
            Side::Buy => &mut self.bids,
            Side::Sell => &mut self.asks,
        }
    }

    fn node_at(&self, i: u32) -> &Node {
        self.nodes[i as usize].as_ref().expect("live node")
    }

    pub(crate) fn node(&self, id: NodeId) -> &Node {
        self.node_at(id.0)
    }

    /// FIFO head at `(side, price)`.
    pub(crate) fn front_node(&self, side: Side, price: i64) -> Option<NodeId> {
        self.side_map(side).get(&price).map(|l| NodeId(l.head))
    }

    /// Aggregate resting quantity at `(side, price)` (0 if the level is absent).
    pub fn level_quantity(&self, side: Side, price: i64) -> i64 {
        self.side_map(side).get(&price).map_or(0, |l| l.quantity)
    }

    pub(crate) fn get_node(&self, order_id: i64) -> Option<NodeId> {
        self.index.get(&order_id).map(|&i| NodeId(i))
    }

    /// The pending stop order `order_id`, if any.
    pub fn get_stop(&self, order_id: i64) -> Option<&Order> {
        self.stops.get(&order_id).map(|(_, o)| o)
    }

    /// Opposite-side nodes `order_side` could cross, best price first, up to `limit`.
    pub(crate) fn preview_nodes(&self, order_side: Side, limit: Option<i64>) -> PreviewNodes<'_> {
        let opp = order_side.opposite();
        let levels = match opp {
            Side::Buy => LevelIter::Bids(self.bids.iter().rev()),
            Side::Sell => LevelIter::Asks(self.asks.iter()),
        };
        PreviewNodes {
            book: self,
            levels,
            order_side,
            limit,
            cur: NIL,
            done: false,
        }
    }

    // ---- mutation (engine only) -----------------------------------------------------------

    /// Appends `order` at the back of its level's queue with `quantity` remaining.
    pub(crate) fn insert_resting(&mut self, order: Order, accepted_ns: i64, quantity: i64, filled_qty: i64) {
        let price = order.price.expect("resting order has a price");
        let side = order.side;
        let order_id = order.order_id;
        let node = Node {
            order,
            accepted_ns,
            remaining_qty: quantity,
            filled_qty,
            prev: NIL,
            next: NIL,
        };
        let slot = match self.free.pop() {
            Some(s) => {
                self.nodes[s as usize] = Some(node);
                s
            }
            None => {
                self.nodes.push(Some(node));
                (self.nodes.len() - 1) as u32
            }
        };
        let level = self.side_map_mut(side).entry(price).or_insert(Level {
            quantity: 0,
            head: NIL,
            tail: NIL,
        });
        let old_tail = level.tail;
        if old_tail != NIL {
            level.tail = slot;
        } else {
            level.head = slot;
            level.tail = slot;
        }
        level.quantity += quantity;
        if old_tail != NIL {
            self.nodes[old_tail as usize].as_mut().unwrap().next = slot;
            self.nodes[slot as usize].as_mut().unwrap().prev = old_tail;
        }
        self.index.insert(order_id, slot);
    }

    /// Reduces `node` by `qty` traded lots; unlinks it once fully filled. Returns
    /// `(remaining_qty, filled_qty)` after the fill (the node may no longer exist).
    pub(crate) fn fill_node(&mut self, id: NodeId, qty: i64) -> (i64, i64) {
        let (side, price, remaining, filled) = {
            let n = self.nodes[id.0 as usize].as_mut().expect("live node");
            n.remaining_qty -= qty;
            n.filled_qty += qty;
            (n.order.side, n.order.price.unwrap(), n.remaining_qty, n.filled_qty)
        };
        self.side_map_mut(side).get_mut(&price).expect("level").quantity -= qty;
        if remaining == 0 {
            self.unlink(id.0);
        }
        (remaining, filled)
    }

    /// In-place quantity reduction keeping the queue position.
    pub(crate) fn reduce_node(&mut self, id: NodeId, new_quantity: i64) {
        let (side, price, diff) = {
            let n = self.nodes[id.0 as usize].as_mut().expect("live node");
            let diff = n.remaining_qty - new_quantity;
            n.remaining_qty = new_quantity;
            (n.order.side, n.order.price.unwrap(), diff)
        };
        self.side_map_mut(side).get_mut(&price).expect("level").quantity -= diff;
    }

    /// Fully removes a live node (cancel, STP expiry, amend cancel-half).
    pub(crate) fn remove_node(&mut self, id: NodeId) {
        let (side, price, rem) = {
            let n = self.node_at(id.0);
            (n.order.side, n.order.price.unwrap(), n.remaining_qty)
        };
        self.side_map_mut(side).get_mut(&price).expect("level").quantity -= rem;
        self.unlink(id.0);
    }

    fn unlink(&mut self, i: u32) {
        let node = self.nodes[i as usize].take().expect("live node");
        let side = node.order.side;
        let price = node.order.price.unwrap();
        if node.prev != NIL {
            self.nodes[node.prev as usize].as_mut().unwrap().next = node.next;
        }
        if node.next != NIL {
            self.nodes[node.next as usize].as_mut().unwrap().prev = node.prev;
        }
        let map = self.side_map_mut(side);
        let level = map.get_mut(&price).expect("level");
        if node.prev == NIL {
            level.head = node.next;
        }
        if node.next == NIL {
            level.tail = node.prev;
        }
        if level.head == NIL {
            map.remove(&price);
        }
        self.index.remove(&node.order.order_id);
        self.free.push(i);
    }

    /// Registers a pending stop order.
    ///
    /// # Panics
    /// Panics if the order has no stop price.
    pub(crate) fn add_stop(&mut self, order: Order) {
        let sp = order.stop_price.expect("stop has stop_price");
        let id = order.order_id;
        match order.side {
            Side::Buy => self.buy_stops.insert((sp, id)),
            Side::Sell => self.sell_stops.insert((sp, id)),
        };
        self.stop_seq += 1;
        self.stops.insert(id, (self.stop_seq, order));
    }

    /// Removes and returns the pending stop `order_id`.
    ///
    /// # Panics
    /// Panics if no such stop is pending.
    pub(crate) fn remove_stop(&mut self, order_id: i64) -> Order {
        let (_, order) = self.stops.remove(&order_id).expect("pending stop");
        let sp = order.stop_price.unwrap();
        match order.side {
            Side::Buy => self.buy_stops.remove(&(sp, order_id)),
            Side::Sell => self.sell_stops.remove(&(sp, order_id)),
        };
        order
    }

    /// BUY stop triggers when `last >= stop_price`, SELL when `last <= stop_price`.
    pub(crate) fn stop_is_triggered(side: Side, stop_price: i64, last_trade_price: i64) -> bool {
        match side {
            Side::Buy => last_trade_price >= stop_price,
            Side::Sell => last_trade_price <= stop_price,
        }
    }

    /// Ids of pending stops that `last_trade_price` triggers, ordered by order_id.
    pub(crate) fn qualifying_stops(&self, last_trade_price: i64) -> Vec<i64> {
        let mut ids: Vec<i64> = Vec::new();
        for &(_, id) in self.buy_stops.range(..(last_trade_price.saturating_add(1), i64::MIN)) {
            ids.push(id);
        }
        for &(_, id) in self.sell_stops.range((last_trade_price, i64::MIN)..) {
            ids.push(id);
        }
        ids.sort_unstable();
        ids
    }
}
