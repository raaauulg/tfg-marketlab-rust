//! `ZeroIntelligenceAgent`: a zero-intelligence liquidity provider/taker.
//!
//! Each wake-up draws `u` and a fair side, then cancels a random own order, posts a limit order
//! around the own-side best, or sends a market order (or a metaorder child). Options covered:
//! `market_size_notional`, `intensity_coupling`, `metaorders`, `no_resting_limits`.

use crate::common::*;
use crate::min_notional_buffer::{buffered_min_lots, draw_buffer_ppm, MinNotionalBuffer};
use marketlab_config::resolve::ResolvedZi;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, Subscribe};
use marketlab_core::types::*;
use std::sync::Arc;

/// Zero-intelligence agent: on each wake-up it cancels a random own order, posts a limit order around the own-side best, or sends a market order (or a metaorder child).
#[derive(Clone)]
pub struct ZeroIntelligenceAgent {
    c: Consts,
    p: Arc<ResolvedZi>,
    wake_rate: f64,
    coupling: Option<Arc<Intensity>>,
    rng: AgentRng,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    book: OrderBookA,
    meta: Option<MetaFlow>,
    /// Optional `min_notional_buffer` (`None`: off, no extra draw).
    buffer: Option<Arc<MinNotionalBuffer>>,
    wakeup_id: Arc<str>,
    meta_id: Arc<str>,
    scratch: Vec<Action>,
}

impl ZeroIntelligenceAgent {
    /// `from_group_config`: the only construction draw is `wakeup_rate_per_s` (0 if constant).
    pub fn new(
        c: Consts,
        p: Arc<ResolvedZi>,
        rng: impl Into<AgentRng>,
        coupling: Option<Arc<Intensity>>,
        meta: Option<MetaFlow>,
    ) -> Self {
        let mut rng: AgentRng = rng.into();
        let wake_rate = sample(&p.wakeup_rate_per_s, &mut rng);
        let book = OrderBookA::new(format!("zi-{}-", c.agent_id), c.upl, c.base_asset.clone());
        ZeroIntelligenceAgent {
            c,
            p,
            wake_rate,
            coupling,
            rng,
            best_bid: None,
            best_ask: None,
            book,
            meta,
            buffer: None,
            wakeup_id: Arc::from("wakeup"),
            meta_id: Arc::from("meta_child"),
            scratch: Vec::new(),
        }
    }

    /// Sets the optional `min_notional_buffer` of the agent.
    pub fn with_min_notional_buffer(mut self, buffer: Option<Arc<MinNotionalBuffer>>) -> Self {
        self.buffer = buffer;
        self
    }

    /// `_apply_buffer`: one draw of the buffer whenever it is reached (even without a price),
    /// then `max(size, buffered_min_lots)` at `price`. Off: untouched, no draw.
    fn apply_buffer(&mut self, size: i64, price: Option<i64>) -> i64 {
        let Some(spec) = self.buffer.clone() else { return size };
        let b_ppm = draw_buffer_ppm(&spec, &mut self.rng);
        match price {
            None => size,
            Some(p) => size.max(buffered_min_lots(self.c.min_notional_ticks, p, b_ppm)),
        }
    }

    /// Net executed position in lots.
    pub fn position(&self) -> i64 {
        self.book.position
    }
    /// Executed base-asset balance change in balance units (after base-asset fees).
    pub fn base_units(&self) -> i64 {
        self.book.base_units
    }
    /// Number of own open orders known to the agent.
    pub fn open_orders(&self) -> usize {
        self.book.n_open()
    }
    /// Sets the best bid and ask the agent decides from (tests and hosts that bypass the kernel).
    pub fn set_l1(&mut self, bid: Option<i64>, ask: Option<i64>) {
        self.best_bid = bid;
        self.best_ask = ask;
    }
    /// Mutable access to the own-order book (used to feed execution reports directly).
    pub fn book_mut(&mut self) -> &mut OrderBookA {
        &mut self.book
    }

