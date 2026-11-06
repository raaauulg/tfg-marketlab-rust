//! `Fundamentalist`: trades towards the
//! (privately perceived) fundamental value. Options covered: threshold rule, `aggressiveness`,
//! `position_target` with optional `dead_band_bps`, antithetic perception-bias pairing per group.
//! It never cancels and ignores `intensity_coupling`.

use crate::common::*;
use crate::fundamental::Fundamental;
use marketlab_config::resolve::ResolvedFundamentalist;
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, Subscribe};
use marketlab_core::rng::stream_rng;
use marketlab_core::types::*;
use std::sync::Arc;

const SIZE_MULTIPLIER_CAP: f64 = 5.0;

/// Antithetic perception biases of a group (ticks, one per replica): pairs `(+b, -b)` with
/// `b = sign * round(sample(perception_noise))`, the odd last replica gets 0. Stream:
/// `fundamentalist_pairing` of the group.
pub fn pairing_biases(seed: u64, group_name: &str, count: usize, p: &ResolvedFundamentalist) -> Vec<i64> {
    pairing_biases_with(&mut stream_rng(seed, group_name, 0, "fundamentalist_pairing"), count, p)
}

/// [`pairing_biases`] with an explicit generator (a scripted one in the exact verification).
pub fn pairing_biases_with<R: Draws + ?Sized>(rng: &mut R, count: usize, p: &ResolvedFundamentalist) -> Vec<i64> {
    let dist = p.perception_noise_bps.rescale(p.bps_to_ticks);
    let mut out = vec![0i64; count];
    let mut first = 0;
    while first + 1 < count {
        let mag = round_i64(sample(&dist, rng));
        let sign = if u01(rng) < 0.5 { 1 } else { -1 };
        out[first] = sign * mag;
        out[first + 1] = -sign * mag;
        first += 2;
    }
    out
}

/// Agent that trades towards the (privately perceived) fundamental value.
#[derive(Clone)]
pub struct Fundamentalist {
    c: Consts,
    p: Arc<ResolvedFundamentalist>,
    fundamental: Arc<Fundamental>,
    wake_rate: f64,
    bias_ticks: i64,
    threshold_ticks: i64,
    rng: AgentRng,
    best_bid: Option<i64>,
    best_ask: Option<i64>,
    book: OrderBookA,
    /// `position_target` episode state (`-1`, `0`, `+1`); only meaningful with the dead band.
    episode_side: i64,
    wakeup_id: Arc<str>,
    scratch: Vec<Action>,
    /// `position_target` counters (observation only), shared with the factory; `None` without the key.
    diag: Option<TargetDiagHandle>,
    /// Instant of the decision in progress (for the 10-minute block series).
    now_ns: i64,
    /// Perception delay of V (`DelayedValueSource`): the agent reads `V(max(0, t - delay_ns))`.
    delay_ns: i64,
}

/// `(limit_price, marketable, reference)` of `_pricing`.
type Pricing = (i64, bool, i64);

impl Fundamentalist {
    /// Construction draws, in order: `wakeup_rate_per_s`, bias magnitude (discarded in a
    /// population: the paired bias replaces it), bias sign (idem), threshold. `paired_bias_ticks`
    /// is the entry of [`pairing_biases`] of this replica; `None` keeps the own draw.
    pub fn new(
        c: Consts,
        p: Arc<ResolvedFundamentalist>,
        rng: impl Into<AgentRng>,
        fundamental: Arc<Fundamental>,
        paired_bias_ticks: Option<i64>,
    ) -> Self {
        let mut rng: AgentRng = rng.into();
        let wake_rate = sample(&p.wakeup_rate_per_s, &mut rng);
        let noise = p.perception_noise_bps.rescale(p.bps_to_ticks);
        let magnitude = sample(&noise, &mut rng);
        let sign = if u01(&mut rng) < 0.5 { 1 } else { -1 };
        let threshold_ticks = round_i64(sample(&p.threshold_bps.rescale(p.bps_to_ticks), &mut rng));
        let own_bias = sign * round_i64(magnitude);
        let book = OrderBookA::new(format!("fund-{}-", c.agent_id), c.upl, c.base_asset.clone());
        Fundamentalist {
            c,
            p,
            fundamental,
            wake_rate,
            bias_ticks: paired_bias_ticks.unwrap_or(own_bias),
            threshold_ticks,
            rng,
            best_bid: None,
            best_ask: None,
            book,
            episode_side: 0,
            wakeup_id: Arc::from("wakeup"),
            scratch: Vec::new(),
            diag: None,
            now_ns: 0,
            delay_ns: 0,
        }
    }

    /// Perception delay of V: the agent learns V `delay_ns` late
    /// (0 = no delay).
    pub fn with_perception_delay(mut self, delay_ns: i64) -> Self {
        self.delay_ns = delay_ns.max(0);
        self
    }

    /// Attach the `position_target` diagnostics handle (created by the factory, read after the run).
    pub fn with_diag(mut self, diag: TargetDiagHandle) -> Self {
        self.diag = Some(diag);
        self
    }

