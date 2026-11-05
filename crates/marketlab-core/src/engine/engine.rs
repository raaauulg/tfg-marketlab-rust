//! Matching engine: validation, price-time matching, STP, amend and stop cascades.

use std::collections::VecDeque;

use super::book::{NodeId, OrderBook};
use crate::types::*;

/// Balance hook for a triggered STOP_MARKET BUY. Called in the
/// middle of an engine call with the converted order, the trades of the call so far, the
/// top-level order of the call and the book; returns `(available_quote, available_base)` in
/// engine-native units.
pub trait TriggerHook {
    /// Whether the hook is consulted at all; `false` skips the balance check.
    fn enabled(&self) -> bool {
        true
    }
    /// Funds available to the owner of `converted`, as `(quote, base)` in engine-native lots/ticks.
    fn available(
        &mut self,
        converted: &Order,
        session_trades: &[Trade],
        session_order: &Order,
        book: &OrderBook,
    ) -> (i64, i64);
}

/// Hook that is never consulted (engine used without an exchange).
pub struct NoHook;

impl TriggerHook for NoHook {
    fn enabled(&self) -> bool {
        false
    }
    fn available(&mut self, _: &Order, _: &[Trade], _: &Order, _: &OrderBook) -> (i64, i64) {
        (0, 0)
    }
}

#[derive(Default)]
struct Session {
    reports: Vec<ExecutionReport>,
    trades: Vec<Trade>,
    deltas: Vec<L2Delta>,
    pending_stops: VecDeque<Order>,
}

/// Single-symbol price-time-priority matching engine. Plain data: `Clone` for checkpoints.
#[derive(Clone, Debug)]
pub struct MatchingEngine {
    /// Trading rules of the symbol.
    spec: SymbolSpec,
    /// Read-only view of the order book.
    book: OrderBook,
    next_order_id: i64,
    next_trade_id: i64,
    next_update_id: i64,
    /// Price of the last trade, in ticks, if any trade happened.
    last_trade_price: Option<i64>,
}

impl MatchingEngine {
    /// Creates an engine with an empty book for `spec`.
    pub fn new(spec: SymbolSpec) -> Self {
        let book = OrderBook::new(spec.symbol.clone());
        MatchingEngine {
            spec,
            book,
            next_order_id: 1,
            next_trade_id: 1,
            next_update_id: 1,
            last_trade_price: None,
        }
    }

    /// Trading rules of the symbol.
    pub fn spec(&self) -> &SymbolSpec {
        &self.spec
    }

    /// Read-only view of the order book.
    pub fn book(&self) -> &OrderBook {
        &self.book
    }

    /// Price of the last trade, in ticks, if any trade happened.
    pub fn last_trade_price(&self) -> Option<i64> {
        self.last_trade_price
    }

    /// Next id of the shared order-id generator (1, 2, 3, ...).
    pub fn next_order_id(&mut self) -> i64 {
        let id = self.next_order_id;
        self.next_order_id += 1;
        id
    }

    /// Sets the value the next `next_order_id()` call returns (replay / checkpoint restore).
    pub(crate) fn set_next_order_id(&mut self, next: i64) {
        self.next_order_id = next;
    }

    /// Value the next `next_order_id()` call will return (for checkpoints).
    pub fn peek_order_id(&self) -> i64 {
        self.next_order_id
    }

    /// Id the next trade will receive.
    pub fn peek_trade_id(&self) -> i64 {
        self.next_trade_id
    }

    /// Update id the next book change will receive.
    pub fn peek_update_id(&self) -> i64 {
        self.next_update_id
    }

    fn next_trade(&mut self) -> i64 {
        let id = self.next_trade_id;
        self.next_trade_id += 1;
        id
    }

    fn next_update(&mut self) -> i64 {
        let id = self.next_update_id;
        self.next_update_id += 1;
        id
    }

    // ---- public mutators ----------------------------------------------------------------