    fn room(&self, side: Side) -> i64 {
        self.book.room(side, self.p.inventory_limit_lots)
    }

    /// `on_timer("wakeup")`: the decision, then re-arm (the exponential draw goes last).
    pub fn wake(&mut self, now: i64, out: &mut Vec<Action>) {
        self.decide(out);
        let d = wakeup_delay(self.wake_rate, &mut self.rng, now, self.coupling.as_deref());
        out.push(timer(&self.wakeup_id, d));
    }

    /// `on_timer("meta_child")`.
    pub fn meta_child(&mut self, out: &mut Vec<Action>) {
        if self.meta.as_ref().is_some_and(|m| m.active()) {
            self.send_child(out);
        }
    }

    /// Runs one wake-up decision (draws `u` and a side, then cancels, posts or takes).
    pub fn decide(&mut self, out: &mut Vec<Action>) {
        let (pl, pm, pc) = (self.p.p_limit, self.p.p_market, self.p.p_cancel);
        let total = pl + pm + pc;
        if total <= 0.0 {
            return;
        }
        let u = u01(&mut self.rng);
        let side = draw_side(&mut self.rng);
        if u < pc / total {
            self.cancel(out);
        } else if u < (pc + pl) / total {
            self.limit(side, out);
        } else if self.meta.is_some() {
            self.metaorder_wake(out);
        } else {
            self.market(side, out);
        }
    }

    fn cancel(&mut self, out: &mut Vec<Action>) {
        let n = self.book.n_open();
        if n == 0 {
            return;
        }
        let i = self.rng.integers(n);
        out.push(Action::Cancel {
            symbol: self.c.symbol.clone(),
            order_id: self.book.open_order_id_at(i),
        });
    }

    fn reference_price(&self, side: Side) -> Option<i64> {
        let same = if side == Side::Buy {
            self.best_bid
        } else {
            self.best_ask
        };
        same.or_else(|| self.mid_reference())
    }

    /// Floor mid of the own L1 view, degrading to the lone known side.
    fn mid_reference(&self) -> Option<i64> {
        match (self.best_bid, self.best_ask) {
            (Some(b), Some(a)) => Some(floor_div(b + a, 2)),
            (Some(b), None) => Some(b),
            (None, Some(a)) => Some(a),
            (None, None) => None,
        }
    }

    fn limit(&mut self, side: Side, out: &mut Vec<Action>) {
        if self.book.n_open() as i64 >= self.p.max_open_orders {
            return;
        }
        let Some(reference) = self.reference_price(side) else {
            return;
        };
        let size = (sample(&self.p.size_lots, &mut self.rng).floor() as i64).max(1);
        let room = self.room(side);
        if room < 1 {
            return;
        }
        let off_bps = sample(&self.p.price_offset_bps, &mut self.rng);
        let offset = round_i64(reference as f64 * off_bps / 10_000.0);
        let price = if side == Side::Buy {
            reference - offset
        } else {
            reference + offset
        };
        let price = price.max(1);
        let size = self.apply_buffer(size, Some(price));
        let size = clip_size(size, room, min_sendable_lots(self.c.min_notional_ticks, price));
        if size < 1 {
            return;
        }
        let mut tif = TimeInForce::Gtc;
        if self.p.no_resting_limits {
            let crosses = if side == Side::Buy {
                self.best_ask.is_some_and(|a| price >= a)
            } else {
                self.best_bid.is_some_and(|b| price <= b)
            };
            if !crosses {
                return;
            }
            tif = TimeInForce::Ioc;
        }
        let cid = self.book.next_cid();
        self.book.add_pending(cid.clone(), side, size);
        out.push(submit(
            cid,
            &self.c.symbol,
            side,
            OrderType::Limit,
            size,
            Some(price),
            Some(tif),
        ));
    }