    fn dg(&self, f: impl FnOnce(&mut TargetDiag)) {
        if let Some(d) = &self.diag {
            f(&mut d.lock().unwrap());
        }
    }

    /// Net executed position in lots.
    pub fn position(&self) -> i64 {
        self.book.position
    }
    /// Perception bias of the agent in ticks.
    pub fn perception_bias_ticks(&self) -> i64 {
        self.bias_ticks
    }
    /// Mispricing threshold in ticks that triggers a trade.
    pub fn threshold_ticks(&self) -> i64 {
        self.threshold_ticks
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

    /// `on_timer("wakeup", t)`: decision, then re-arm (no intensity coupling here).
    pub fn wake(&mut self, now: i64, out: &mut Vec<Action>) {
        self.dg(|d| d.wakeups += 1);
        self.decide(now, out);
        let d = exp_delay_ns(self.wake_rate, &mut self.rng);
        out.push(timer(&self.wakeup_id, d));
    }

    /// The V the agent reads at `now`: `V(max(0, now - delay))` (`DelayedValueSource`), plain `V(now)`
    /// without perception delay.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn value_seen(&self, now: i64) -> i64 {
        let t = if self.delay_ns > 0 {
            (now - self.delay_ns).max(0)
        } else {
            now
        };
        self.fundamental
            .value_at(t)
            .unwrap_or_else(|e| panic!("fundamental value: {e:#}"))
    }

    /// Runs one wake-up decision at time `now`.
    pub fn decide(&mut self, now: i64, out: &mut Vec<Action>) {
        let (Some(bid), Some(ask)) = (self.best_bid, self.best_ask) else {
            return;
        };
        let v = self.value_seen(now);
        let perceived = v + self.bias_ticks;
        self.now_ns = now;
        self.decide_with(perceived, bid, ask, out);
    }

    /// The decision for a given perceived value (deterministic given the draw stream).
    pub fn decide_with(&mut self, perceived: i64, bid: i64, ask: i64, out: &mut Vec<Action>) {
        if self.p.position_target_full_ticks.is_some() {
            self.decide_position_target(perceived, bid, ask, out);
            return;
        }
        let side = if perceived > ask + self.threshold_ticks {
            Side::Buy
        } else if perceived < bid - self.threshold_ticks {
            Side::Sell
        } else {
            return;
        };
        let mid = floor_div(bid + ask, 2);
        let mult = ((perceived - mid).abs() as f64 / self.p.mispricing_scale_ticks as f64).min(SIZE_MULTIPLIER_CAP);
        let opp = if side == Side::Buy { ask } else { bid };
        let size = draw_base_size(
            &self.p.size_lots,
            &mut self.rng,
            mult,
            min_sendable_lots(self.c.min_notional_ticks, opp),
        );
        let pricing = self.pricing(side, bid, ask);
        self.place(side, size, pricing, out);
    }

    fn decide_position_target(&mut self, perceived: i64, bid: i64, ask: i64, out: &mut Vec<Action>) {
        let full = self.p.position_target_full_ticks.expect("position_target") as i128;
        let limit = self.p.inventory_limit_lots;
        let gap2 = 2 * perceived as i128 - (bid + ask) as i128;
        let target =
            ((2 * limit as i128 * gap2 + 2 * full).div_euclid(4 * full)).clamp(-(limit as i128), limit as i128) as i64;
        let (known, unknown) = self.book.known_and_unknown();
        let position = self.book.position;
        let now = self.now_ns;
        self.dg(|d| d.note_target(now, target));
        let side = if target > position + known {
            Side::Buy
        } else {
            Side::Sell
        };
        let pos = position
            + if side == Side::Buy {
                known + unknown
            } else {
                known - unknown
            };
        let delta = target - pos;
        if self.p.position_target_band_lots.is_some() {
            self.dg(|d| d.note_gap(now, delta.abs()));
        }
        if delta == 0 || (delta > 0) != (side == Side::Buy) {
            self.dg(|d| d.at_target += 1);
            self.episode_side = 0;
            return;
        }
        if let Some(band) = self.p.position_target_band_lots {
            let sign = if delta > 0 { 1 } else { -1 };
            if self.episode_side != 0 && sign != self.episode_side {
                self.episode_side = 0;
            }
            if self.episode_side == 0 {
                if delta.abs() < band {
                    self.dg(|d| d.in_band += 1);
                    return;
                }
                self.episode_side = sign;
                self.dg(|d| d.rebalance_starts += 1);
            }
        }
        let reduction = pos != 0 && (delta > 0) != (pos > 0);
        let cap = if reduction {
            delta.abs().min(pos.abs())
        } else {
            let passes = if side == Side::Buy {
                perceived > ask + self.threshold_ticks
            } else {
                perceived < bid - self.threshold_ticks
            };
            if !passes {
                self.dg(|d| d.blocked_threshold += 1);
                return;
            }
            delta.abs()
        };
        let pricing = self.pricing(side, bid, ask);
        let mn = self.c.min_notional_ticks;
        let floor = min_sendable_lots(mn, pricing.2);
        if cap < floor {
            self.dg(|d| d.at_target += 1);
            self.episode_side = 0;
            return;
        }
        let mid = floor_div(bid + ask, 2);
        let mult = ((perceived - mid).abs() as f64 / self.p.mispricing_scale_ticks as f64).min(SIZE_MULTIPLIER_CAP);
        let opp = if side == Side::Buy { ask } else { bid };
        let draw = draw_base_size(&self.p.size_lots, &mut self.rng, mult, min_sendable_lots(mn, opp));
        if let Some(qty) = self.place(side, cap.min(draw.max(floor)), pricing, out) {
            if reduction {
                self.dg(|d| {
                    d.orders_reduce += 1;
                    d.lots_reduce += qty;
                });
            } else {
                self.dg(|d| {
                    d.orders_open += 1;
                    d.lots_open += qty;
                });
            }
        }
    }