    /// `submit` without a trigger hook.
    pub fn submit_plain(
        &mut self,
        order: Order,
        available_quote: Option<i64>,
        available_base: Option<i64>,
    ) -> EngineResult {
        self.submit(order, available_quote, available_base, &mut NoHook)
    }

    /// Submits an order. Validates it, matches it against the book, rests any GTC remainder and then
    /// drains the stop orders triggered by the resulting trades.
    ///
    /// `available_quote` / `available_base` (engine-native units) enable the balance check of
    /// the order when given; `hook` supplies the balance of a stop-market buy at trigger time.
    pub fn submit(
        &mut self,
        order: Order,
        available_quote: Option<i64>,
        available_base: Option<i64>,
        hook: &mut dyn TriggerHook,
    ) -> EngineResult {
        if let Some(reason) = self.reject_reason(&order, available_quote, available_base) {
            let mut r = ExecutionReport::for_order(&order, OrderStatus::Rejected, order.created_ns);
            r.reason = Some(reason);
            return EngineResult::single(r);
        }
        if self.is_unfillable_fok(&order) {
            return EngineResult::single(ExecutionReport::for_order(
                &order,
                OrderStatus::Expired,
                order.created_ns,
            ));
        }
        if matches!(order.otype, OrderType::StopMarket | OrderType::StopLimit) {
            let mut r = ExecutionReport::for_order(&order, OrderStatus::Accepted, order.created_ns);
            r.remaining_qty = order.quantity;
            self.book.add_stop(order);
            return EngineResult::single(r);
        }
        let mut session = Session::default();
        let ns = order.created_ns;
        self.process_order(&order, ns, &mut session);
        self.drain_stop_queue(&mut session, ns, &order, hook);
        EngineResult {
            reports: session.reports,
            trades: session.trades,
            deltas: session.deltas,
        }
    }

    /// Cancels a resting or pending-stop order; unknown ids and foreign symbols are reported as
    /// `UNKNOWN_ORDER`.
    ///
    /// # Panics
    /// If a resting order has no price, which would break an invariant of the book.
    pub fn cancel(&mut self, symbol: &str, order_id: i64, event_ns: i64) -> EngineResult {
        if symbol != &*self.spec.symbol {
            return EngineResult::single(self.unknown_order_report(order_id, event_ns));
        }
        if let Some(id) = self.book.get_node(order_id) {
            let node = self.book.node(id);
            let side = node.order.side;
            let price = node.order.price.expect("resting price");
            let mut report = ExecutionReport::for_order(&node.order, OrderStatus::Canceled, event_ns);
            report.cumulative_filled_qty = node.filled_qty;
            self.book.remove_node(id);
            let delta = self.level_delta(side, price, event_ns);
            return EngineResult {
                reports: vec![report],
                trades: vec![],
                deltas: vec![delta],
            };
        }
        if let Some(stop) = self.book.get_stop(order_id) {
            let report = ExecutionReport::for_order(stop, OrderStatus::Canceled, event_ns);
            self.book.remove_stop(order_id);
            return EngineResult::single(report);
        }
        EngineResult::single(self.unknown_order_report(order_id, event_ns))
    }

