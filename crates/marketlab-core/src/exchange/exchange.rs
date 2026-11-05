//! Simulated spot exchange (the market-data subscription book belongs to the kernel).
//!
//! Locking model: a pending stop locks in full when accepted (STOP_LIMIT like LIMIT,
//! STOP_MARKET SELL base, STOP_MARKET BUY nothing); a new LIMIT/MARKET is never pre-locked: what it
//! trades is settled from free and only the remainder that rests is locked after the call. An
//! order that already carries a lock keeps drawing it down on every fill.

use std::collections::HashMap;

use crate::fxhash::FxHashMap;
use std::sync::Arc;

use super::accounts::{AccountBook, Balance};
use super::fees::{compute_fee, FeeSchedule};
use crate::engine::{MatchingEngine, OrderBook, TriggerHook};
use crate::types::*;

/// Symbol parameters the exchange needs.
#[derive(Clone, Debug)]
pub struct SymbolParams {
    /// Symbol name.
    pub symbol: Arc<str>,
    /// Base asset name.
    pub base_asset: Arc<str>,
    /// Quote asset name.
    pub quote_asset: Arc<str>,
    /// Balance units per lot (BTCUSDT 1000).
    pub base_units_per_lot: i64,
    /// Balance units per tick*lot of notional (BTCUSDT 10).
    pub quote_units_per_notional: i64,
    /// `min_notional` in engine-native ticks*lots (BTCUSDT 50_000_000).
    pub min_notional_native: i64,
}

fn mul3(a: i64, b: i64, c: i64) -> i64 {
    i64::try_from(a as i128 * b as i128 * c as i128).expect("balance amount overflows i64")
}

/// Single-symbol spot exchange: validation, accounts, fees and STP on top of [`MatchingEngine`].
#[derive(Clone, Debug)]
pub struct SimulatedExchange {
    /// Symbol parameters.
    params: SymbolParams,
    fees: FeeSchedule,
    agent_fees: FxHashMap<i64, FeeSchedule>,
    fee_ledger: Vec<(Arc<str>, i64)>,
    fee_ledger_min: Vec<(Arc<str>, i64)>,
    /// STP mode applied to orders that do not carry one.
    stp_default: StpMode,
    /// The matching engine.
    engine: MatchingEngine,
    /// The account book.
    accounts: AccountBook,
    /// Remaining locked lots per order id.
    locked_qty: FxHashMap<i64, i64>,
    /// Price a BUY LIMIT/STOP_LIMIT was locked at.
    buy_lock_price: FxHashMap<i64, i64>,
}

/// Trigger hook of the exchange: availability of the owner of a just-triggered STOP_MARKET BUY.
struct ExchangeHook<'a> {
    params: &'a SymbolParams,
    accounts: &'a AccountBook,
    locked_qty: &'a FxHashMap<i64, i64>,
}

impl TriggerHook for ExchangeHook<'_> {
    fn available(
        &mut self,
        converted: &Order,
        session_trades: &[Trade],
        session_order: &Order,
        book: &OrderBook,
    ) -> (i64, i64) {
        let agent = converted.agent_id;
        let qup = self.params.quote_units_per_notional as i128;
        let free_q = self.accounts.peek_free(agent, &self.params.quote_asset) as i128;
        let mut committed: i128 = 0;
        for t in session_trades {
            let (buyer_order, buyer_agent) = if t.aggressor_side == Side::Buy {
                (t.taker_order_id, t.taker_agent_id)
            } else {
                (t.maker_order_id, t.maker_agent_id)
            };
            if buyer_agent == agent && !self.locked_qty.contains_key(&buyer_order) {
                committed += t.price as i128 * t.quantity as i128 * qup;
            }
        }
        if session_order.agent_id == agent && session_order.side == Side::Buy {
            if let Some(r) = book.get_order(session_order.order_id) {
                committed += r.price as i128 * r.remaining_qty as i128 * qup;
            }
        }
        let available_quote = (free_q - committed).max(0) / qup;
        let free_b = self.accounts.peek_free(agent, &self.params.base_asset);
        (
            available_quote as i64,
            free_b.div_euclid(self.params.base_units_per_lot),
        )
    }
}