    fn market(&mut self, side: Side, out: &mut Vec<Action>) {
        let mref = if side == Side::Buy {
            self.best_ask
        } else {
            self.best_bid
        };
        let min_lots = mref.map_or(1, |m| min_sendable_lots(self.c.min_notional_ticks, m));
        let dist = self.p.market_size_lots.as_ref().unwrap_or(&self.p.size_lots);
        let size = draw_base_size(dist, &mut self.rng, 1.0, min_lots);
        let size = self.apply_buffer(size, mref);
        self.send_market(side, size, out);
    }

    /// MARKET order after the inventory clip; returns whether it needed a clip.
    fn send_market(&mut self, side: Side, mut size: i64, out: &mut Vec<Action>) -> bool {
        let room = self.room(side);
        if room < 1 {
            return true;
        }
        let clipped = room < size;
        if clipped {
            let Some(opp) = (if side == Side::Buy {
                self.best_ask
            } else {
                self.best_bid
            }) else {
                return true;
            };
            size = clip_size(size, room, min_sendable_lots(self.c.min_notional_ticks, opp));
            if size < 1 {
                return true;
            }
        }
        let cid = self.book.next_cid();
        self.book.add_pending(cid.clone(), side, size);
        out.push(submit(cid, &self.c.symbol, side, OrderType::Market, size, None, None));
        clipped
    }

    fn metaorder_wake(&mut self, out: &mut Vec<Action>) {
        let meta = self.meta.as_mut().expect("metaorders");
        if meta.active() {
            meta.note_active_wake();
            return;
        }
        if !meta.start(&mut self.rng) {
            return;
        }
        self.send_child(out);
    }

    fn send_child(&mut self, out: &mut Vec<Action>) {
        let reference = self.mid_reference();
        let meta = self.meta.as_mut().expect("metaorders");
        let side = meta.side.expect("active parent has a side");
        let opposite = if side == Side::Buy {
            self.best_ask
        } else {
            self.best_bid
        };
        let notional = meta.next_child_notional(&mut self.rng);
        if let Some(reference) = reference {
            let lots = lots_for(notional, reference.max(1), self.c.lot_value, self.c.lot_ratio);
            let floor = min_sendable_lots(self.c.min_notional_ticks, opposite.unwrap_or(reference));
            let before = out.len();
            let size = self.apply_buffer(floor.max(lots), Some(opposite.unwrap_or(reference)));
            let clipped = self.send_market(side, size, out);
            let n = (out.len() - before) as i64;
            self.meta.as_ref().expect("metaorders").note_child(clipped, n);
        } else {
            meta.note_no_price();
        }
        let meta = self.meta.as_mut().expect("metaorders");
        if let Some(d) = meta.interval_delay(&mut self.rng) {
            out.push(timer(&self.meta_id, d));
        }
    }
}

impl AgentLogic for ZeroIntelligenceAgent {
    fn on_start(&mut self, now: i64, ctx: &mut Ctx) {
        ctx.push(Action::Subscribe(Subscribe::new(
            self.c.symbol.clone(),
            MarketDataKind::L1,
            None,
        )));
        let d = wakeup_delay(self.wake_rate, &mut self.rng, now, self.coupling.as_deref());
        ctx.push(timer(&self.wakeup_id, d));
    }

    fn on_timer(&mut self, timer_id: &str, t_ns: i64, ctx: &mut Ctx) {
        let mut out = std::mem::take(&mut self.scratch);
        match timer_id {
            "wakeup" => self.wake(t_ns, &mut out),
            "meta_child" => self.meta_child(&mut out),
            _ => {}
        }
        for a in out.drain(..) {
            ctx.push(a);
        }
        self.scratch = out;
    }

    fn on_market_data(&mut self, event: &MarketEvent, _ctx: &mut Ctx) {
        if let MarketEvent::L1(q) = event {
            self.best_bid = q.bid_price;
            self.best_ask = q.ask_price;
        }
    }

    fn on_execution_report(&mut self, report: &ExecutionReport, _ctx: &mut Ctx) {
        self.book.on_report(report);
    }
}