    /// Amends a resting order. A pure quantity reduction keeps the queue position; any other change
    /// is a cancel-and-replace (new order id, back of the queue). `new_quantity == Some(0)` cancels.
    ///
    /// # Panics
    /// If a resting order has no price, which would break an invariant of the book.
    pub fn amend(
        &mut self,
        symbol: &str,
        order_id: i64,
        event_ns: i64,
        new_quantity: Option<i64>,
        new_price: Option<i64>,
        hook: &mut dyn TriggerHook,
    ) -> EngineResult {
        if new_quantity.is_none() && new_price.is_none() {
            return EngineResult::single(ExecutionReport::orphan(
                &self.spec.symbol,
                order_id,
                event_ns,
                RejectReason::InvalidOrder,
            ));
        }
        let node_id = if symbol == &*self.spec.symbol {
            self.book.get_node(order_id)
        } else {
            None
        };
        let Some(node_id) = node_id else {
            return EngineResult::single(self.unknown_order_report(order_id, event_ns));
        };
        let node = self.book.node(node_id);
        let resting_order = node.order.clone();
        let filled_qty = node.filled_qty;
        let remaining_qty = node.remaining_qty;
        let order_price = resting_order.price.expect("resting price");

        if let Some(reason) = reject_amend_values(new_quantity, new_price) {
            let mut r = ExecutionReport::for_order(&resting_order, OrderStatus::Rejected, event_ns);
            r.reason = Some(reason);
            r.remaining_qty = remaining_qty;
            return EngineResult::single(r);
        }

        let eff_price = new_price.unwrap_or(order_price);
        let eff_qty = new_quantity.unwrap_or(remaining_qty);
        if eff_price == order_price && eff_qty == remaining_qty {
            let mut r = ExecutionReport::for_order(&resting_order, OrderStatus::Rejected, event_ns);
            r.reason = Some(RejectReason::InvalidOrder);
            r.remaining_qty = remaining_qty;
            return EngineResult::single(r);
        }

        if new_quantity == Some(0) {
            self.book.remove_node(node_id);
            let mut r = ExecutionReport::for_order(&resting_order, OrderStatus::Canceled, event_ns);
            r.cumulative_filled_qty = filled_qty;
            let delta = self.level_delta(resting_order.side, order_price, event_ns);
            return EngineResult {
                reports: vec![r],
                trades: vec![],
                deltas: vec![delta],
            };
        }

        let is_reduction = matches!(new_quantity, Some(nq) if nq < remaining_qty)
            && (new_price.is_none() || new_price == Some(order_price));
        if is_reduction {
            let nq = new_quantity.unwrap();
            if let Some(reason) = self.reject_amend_quantity(nq, order_price) {
                let mut r = ExecutionReport::for_order(&resting_order, OrderStatus::Rejected, event_ns);
                r.reason = Some(reason);
                r.remaining_qty = remaining_qty;
                return EngineResult::single(r);
            }
            self.book.reduce_node(node_id, nq);
            let mut r = ExecutionReport::for_order(&resting_order, OrderStatus::Amended, event_ns);
            r.remaining_qty = nq;
            r.cumulative_filled_qty = filled_qty;
            let delta = self.level_delta(resting_order.side, order_price, event_ns);
            return EngineResult {
                reports: vec![r],
                trades: vec![],
                deltas: vec![delta],
            };
        }

        // Cancel-and-replace.
        self.book.remove_node(node_id);
        let mut cancel_report = ExecutionReport::for_order(&resting_order, OrderStatus::Canceled, event_ns);
        cancel_report.cumulative_filled_qty = filled_qty;
        let cancel_delta = self.level_delta(resting_order.side, order_price, event_ns);
        let mut replacement = resting_order.clone();
        replacement.order_id = self.next_order_id();
        replacement.quantity = new_quantity.unwrap_or(remaining_qty);
        replacement.price = Some(new_price.unwrap_or(order_price));
        replacement.created_ns = event_ns;
        replacement.replaces_order_id = Some(resting_order.order_id);
        let mut rr = self.submit(replacement, None, None, hook);
        let mut reports = Vec::with_capacity(rr.reports.len() + 1);
        reports.push(cancel_report);
        reports.append(&mut rr.reports);
        let mut deltas = Vec::with_capacity(rr.deltas.len() + 1);
        deltas.push(cancel_delta);
        deltas.append(&mut rr.deltas);
        EngineResult {
            reports,
            trades: rr.trades,
            deltas,
        }
    }

    // ---- rejection precedence -----------------------------------------------------------

