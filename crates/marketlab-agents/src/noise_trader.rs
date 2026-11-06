//! `NoiseTrader`: MARKET orders of a
//! random side and size at the fixed start price; sees no market data. Options covered:
//! `intensity_coupling`, `metaorders`.

use crate::common::*;
use crate::min_notional_buffer::{buffered_min_lots, draw_buffer_ppm, MinNotionalBuffer};
use marketlab_config::resolve::ResolvedNoise;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketEvent};
use marketlab_core::types::*;
use std::sync::Arc;

/// Noise trader: MARKET orders of random side and size at the fixed start price; sees no market data.
#[derive(Clone)]
pub struct NoiseTrader {
    c: Consts,
    p: Arc<ResolvedNoise>,
    wake_rate: f64,
    coupling: Option<Arc<Intensity>>,
    rng: AgentRng,
    book: InflightB,
    meta: Option<MetaFlow>,
    /// Optional `min_notional_buffer` (`None`: off, no extra draw).
    buffer: Option<Arc<MinNotionalBuffer>>,
    wakeup_id: Arc<str>,
    meta_id: Arc<str>,
    scratch: Vec<Action>,
}

impl NoiseTrader {
    /// The only construction draw is `wakeup_rate_per_s`.
    pub fn new(
        c: Consts,
        p: Arc<ResolvedNoise>,
        rng: impl Into<AgentRng>,
        coupling: Option<Arc<Intensity>>,
        meta: Option<MetaFlow>,
    ) -> Self {
        let mut rng: AgentRng = rng.into();
        let wake_rate = sample(&p.wakeup_rate_per_s, &mut rng);
        let book = InflightB::new(format!("noise-{}-", c.agent_id), c.upl, c.base_asset.clone());
        NoiseTrader {
            c,
            p,
            wake_rate,
            coupling,
            rng,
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

    /// Applies the buffer: one draw, sized at the start price (not the live price). Off: no draw.
    fn apply_buffer(&mut self, size: i64) -> i64 {
        let Some(spec) = self.buffer.clone() else { return size };
        let b_ppm = draw_buffer_ppm(&spec, &mut self.rng);
        size.max(buffered_min_lots(
            self.c.min_notional_ticks,
            self.c.start_price_ticks,
            b_ppm,
        ))
    }

    /// Net executed position in lots.
    pub fn position(&self) -> i64 {
        self.book.position
    }
    /// Executed base-asset balance change in balance units (after base-asset fees).
    pub fn base_units(&self) -> i64 {
        self.book.base_units
    }
    /// Mutable access to the in-flight order book (used to feed execution reports directly).
    pub fn book_mut(&mut self) -> &mut InflightB {
        &mut self.book
    }

    /// Handles a wake-up: decides, then arms the next one.
    pub fn wake(&mut self, now: i64, out: &mut Vec<Action>) {
        self.decide(out);
        let d = wakeup_delay(self.wake_rate, &mut self.rng, now, self.coupling.as_deref());
        out.push(timer(&self.wakeup_id, d));
    }

    /// Handles the timer of the next child of an active metaorder.
    pub fn meta_child(&mut self, out: &mut Vec<Action>) {
        if self.meta.as_ref().is_some_and(|m| m.active()) {
            self.send_child(out);
        }
    }

    /// Starts a metaorder or sends one noise order, depending on the configuration.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn decide(&mut self, out: &mut Vec<Action>) {
        if self.meta.is_some() {
            let meta = self.meta.as_mut().unwrap();
            if meta.active() {
                meta.note_active_wake();
                return;
            }
            if !meta.start(&mut self.rng) {
                return;
            }
            self.send_child(out);
            return;
        }
        let side = draw_side(&mut self.rng);
        let min_lots = min_sendable_lots(self.c.min_notional_ticks, self.c.start_price_ticks);
        let size = draw_base_size(&self.p.size_lots, &mut self.rng, 1.0, min_lots);
        let size = self.apply_buffer(size);
        self.clip_and_send(side, size, out);
    }

    /// Returns whether the order needed a clip (`room < size`), sent or not.
    fn clip_and_send(&mut self, side: Side, size: i64, out: &mut Vec<Action>) -> bool {
        let room = self.book.room(side, self.p.inventory_limit_lots);
        let clipped = room < size;
        let size = clip_size(
            size,
            room,
            min_sendable_lots(self.c.min_notional_ticks, self.c.start_price_ticks),
        );
        if size < 1 {
            return clipped;
        }
        let cid = self.book.next_cid();
        self.book.add(cid.clone(), side, size);
        out.push(submit(cid, &self.c.symbol, side, OrderType::Market, size, None, None));
        clipped
    }

    fn send_child(&mut self, out: &mut Vec<Action>) {
        let reference = self.c.start_price_ticks;
        let floor = min_sendable_lots(self.c.min_notional_ticks, reference);
        let meta = self.meta.as_mut().expect("metaorders");
        let side = meta.side.expect("active parent has a side");
        let lots = lots_for(
            meta.next_child_notional(&mut self.rng),
            reference.max(1),
            self.c.lot_value,
            self.c.lot_ratio,
        );
        let before = out.len();
        let size = self.apply_buffer(floor.max(lots));
        let clipped = self.clip_and_send(side, size, out);
        let meta = self.meta.as_mut().expect("metaorders");
        meta.note_child(clipped, (out.len() - before) as i64);
        if let Some(d) = meta.interval_delay(&mut self.rng) {
            out.push(timer(&self.meta_id, d));
        }
    }
}

impl AgentLogic for NoiseTrader {
    fn on_start(&mut self, now: i64, ctx: &mut Ctx) {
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

    fn on_market_data(&mut self, _event: &MarketEvent, _ctx: &mut Ctx) {}

    fn on_execution_report(&mut self, report: &ExecutionReport, _ctx: &mut Ctx) {
        self.book.on_report(report);
    }
}