impl SimulatedExchange {
    /// Creates an exchange with default `fees`, per-agent fee overrides and the default STP mode.
    pub fn new(
        params: SymbolParams,
        fees: FeeSchedule,
        agent_fees: HashMap<i64, FeeSchedule>,
        stp_default: StpMode,
    ) -> Self {
        let spec = SymbolSpec {
            symbol: params.symbol.clone(),
            price_tick: 1,
            lot_step: 1,
            min_notional: params.min_notional_native,
        };
        SimulatedExchange {
            params,
            fees,
            agent_fees: agent_fees.into_iter().collect(),
            fee_ledger: Vec::new(),
            fee_ledger_min: Vec::new(),
            stp_default,
            engine: MatchingEngine::new(spec),
            accounts: AccountBook::new(),
            locked_qty: FxHashMap::default(),
            buy_lock_price: FxHashMap::default(),
        }
    }

    // ---- accessors -------------------------------------------------------------------------

    /// Symbol parameters.
    pub fn params(&self) -> &SymbolParams {
        &self.params
    }

    /// The order book.
    pub fn book(&self) -> &OrderBook {
        self.engine.book()
    }

    /// The matching engine (read-only).
    pub fn engine(&self) -> &MatchingEngine {
        &self.engine
    }

    /// The account book (read-only).
    pub fn accounts(&self) -> &AccountBook {
        &self.accounts
    }

    /// Mutable account book (initial funding, withdrawals).
    /// Mutable account book (initial funding, withdrawals).
    pub fn accounts_mut(&mut self) -> &mut AccountBook {
        &mut self.accounts
    }

    /// STP mode applied to orders that do not carry one.
    pub fn stp_default(&self) -> StpMode {
        self.stp_default
    }

    /// Next id of the order-id generator shared with the engine (1, 2, 3, ...).
    pub fn next_order_id(&mut self) -> i64 {
        self.engine.next_order_id()
    }

    /// Sets the next value of the shared order-id generator (replay / checkpoint restore).
    pub fn set_next_order_id(&mut self, next: i64) {
        self.engine.set_next_order_id(next);
    }

    /// Lots still locked for `order_id`, if the order carries a lock.
    /// Lots still locked for `order_id`, if the order carries a lock.
    pub fn locked_lots(&self, order_id: i64) -> Option<i64> {
        self.locked_qty.get(&order_id).copied()
    }

    /// Fee ledger per asset (signed), in first-touch order.
    pub fn fee_ledger(&self) -> &[(Arc<str>, i64)] {
        &self.fee_ledger
    }

    /// Lowest value the ledger reached per asset; only assets that ever went below 0 appear.
    pub fn fee_ledger_min(&self) -> &[(Arc<str>, i64)] {
        &self.fee_ledger_min
    }

    /// Opens `agent_id` with free `quote` then `base` balance units.
    ///
    /// # Errors
    /// Returns a message when the agent already has an account.
    pub fn open_account(&mut self, agent_id: i64, quote: i64, base: i64) -> Result<(), String> {
        let bal = [
            (self.params.quote_asset.clone(), quote),
            (self.params.base_asset.clone(), base),
        ];
        self.accounts.open(agent_id, &bal).map_err(|e| e.to_string())
    }

    /// Balances of `agent_id`, assets in insertion order.
    pub fn account_snapshot(&self, agent_id: i64) -> Vec<(Arc<str>, Balance)> {
        self.accounts.snapshot(agent_id)
    }

    fn book_fee(&mut self, asset: &Arc<str>, fee: i64) {
        let value = match self.fee_ledger.iter_mut().find(|(a, _)| a == asset) {
            Some((_, v)) => {
                *v += fee;
                *v
            }
            None => {
                self.fee_ledger.push((asset.clone(), fee));
                fee
            }
        };
        let cur_min = self
            .fee_ledger_min
            .iter()
            .find(|(a, _)| a == asset)
            .map_or(0, |(_, v)| *v);
        if value < cur_min {
            match self.fee_ledger_min.iter_mut().find(|(a, _)| a == asset) {
                Some((_, v)) => *v = value,
                None => self.fee_ledger_min.push((asset.clone(), value)),
            }
        }
    }