    fn reject_reason(
        &self,
        order: &Order,
        available_quote: Option<i64>,
        available_base: Option<i64>,
    ) -> Option<RejectReason> {
        if order.symbol != self.spec.symbol {
            return Some(RejectReason::InvalidOrder);
        }
        if self.book.get_node(order.order_id).is_some() || self.book.get_stop(order.order_id).is_some() {
            return Some(RejectReason::InvalidOrder);
        }
        let needs_price = matches!(order.otype, OrderType::Limit | OrderType::StopLimit);
        let needs_stop = matches!(order.otype, OrderType::StopMarket | OrderType::StopLimit);
        if needs_price && order.price.expect("price").rem_euclid(self.spec.price_tick) != 0 {
            return Some(RejectReason::InvalidTick);
        }
        if needs_stop && order.stop_price.expect("stop_price").rem_euclid(self.spec.price_tick) != 0 {
            return Some(RejectReason::InvalidTick);
        }
        if order.quantity.rem_euclid(self.spec.lot_step) != 0 {
            return Some(RejectReason::InvalidLot);
        }
        if needs_price {
            let notional = order.price.unwrap() as i128 * order.quantity as i128;
            if notional < self.spec.min_notional as i128 {
                return Some(RejectReason::BelowMinNotional);
            }
        }
        if (available_quote.is_some() || available_base.is_some())
            && self.exceeds_available_balance(order, available_quote, available_base)
        {
            return Some(RejectReason::InsufficientBalance);
        }
        if order.otype == OrderType::Limit && order.post_only && self.would_cross(order) {
            return Some(RejectReason::PostOnlyWouldTake);
        }
        if order.otype == OrderType::Market && self.book.best_price(order.side.opposite()).is_none() {
            return Some(RejectReason::NoLiquidity);
        }
        if needs_stop {
            if let Some(last) = self.last_trade_price {
                if OrderBook::stop_is_triggered(order.side, order.stop_price.unwrap(), last) {
                    return Some(RejectReason::StopWouldTriggerImmediately);
                }
            }
        }
        None
    }

    fn limit_of(order: &Order) -> Option<i64> {
        if order.otype == OrderType::Limit {
            order.price
        } else {
            None
        }
    }

    fn is_unfillable_fok(&self, order: &Order) -> bool {
        order.otype == OrderType::Limit
            && order.time_in_force == Some(TimeInForce::Fok)
            && self.crossable_quantity(order) < order.quantity
    }

    fn exceeds_available_balance(
        &self,
        order: &Order,
        available_quote: Option<i64>,
        available_base: Option<i64>,
    ) -> bool {
        if order.side == Side::Sell {
            return matches!(available_base, Some(ab) if order.quantity > ab);
        }
        match available_quote {
            None => false,
            Some(aq) => self.worst_case_quote_cost(order) > aq as i128,
        }
    }

    fn worst_case_quote_cost(&self, order: &Order) -> i128 {
        if matches!(order.otype, OrderType::Limit | OrderType::StopLimit) {
            return order.price.unwrap() as i128 * order.quantity as i128;
        }
        let mut remaining = order.quantity;
        let mut cost: i128 = 0;
        for node in self.book.preview_nodes(order.side, Self::limit_of(order)) {
            if remaining <= 0 {
                break;
            }
            if node.order.agent_id == order.agent_id && order.stp_mode != StpMode::None {
                if order.stp_mode == StpMode::ExpireMaker {
                    continue;
                }
                break;
            }
            let take = node.remaining_qty.min(remaining);
            cost += take as i128 * node.order.price.unwrap() as i128;
            remaining -= take;
        }
        cost
    }

    fn would_cross(&self, order: &Order) -> bool {
        match self.book.best_price(order.side.opposite()) {
            None => false,
            Some(best) => {
                let p = order.price.unwrap();
                if order.side == Side::Buy {
                    best <= p
                } else {
                    best >= p
                }
            }
        }
    }

    fn crossable_quantity(&self, order: &Order) -> i64 {
        let mut total: i64 = 0;
        for node in self.book.preview_nodes(order.side, Self::limit_of(order)) {
            if total >= order.quantity {
                break;
            }
            if node.order.agent_id == order.agent_id {
                match order.stp_mode {
                    StpMode::None => total += node.remaining_qty,
                    StpMode::ExpireMaker => continue,
                    _ => break,
                }
            } else {
                total += node.remaining_qty;
            }
        }
        total.min(order.quantity)
    }

