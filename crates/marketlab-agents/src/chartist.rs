//! `Chartist`: trades MARKET orders in the
//! direction of the fast-minus-slow EWMA of the L1 mid. Option covered: `intensity_coupling`.

use crate::common::*;
use marketlab_config::resolve::ResolvedChartist;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, Subscribe};
use marketlab_core::types::*;
use std::sync::Arc;

const SIZE_MULTIPLIER_CAP: f64 = 5.0;

/// Trend-following agent: sends MARKET orders in the direction of the fast-minus-slow EWMA of the L1 mid.
///
/// Construction draws, in order: wake-up rate, fast half-life, slow half-life.
///
/// # Panics
/// The agent panics (aborting the run) on an L1 update if a drawn EMA half-life rounds to 0 ns.
#[derive(Clone)]
pub struct Chartist {
    c: Consts,
    p: Arc<ResolvedChartist>,
    wake_rate: f64,
    fast_hl_ns: i64,
    slow_hl_ns: i64,
    coupling: Option<Arc<Intensity>>,
    rng: AgentRng,
    fast: Option<f64>,
    slow: Option<f64>,
    last_ema_ns: Option<i64>,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    book: InflightB,
    wakeup_id: Arc<str>,
    scratch: Vec<Action>,
}

fn ewma(prev: f64, x: f64, dt_ns: i64, half_life_ns: i64) -> f64 {
    // A zero half-life is a division by zero: the run aborts
    assert!(
        half_life_ns != 0,
        "ZeroDivisionError: float division by zero (Chartist EMA half-life rounds to 0 ns)"
    );
    let a = 1.0 - (-(dt_ns as f64) * std::f64::consts::LN_2 / half_life_ns as f64).exp();
    (1.0 - a) * prev + a * x
}

impl Chartist {
    /// Construction draws, in order: `wakeup_rate_per_s`, fast half-life, slow half-life.
    pub fn new(
        c: Consts,
        p: Arc<ResolvedChartist>,
        rng: impl Into<AgentRng>,
        coupling: Option<Arc<Intensity>>,
    ) -> Self {
        let mut rng: AgentRng = rng.into();
        let wake_rate = sample(&p.wakeup_rate_per_s, &mut rng);
        let fast_hl_ns = round_i64(sample(&p.fast_ema_s, &mut rng) * 1e9);
        let slow_hl_ns = round_i64(sample(&p.slow_ema_s, &mut rng) * 1e9);
        let book = InflightB::new(format!("chart-{}-", c.agent_id), c.upl, c.base_asset.clone());
        Chartist {
            c,
            p,
            wake_rate,
            fast_hl_ns,
            slow_hl_ns,
            coupling,
            rng,
            fast: None,
            slow: None,
            last_ema_ns: None,
            best_bid: None,
            best_ask: None,
            book,
            wakeup_id: Arc::from("wakeup"),
            scratch: Vec::new(),
        }
    }

    /// Net executed position in lots.
    pub fn position(&self) -> i64 {
        self.book.position
    }
    /// `(fast, slow)` EWMA half-lives in ns.
    pub fn half_lives_ns(&self) -> (i64, i64) {
        (self.fast_hl_ns, self.slow_hl_ns)
    }
    /// Current `(fast, slow)` EWMA values, `None` before the first two-sided quote.
    pub fn emas(&self) -> (Option<f64>, Option<f64>) {
        (self.fast, self.slow)
    }
    /// Mutable access to the in-flight order book (used to feed execution reports directly).
    pub fn book_mut(&mut self) -> &mut InflightB {
        &mut self.book
    }

    /// L1 update: unilateral quotes and non-advancing times are ignored entirely.
    pub fn on_l1(&mut self, q: &L1Quote) {
        let (Some(bid), Some(ask)) = (q.bid_price, q.ask_price) else {
            return;
        };
        let mid = (bid + ask) as f64 / 2.0;
        match (self.fast, self.slow, self.last_ema_ns) {
            (Some(f), Some(s), Some(last)) => {
                let dt = q.time_ns - last;
                if dt <= 0 {
                    return;
                }
                self.fast = Some(ewma(f, mid, dt, self.fast_hl_ns));
                self.slow = Some(ewma(s, mid, dt, self.slow_hl_ns));
            }
            _ => {
                self.fast = Some(mid);
                self.slow = Some(mid);
            }
        }
        self.last_ema_ns = Some(q.time_ns);
        self.best_bid = Some(bid);
        self.best_ask = Some(ask);
    }

    /// Handles a wake-up: decides, then arms the next one.
    pub fn wake(&mut self, now: i64, out: &mut Vec<Action>) {
        self.decide(out);
        let d = wakeup_delay(self.wake_rate, &mut self.rng, now, self.coupling.as_deref());
        out.push(timer(&self.wakeup_id, d));
    }

    /// Decides whether to send a MARKET order from the current EWMA signal and inventory room.
    pub fn decide(&mut self, out: &mut Vec<Action>) {
        let (Some(fast), Some(slow)) = (self.fast, self.slow) else {
            return;
        };
        let s = fast - slow;
        let side = if s > 0.0 {
            Side::Buy
        } else if s < 0.0 {
            Side::Sell
        } else {
            return;
        };
        let mult = (s.abs() / self.p.signal_scale_ticks.max(1) as f64).min(SIZE_MULTIPLIER_CAP);
        let opp = if side == Side::Buy {
            self.best_ask
        } else {
            self.best_bid
        };
        let mn = self.c.min_notional_ticks;
        let min_lots = opp.map_or(1, |o| min_sendable_lots(mn, o));
        let mut size = draw_base_size(&self.p.size_lots, &mut self.rng, mult, min_lots);
        let room = self.book.room(side, self.p.inventory_limit_lots);
        if room < 1 {
            return;
        }
        if room < size {
            let Some(o) = opp else { return };
            size = clip_size(size, room, min_sendable_lots(mn, o));
            if size < 1 {
                return;
            }
        }
        let cid = self.book.next_cid();
        self.book.add(cid.clone(), side, size);
        out.push(submit(cid, &self.c.symbol, side, OrderType::Market, size, None, None));
    }
}

impl AgentLogic for Chartist {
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
        if timer_id != "wakeup" {
            return;
        }
        let mut out = std::mem::take(&mut self.scratch);
        self.wake(t_ns, &mut out);
        for a in out.drain(..) {
            ctx.push(a);
        }
        self.scratch = out;
    }

    fn on_market_data(&mut self, event: &MarketEvent, _ctx: &mut Ctx) {
        if let MarketEvent::L1(q) = event {
            self.on_l1(q);
        }
    }

    fn on_execution_report(&mut self, report: &ExecutionReport, _ctx: &mut Ctx) {
        self.book.on_report(report);
    }
}