    // ---- mutators ----------------------------------------------------------------------------

    /// Validates, locks, matches and settles `order`. `_event_ns` is ignored (the engine uses
    /// `order.created_ns`); the parameter keeps the signature aligned with `cancel` and `amend`.
    ///
    /// # Panics
    /// Panics if a balance amount overflows `i64` or if a lock that was checked against the free
    /// balance fails, both of which indicate a broken invariant rather than a recoverable error.
    pub fn submit(&mut self, order: Order, _event_ns: i64) -> EngineResult {
        let (aq, ab) = self.available_hooks(order.agent_id);
        let (order_id, agent_id, side, otype, price, quantity) = (
            order.order_id,
            order.agent_id,
            order.side,
            order.otype,
            order.price,
            order.quantity,
        );
        let mut hook = ExchangeHook {
            params: &self.params,
            accounts: &self.accounts,
            locked_qty: &self.locked_qty,
        };
        let mut result = self.engine.submit(order, Some(aq), Some(ab), &mut hook);
        if result.reports[0].status == OrderStatus::Rejected {
            return result;
        }
        self.settle_trades(&mut result);

        if matches!(otype, OrderType::StopMarket | OrderType::StopLimit) {
            if side == Side::Sell || otype == OrderType::StopLimit {
                self.lock_and_track(order_id, agent_id, side, price, quantity);
            }
            return result;
        }
        if let Some(r) = self.engine.book().get_order(order_id) {
            if r.remaining_qty > 0 {
                self.lock_and_track(r.order_id, r.agent_id, r.side, Some(r.price), r.remaining_qty);
            }
        }
        result
    }

    /// Cancels a resting or pending order of `agent_id`, releasing its lock. `symbol = None` means
    /// the exchange's own symbol. An order owned by another agent is reported as unknown.
    pub fn cancel(&mut self, order_id: i64, agent_id: i64, event_ns: i64, symbol: Option<&str>) -> EngineResult {
        if let Some(s) = symbol {
            if s != &*self.params.symbol {
                return self.engine.cancel(s, order_id, event_ns);
            }
        }
        if let Some(owner) = self.order_owner(order_id) {
            if owner != agent_id {
                return EngineResult::single(self.unknown_order_report(order_id, event_ns));
            }
        }
        let symbol = self.params.symbol.clone();
        let result = self.engine.cancel(&symbol, order_id, event_ns);
        let first = &result.reports[0];
        if first.status == OrderStatus::Canceled {
            let (oid, aid) = (first.order_id, first.agent_id);
            self.release_full_lock(oid, aid);
        }
        result
    }