    fn reject_amend_quantity(&self, new_quantity: i64, price: i64) -> Option<RejectReason> {
        if new_quantity.rem_euclid(self.spec.lot_step) != 0 {
            return Some(RejectReason::InvalidLot);
        }
        if (price as i128 * new_quantity as i128) < self.spec.min_notional as i128 {
            return Some(RejectReason::BelowMinNotional);
        }
        None
    }

    fn level_delta(&mut self, side: Side, price: i64, time_ns: i64) -> L2Delta {
        let update_id = self.next_update();
        L2Delta {
            symbol: self.spec.symbol.clone(),
            side,
            price,
            quantity: self.book.level_quantity(side, price),
            first_update_id: update_id,
            final_update_id: update_id,
            time_ns,
        }
    }

    // ---- matching core -------------------------------------------------------------------

    fn process_order(&mut self, order: &Order, accepted_ns: i64, session: &mut Session) {
        let mut remaining = order.quantity;
        let mut cumulative: i64 = 0;
        let mut taker_terminal = false;
        let mut traded_at_all = false;
        let limit_price = Self::limit_of(order);
        let opposite = order.side.opposite();

        while remaining > 0 {
            let Some(best_price) = self.book.best_price(opposite) else {
                break;
            };
            if let Some(limit) = limit_price {
                if order.side == Side::Buy && best_price > limit {
                    break;
                }
                if order.side == Side::Sell && best_price < limit {
                    break;
                }
            }
            let node_id: NodeId = self.book.front_node(opposite, best_price).expect("front node");
            let (node_agent, node_remaining) = {
                let n = self.book.node(node_id);
                (n.order.agent_id, n.remaining_qty)
            };

            if node_agent == order.agent_id && order.stp_mode != StpMode::None {
                if matches!(order.stp_mode, StpMode::ExpireMaker | StpMode::ExpireBoth) {
                    self.expire_node(node_id, session, accepted_ns);
                }
                if matches!(order.stp_mode, StpMode::ExpireTaker | StpMode::ExpireBoth) {
                    let mut r = ExecutionReport::for_order(order, OrderStatus::Expired, accepted_ns);
                    r.cumulative_filled_qty = cumulative;
                    session.reports.push(r);
                    taker_terminal = true;
                    break;
                }
                continue;
            }

            let trade_qty = node_remaining.min(remaining);
            let price = best_price;
            let trade_id = self.next_trade();
            let maker_order = self.book.node(node_id).order.clone();
            let (maker_remaining, maker_filled_total) = self.book.fill_node(node_id, trade_qty);
            remaining -= trade_qty;
            cumulative += trade_qty;
            traded_at_all = true;
            self.last_trade_price = Some(price);

            session.trades.push(Trade {
                trade_id,
                symbol: self.spec.symbol.clone(),
                price,
                quantity: trade_qty,
                time_ns: accepted_ns,
                aggressor_side: order.side,
                maker_order_id: maker_order.order_id,
                taker_order_id: order.order_id,
                maker_agent_id: maker_order.agent_id,
                taker_agent_id: order.agent_id,
            });

            let mut mr = ExecutionReport::for_order(
                &maker_order,
                if maker_remaining == 0 {
                    OrderStatus::Filled
                } else {
                    OrderStatus::PartiallyFilled
                },
                accepted_ns,
            );
            mr.last_filled_qty = trade_qty;
            mr.last_filled_price = Some(price);
            mr.cumulative_filled_qty = maker_filled_total;
            mr.remaining_qty = maker_remaining;
            mr.trade_id = Some(trade_id);
            session.reports.push(mr);
            let d = self.level_delta(opposite, price, accepted_ns);
            session.deltas.push(d);

            let mut tr = ExecutionReport::for_order(
                order,
                if remaining == 0 {
                    OrderStatus::Filled
                } else {
                    OrderStatus::PartiallyFilled
                },
                accepted_ns,
            );
            tr.last_filled_qty = trade_qty;
            tr.last_filled_price = Some(price);
            tr.cumulative_filled_qty = cumulative;
            tr.remaining_qty = remaining;
            tr.trade_id = Some(trade_id);
            session.reports.push(tr);
            if remaining == 0 {
                taker_terminal = true;
            }

            self.detect_triggers(price, session);
        }

        if taker_terminal {
            return;
        }

        if matches!(order.time_in_force, Some(TimeInForce::Ioc) | Some(TimeInForce::Fok))
            || matches!(order.otype, OrderType::Market | OrderType::StopMarket)
        {
            let mut r = ExecutionReport::for_order(order, OrderStatus::Expired, accepted_ns);
            r.cumulative_filled_qty = cumulative;
            session.reports.push(r);
            return;
        }

        let price = order.price.expect("GTC limit has a price");
        self.book
            .insert_resting(order.clone(), accepted_ns, remaining, cumulative);
        let d = self.level_delta(order.side, price, accepted_ns);
        session.deltas.push(d);
        if !traded_at_all {
            let mut r = ExecutionReport::for_order(order, OrderStatus::Accepted, accepted_ns);
            r.remaining_qty = remaining;
            r.cumulative_filled_qty = cumulative;
            session.reports.push(r);
        }
    }