    fn pricing(&self, side: Side, bid: i64, ask: i64) -> Pricing {
        let aggr = self.p.aggressiveness;
        let step = round_i64(aggr * (ask - bid) as f64);
        if side == Side::Buy {
            let lp = bid + step;
            let marketable = aggr >= 1.0 || lp >= ask;
            (lp, marketable, if marketable { ask } else { lp.max(1) })
        } else {
            let lp = ask - step;
            let marketable = aggr >= 1.0 || lp <= bid;
            (lp, marketable, if marketable { bid } else { lp.max(1) })
        }
    }

    /// Returns the quantity sent, `None` when nothing went out.
    fn place(&mut self, side: Side, size: i64, pricing: Pricing, out: &mut Vec<Action>) -> Option<i64> {
        let room = self.book.room(side, self.p.inventory_limit_lots);
        if room < 1 {
            return None;
        }
        let (lp, marketable, reference) = pricing;
        let size = clip_size(size, room, min_sendable_lots(self.c.min_notional_ticks, reference));
        if size < 1 {
            return None;
        }
        let cid = self.book.next_cid();
        self.book.add_pending(cid.clone(), side, size);
        if marketable {
            out.push(submit(cid, &self.c.symbol, side, OrderType::Market, size, None, None));
        } else {
            out.push(submit(
                cid,
                &self.c.symbol,
                side,
                OrderType::Limit,
                size,
                Some(lp.max(1)),
                Some(TimeInForce::Gtc),
            ));
        }
        Some(size)
    }
}

impl AgentLogic for Fundamentalist {
    fn on_start(&mut self, now: i64, ctx: &mut Ctx) {
        ctx.push(Action::Subscribe(Subscribe::new(
            self.c.symbol.clone(),
            MarketDataKind::L1,
            None,
        )));
        let _ = now;
        let d = exp_delay_ns(self.wake_rate, &mut self.rng);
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
            self.best_bid = q.bid_price;
            self.best_ask = q.ask_price;
        }
    }

    fn on_execution_report(&mut self, report: &ExecutionReport, _ctx: &mut Ctx) {
        self.book.on_report(report);
        if self.p.position_target_band_lots.is_some() {
            let g = self.book.gross_filled;
            self.dg(|d| d.filled_lots_gross = g);
        }
    }
}

#[cfg(test)]
mod delay_tests {
    use super::*;
    use marketlab_config::Dist;

    fn agent(delay: i64) -> Fundamentalist {
        let c = Consts {
            agent_id: 1,
            symbol: Arc::from("BTCUSDT"),
            base_asset: Arc::from("BTC"),
            upl: 1000,
            min_notional_ticks: 50_000,
            start_price_ticks: 1_000_000,
            lot_value: 1e-6,
            lot_ratio: Some((1, 1_000_000)),
        };
        let p = ResolvedFundamentalist {
            wakeup_rate_per_s: Dist::Constant(1.0),
            perception_noise_bps: Dist::Constant(0.0),
            threshold_bps: Dist::Constant(0.0),
            bps_to_ticks: 100.0,
            aggressiveness: 1.0,
            mispricing_scale_ticks: 100,
            size_lots: Dist::Constant(1.0),
            inventory_limit_lots: 1000,
            position_target_full_ticks: None,
            position_target_band_lots: None,
        };
        let ticks: Vec<i64> = (0..20).map(|k| 1_000_000 + 1000 * k).collect();
        let f = Arc::new(Fundamental::Grid {
            step_ns: 1_000_000_000,
            ticks,
        });
        let rng = stream_rng(1, "fund", 0, "strategy");
        Fundamentalist::new(c, Arc::new(p), rng, f, Some(0)).with_perception_delay(delay)
    }

    #[test]
    fn perception_delay_reads_v_late_and_clamps_at_zero() {
        let none = agent(0);
        assert_eq!(none.value_seen(5_500_000_000), 1_005_000);
        let d = agent(2_000_000_000);
        assert_eq!(d.value_seen(5_500_000_000), 1_003_000); // V(3.5 s)
        assert_eq!(d.value_seen(1_000_000_000), 1_000_000); // max(0, 1s - 2s) = V(0)
        assert_eq!(d.value_seen(0), 1_000_000);
    }
}