    /// Amends a resting order (reduce in place or cancel-and-replace), keeping locks consistent.
    ///
    /// # Panics
    /// Panics if a cancel-and-replace yields no report about its replacement order or on the
    /// invariant failures listed under [`SimulatedExchange::submit`].
    pub fn amend(
        &mut self,
        order_id: i64,
        agent_id: i64,
        event_ns: i64,
        new_quantity: Option<i64>,
        new_price: Option<i64>,
        symbol: Option<&str>,
    ) -> EngineResult {
        if let Some(s) = symbol {
            if s != &*self.params.symbol {
                return self.engine.amend(
                    s,
                    order_id,
                    event_ns,
                    new_quantity,
                    new_price,
                    &mut crate::engine::NoHook,
                );
            }
        }
        if let Some(owner) = self.order_owner(order_id) {
            if owner != agent_id {
                return EngineResult::single(self.unknown_order_report(order_id, event_ns));
            }
        }
        let malformed = matches!(new_price, Some(p) if p <= 0) || matches!(new_quantity, Some(q) if q < 0);
        let resting = self.engine.book().get_order(order_id);
        if let Some(resting) = resting {
            if new_quantity != Some(0) && !malformed {
                let is_reduction = matches!(new_quantity, Some(nq) if nq < resting.remaining_qty)
                    && (new_price.is_none() || new_price == Some(resting.price));
                if !is_reduction {
                    let eff_price = new_price.unwrap_or(resting.price);
                    let eff_qty = new_quantity.unwrap_or(resting.remaining_qty);
                    if self.would_exceed_balance_for_replacement(
                        order_id,
                        resting.agent_id,
                        resting.side,
                        eff_price,
                        eff_qty,
                    ) {
                        return EngineResult::single(ExecutionReport::orphan_for(
                            &self.params.symbol,
                            order_id,
                            resting.agent_id,
                            event_ns,
                            RejectReason::InsufficientBalance,
                        ));
                    }
                }
            }
        }

        let symbol = self.params.symbol.clone();
        let mut hook = ExchangeHook {
            params: &self.params,
            accounts: &self.accounts,
            locked_qty: &self.locked_qty,
        };
        let mut result = self
            .engine
            .amend(&symbol, order_id, event_ns, new_quantity, new_price, &mut hook);
        let (first_status, first_order_id, first_agent, first_remaining) = {
            let f = &result.reports[0];
            (f.status, f.order_id, f.agent_id, f.remaining_qty)
        };
        match first_status {
            OrderStatus::Rejected => return result,
            OrderStatus::Amended => {
                let old_remaining = self.locked_qty.get(&order_id).copied().unwrap_or(first_remaining);
                let freed = old_remaining - first_remaining;
                if freed > 0 {
                    self.release_partial_lock(order_id, first_agent, freed);
                }
                return result;
            }
            _ => {}
        }
        // CANCELED: bare cancel or the first half of a cancel-and-replace.
        self.release_full_lock(first_order_id, first_agent);
        if result.reports.len() == 1 {
            return result;
        }
        self.settle_trades(&mut result);
        let replacement_id = result
            .reports
            .iter()
            .find(|r| r.replaces_order_id == Some(order_id))
            .map(|r| r.order_id)
            .expect("cancel-and-replace produced no report about its replacement");
        if let Some(r) = self.engine.book().get_order(replacement_id) {
            if r.remaining_qty > 0 {
                self.lock_and_track(r.order_id, r.agent_id, r.side, Some(r.price), r.remaining_qty);
            }
        }
        result
    }

    // ---- balance-unit hooks --------------------------------------------------------------------

    /// Free balances floored into engine-native units (conservative).
    fn available_hooks(&mut self, agent_id: i64) -> (i64, i64) {
        let q = self.params.quote_asset.clone();
        let b = self.params.base_asset.clone();
        let free_quote = self.accounts.free(agent_id, &q);
        let free_base = self.accounts.free(agent_id, &b);
        (
            free_quote.div_euclid(self.params.quote_units_per_notional),
            free_base.div_euclid(self.params.base_units_per_lot),
        )
    }

    // ---- ownership / rejection helpers ---------------------------------------------------------

    fn order_owner(&self, order_id: i64) -> Option<i64> {
        if let Some(r) = self.engine.book().get_order(order_id) {
            return Some(r.agent_id);
        }
        self.engine.book().get_stop(order_id).map(|o| o.agent_id)
    }

    fn unknown_order_report(&self, order_id: i64, event_ns: i64) -> ExecutionReport {
        ExecutionReport::orphan(&self.params.symbol, order_id, event_ns, RejectReason::UnknownOrder)
    }

    fn would_exceed_balance_for_replacement(
        &self,
        order_id: i64,
        agent_id: i64,
        side: Side,
        price: i64,
        quantity: i64,
    ) -> bool {
        let cost: i128 = if side == Side::Sell {
            quantity as i128 * self.params.base_units_per_lot as i128
        } else {
            price as i128 * quantity as i128 * self.params.quote_units_per_notional as i128
        };
        cost > self.projected_available_after_releasing(order_id, agent_id, side)
    }