    fn expire_node(&mut self, id: NodeId, session: &mut Session, time_ns: i64) {
        let node = self.book.node(id);
        let order = node.order.clone();
        let filled = node.filled_qty;
        let side = order.side;
        let price = order.price.expect("resting price");
        self.book.remove_node(id);
        let mut r = ExecutionReport::for_order(&order, OrderStatus::Expired, time_ns);
        r.cumulative_filled_qty = filled;
        session.reports.push(r);
        let d = self.level_delta(side, price, time_ns);
        session.deltas.push(d);
    }

    // ---- stop cascade --------------------------------------------------------------------

    fn detect_triggers(&mut self, trade_price: i64, session: &mut Session) {
        for id in self.book.qualifying_stops(trade_price) {
            let o = self.book.remove_stop(id);
            session.pending_stops.push_back(o);
        }
    }

    fn drain_stop_queue(&mut self, session: &mut Session, event_ns: i64, top: &Order, hook: &mut dyn TriggerHook) {
        while let Some(triggered) = session.pending_stops.pop_front() {
            session
                .reports
                .push(ExecutionReport::for_order(&triggered, OrderStatus::Triggered, event_ns));
            let converted = convert_stop(&triggered);

            if hook.enabled() && triggered.otype == OrderType::StopMarket && triggered.side == Side::Buy {
                let (aq, ab) = hook.available(&converted, &session.trades, top, &self.book);
                if self.exceeds_available_balance(&converted, Some(aq), Some(ab)) {
                    session
                        .reports
                        .push(ExecutionReport::for_order(&converted, OrderStatus::Expired, event_ns));
                    continue;
                }
            }
            if self.is_unfillable_fok(&converted) {
                session
                    .reports
                    .push(ExecutionReport::for_order(&converted, OrderStatus::Expired, event_ns));
                continue;
            }
            self.process_order(&converted, event_ns, session);
        }
    }

    fn unknown_order_report(&self, order_id: i64, time_ns: i64) -> ExecutionReport {
        ExecutionReport::orphan(&self.spec.symbol, order_id, time_ns, RejectReason::UnknownOrder)
    }
}

fn convert_stop(order: &Order) -> Order {
    let mut o = order.clone();
    o.otype = if order.otype == OrderType::StopMarket {
        OrderType::Market
    } else {
        OrderType::Limit
    };
    o.stop_price = None;
    o
}

fn reject_amend_values(new_quantity: Option<i64>, new_price: Option<i64>) -> Option<RejectReason> {
    if new_quantity == Some(0) {
        return None;
    }
    if matches!(new_price, Some(p) if p <= 0) {
        return Some(RejectReason::InvalidTick);
    }
    if matches!(new_quantity, Some(q) if q < 0) {
        return Some(RejectReason::InvalidLot);
    }
    None
}