    fn projected_available_after_releasing(&self, order_id: i64, agent_id: i64, side: Side) -> i128 {
        let asset = if side == Side::Sell {
            &self.params.base_asset
        } else {
            &self.params.quote_asset
        };
        let free = self.accounts.peek_free(agent_id, asset) as i128;
        let locked_qty = self.locked_qty.get(&order_id).copied().unwrap_or(0);
        if locked_qty <= 0 {
            return free;
        }
        let released: i128 = if side == Side::Sell {
            locked_qty as i128 * self.params.base_units_per_lot as i128
        } else {
            match self.buy_lock_price.get(&order_id) {
                None => 0,
                Some(p) => locked_qty as i128 * *p as i128 * self.params.quote_units_per_notional as i128,
            }
        };
        free + released
    }

    // ---- locking helpers -----------------------------------------------------------------------

    fn lock_and_track(&mut self, order_id: i64, agent_id: i64, side: Side, price: Option<i64>, quantity: i64) {
        if side == Side::Sell {
            let amount = quantity
                .checked_mul(self.params.base_units_per_lot)
                .expect("lock overflow");
            let asset = self.params.base_asset.clone();
            self.accounts.lock(agent_id, &asset, amount).expect("lock failed");
        } else {
            let price = price.expect("BUY lock needs a price");
            let amount = mul3(price, quantity, self.params.quote_units_per_notional);
            let asset = self.params.quote_asset.clone();
            self.accounts.lock(agent_id, &asset, amount).expect("lock failed");
            self.buy_lock_price.insert(order_id, price);
        }
        self.locked_qty.insert(order_id, quantity);
    }

    fn decrement_locked(&mut self, order_id: i64, qty: i64) {
        let remaining = self.locked_qty.get(&order_id).copied().unwrap_or(0) - qty;
        if remaining <= 0 {
            self.locked_qty.remove(&order_id);
            self.buy_lock_price.remove(&order_id);
        } else {
            self.locked_qty.insert(order_id, remaining);
        }
    }

    fn release_full_lock(&mut self, order_id: i64, agent_id: i64) {
        let qty = self.locked_qty.remove(&order_id);
        let Some(qty) = qty.filter(|q| *q != 0) else {
            self.buy_lock_price.remove(&order_id);
            return;
        };
        match self.buy_lock_price.remove(&order_id) {
            Some(price) => {
                let amount = mul3(price, qty, self.params.quote_units_per_notional);
                let asset = self.params.quote_asset.clone();
                self.accounts.unlock(agent_id, &asset, amount).expect("unlock failed");
            }
            None => {
                let amount = qty * self.params.base_units_per_lot;
                let asset = self.params.base_asset.clone();
                self.accounts.unlock(agent_id, &asset, amount).expect("unlock failed");
            }
        }
    }

    fn release_partial_lock(&mut self, order_id: i64, agent_id: i64, freed: i64) {
        match self.buy_lock_price.get(&order_id).copied() {
            Some(price) => {
                let amount = mul3(price, freed, self.params.quote_units_per_notional);
                let asset = self.params.quote_asset.clone();
                self.accounts.unlock(agent_id, &asset, amount).expect("unlock failed");
            }
            None => {
                let amount = freed * self.params.base_units_per_lot;
                let asset = self.params.base_asset.clone();
                self.accounts.unlock(agent_id, &asset, amount).expect("unlock failed");
            }
        }
        self.decrement_locked(order_id, freed);
    }

    // ---- settlement ------------------------------------------------------------------------------

    /// Settles every trade (in order), then releases the lock of every EXPIRED report, then
    /// stamps `fee_paid`/`fee_asset` on the fill reports (keyed by `(trade_id, order_id)`).
    fn settle_trades(&mut self, result: &mut EngineResult) {
        // trade_id -> [(order_id, fee, is_base_asset); 2]
        let mut fee_by_trade: FxHashMap<i64, [(i64, i64, bool); 2]> = FxHashMap::default();
        fee_by_trade.reserve(result.trades.len());
        for t in &result.trades {
            fee_by_trade.insert(t.trade_id, self.settle_one_trade(t));
        }
        for i in 0..result.reports.len() {
            if result.reports[i].status == OrderStatus::Expired {
                let (oid, aid) = (result.reports[i].order_id, result.reports[i].agent_id);
                self.release_full_lock(oid, aid);
            }
        }
        if fee_by_trade.is_empty() {
            return;
        }
        for report in result.reports.iter_mut() {
            let Some(tid) = report.trade_id else { continue };
            let Some(entry) = fee_by_trade.get(&tid) else { continue };
            if let Some((_, fee, is_base)) = entry.iter().find(|(oid, _, _)| *oid == report.order_id) {
                report.fee_paid = *fee;
                report.fee_asset = Some(if *is_base {
                    self.params.base_asset.clone()
                } else {
                    self.params.quote_asset.clone()
                });
            }
        }
    }

    fn rate_of(&self, agent: i64) -> FeeSchedule {
        self.agent_fees.get(&agent).copied().unwrap_or(self.fees)
    }

    fn settle_one_trade(&mut self, trade: &Trade) -> [(i64, i64, bool); 2] {
        let qup = self.params.quote_units_per_notional;
        let bup = self.params.base_units_per_lot;
        let (buyer_id, buyer_agent, seller_id, seller_agent, buyer_rate, seller_rate);
        if trade.aggressor_side == Side::Buy {
            buyer_id = trade.taker_order_id;
            buyer_agent = trade.taker_agent_id;
            seller_id = trade.maker_order_id;
            seller_agent = trade.maker_agent_id;
            buyer_rate = self.rate_of(buyer_agent).taker_rate_e8;
            seller_rate = self.rate_of(seller_agent).maker_rate_e8;
        } else {
            buyer_id = trade.maker_order_id;
            buyer_agent = trade.maker_agent_id;
            seller_id = trade.taker_order_id;
            seller_agent = trade.taker_agent_id;
            buyer_rate = self.rate_of(buyer_agent).maker_rate_e8;
            seller_rate = self.rate_of(seller_agent).taker_rate_e8;
        }
        let gross_base = trade.quantity.checked_mul(bup).expect("gross_base overflow");
        let gross_quote = mul3(trade.price, trade.quantity, qup);
        let buyer_fee = compute_fee(gross_base, buyer_rate);
        let seller_fee = compute_fee(gross_quote, seller_rate);
        let quote_asset = self.params.quote_asset.clone();
        let base_asset = self.params.base_asset.clone();

        self.settle_side(
            buyer_id,
            buyer_agent,
            &quote_asset,
            gross_quote,
            &base_asset,
            gross_base,
            buyer_fee,
            true,
            trade.price,
            trade.quantity,
        );
        self.settle_side(
            seller_id,
            seller_agent,
            &base_asset,
            gross_base,
            &quote_asset,
            gross_quote,
            seller_fee,
            false,
            trade.price,
            trade.quantity,
        );
        self.book_fee(&base_asset, buyer_fee);
        self.book_fee(&quote_asset, seller_fee);
        [(buyer_id, buyer_fee, true), (seller_id, seller_fee, false)]
    }

    #[allow(clippy::too_many_arguments)]
    fn settle_side(
        &mut self,
        order_id: i64,
        agent_id: i64,
        spend_asset: &Arc<str>,
        gross_spend: i64,
        receive_asset: &Arc<str>,
        receive_gross: i64,
        fee: i64,
        is_buy_side: bool,
        trade_price: i64,
        trade_qty: i64,
    ) {
        if self.locked_qty.contains_key(&order_id) {
            if is_buy_side {
                if let Some(locked_price) = self.buy_lock_price.get(&order_id).copied() {
                    let release = (locked_price as i128 - trade_price as i128)
                        * trade_qty as i128
                        * self.params.quote_units_per_notional as i128;
                    if release > 0 {
                        self.accounts
                            .unlock(agent_id, spend_asset, release as i64)
                            .expect("unlock failed");
                    }
                }
            }
            self.accounts
                .settle(agent_id, spend_asset, gross_spend, 0, receive_asset, receive_gross, fee)
                .expect("settle failed");
            self.decrement_locked(order_id, trade_qty);
        } else {
            self.accounts
                .settle(agent_id, spend_asset, 0, gross_spend, receive_asset, receive_gross, fee)
                .expect("settle failed");
        }
    }
}
