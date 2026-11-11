//! v1.1 candidate mechanism (V5, not retained; unused by the v1.1 configurations): slow INFORMED TAKERS. Poisson arrivals (rate `rate_per_s` per agent, stream
//! "strategy"); at each arrival the agent looks at the perp return it perceives over the last `horizon_ms`
//! (r = log P(now) - log P(now - horizon), P = last perp print; the perp reaches it with the group's OUTBOUND latency,
//! which must be >= 100 ms for these agents: they are not HFT) and, if |r| >= `min_move_bp`, sends a MARKET order on
//! the side of sign(r), size lognormal(median `notional_median`, sigma `notional_sigma`) USDT, as long as the
//! inventory stays within +-`max_inventory_notional` (orders that reduce the inventory are always allowed).
//! Otherwise the arrival is skipped. No basis, no V level: only perceived perp increments (like a slow directional
//! trader following the futures). Output `v11_inftaker.json`.
use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, BuildContext, CustomGroupInfo, Units};
use rand::RngCore;
use rand_xoshiro::Xoshiro256PlusPlus;
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

pub const TYPE_NAME: &str = "V11InfTaker";

#[derive(Clone, Debug)]
pub struct Params {
    pub perp_symbol: String,
    pub rate_per_s: f64,
    pub horizon_ms: i64,
    pub min_move_bp: f64,
    pub notional_median: f64,
    pub notional_sigma: f64,
    pub max_inventory_notional: f64,
    pub warmup_s: f64,
}

impl Params {
    pub fn parse(v: &Value) -> Result<Self> {
        let o = v.as_object().ok_or_else(|| anyhow!("params must be a mapping"))?;
        const K: [&str; 8] = [
            "perp_symbol",
            "rate_per_s",
            "horizon_ms",
            "min_move_bp",
            "notional_median",
            "notional_sigma",
            "max_inventory_notional",
            "warmup_s",
        ];
        for k in o.keys() {
            if !K.contains(&k.as_str()) {
                bail!("unknown params key {k:?}");
            }
        }
        let f = |k: &str, d: f64| {
            o.get(k)
                .map(|x| x.as_f64().ok_or_else(|| anyhow!("params.{k} number")))
                .unwrap_or(Ok(d))
        };
        let p = Params {
            perp_symbol: o
                .get("perp_symbol")
                .and_then(|x| x.as_str())
                .unwrap_or("BTCUSDT-PERP")
                .to_string(),
            rate_per_s: f("rate_per_s", 0.05)?,
            horizon_ms: f("horizon_ms", 1000.0)? as i64,
            min_move_bp: f("min_move_bp", 0.5)?,
            notional_median: f("notional_median", 2000.0)?,
            notional_sigma: f("notional_sigma", 1.0)?,
            max_inventory_notional: f("max_inventory_notional", 100000.0)?,
            warmup_s: f("warmup_s", 60.0)?,
        };
        if !(p.rate_per_s > 0.0
            && p.horizon_ms > 0
            && p.min_move_bp >= 0.0
            && p.notional_median > 0.0
            && p.notional_sigma >= 0.0)
        {
            bail!("need rate_per_s > 0, horizon_ms > 0, min_move_bp >= 0, notional_median > 0, notional_sigma >= 0");
        }
        Ok(p)
    }
}

#[derive(Clone, Debug, Default)]
pub struct Diag {
    pub agent_id: i64,
    pub arrivals: i64,
    pub orders: i64,
    pub fill_lots: i64,
    pub fill_notional: f64,
    pub end_inv_lots: i64,
}
pub type DiagH = Rc<RefCell<Diag>>;

#[derive(Clone)]
pub struct V11InfTaker {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<Params>,
    units: Units,
    rng: Xoshiro256PlusPlus,
    hist: VecDeque<(i64, f64)>,
    bid: Option<i64>,
    ask: Option<i64>,
    t0: Option<i64>,
    inv: i64,
    side_pending: i64,
    max_inv_lots: i64,
    n: u64,
    timer: Arc<str>,
    diag: DiagH,
}

impl V11InfTaker {
    fn u01(&mut self) -> f64 {
        ((self.rng.next_u64() >> 11) as f64 + 0.5) / (1u64 << 53) as f64
    }
    fn next_delay(&mut self) -> i64 {
        let u = self.u01();
        ((-u.ln() / self.p.rate_per_s) * 1e9).max(1.0) as i64
    }
    fn normal(&mut self) -> f64 {
        let (u1, u2) = (self.u01(), self.u01());
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
    }
    fn perp_at(&self, t: i64) -> Option<f64> {
        // last perceived print at or before t
        let mut out = None;
        for &(tt, lp) in self.hist.iter() {
            if tt <= t {
                out = Some(lp)
            } else {
                break;
            }
        }
        out
    }
    fn arrive(&mut self, t: i64, ctx: &mut Ctx) {
        self.diag.borrow_mut().arrivals += 1;
        let t0 = *self.t0.get_or_insert(t);
        if ((t - t0) as f64) * 1e-9 < self.p.warmup_s {
            return;
        }
        let (Some(bid), Some(ask)) = (self.bid, self.ask) else {
            return;
        };
        let (Some(now), Some(then)) = (
            self.hist.back().map(|x| x.1),
            self.perp_at(t - self.p.horizon_ms * 1_000_000),
        ) else {
            return;
        };
        let r = now - then;
        if r.abs() < self.p.min_move_bp * 1e-4 {
            return;
        }
        let side = if r > 0.0 { 1 } else { -1 };
        let mid = (bid + ask) / 2;
        let notional = self.p.notional_median * (self.p.notional_sigma * self.normal()).exp();
        let lots = self
            .units
            .lots_for_notional(notional, mid)
            .max(self.units.min_sendable_lots(mid));
        let new_inv = self.inv + side * lots;
        if new_inv.abs() > self.max_inv_lots && new_inv.abs() > self.inv.abs() {
            return;
        }
        self.n += 1;
        ctx.submit(SubmitOrder {
            client_order_id: Arc::from(format!("inf-{}-{}", self.agent_id, self.n)),
            symbol: self.symbol.clone(),
            side: if side > 0 { Side::Buy } else { Side::Sell },
            otype: OrderType::Market,
            quantity: lots,
            price: None,
            stop_price: None,
            time_in_force: None,
            post_only: false,
            stp_mode: None,
        });
        self.side_pending = side;
        self.diag.borrow_mut().orders += 1;
    }
}

impl marketlab_core::kernel::AgentLogic for V11InfTaker {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        ctx.subscribe(Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None));
        ctx.subscribe(Subscribe::new(
            Arc::from(self.p.perp_symbol.as_str()),
            MarketDataKind::ReferenceTrades,
            None,
        ));
        let d = self.next_delay();
        ctx.set_timer(self.timer.clone(), d);
    }
    fn on_l1(&mut self, q: &L1Quote, _ctx: &mut Ctx) {
        self.bid = q.bid_price;
        self.ask = q.ask_price;
    }
    fn on_reference_trade(&mut self, r: &ReferenceTrade, ctx: &mut Ctx) {
        if *r.symbol != *self.p.perp_symbol {
            return;
        }
        let t = ctx.now_ns;
        self.hist.push_back((t, (r.price as f64).ln()));
        let keep = t - (self.p.horizon_ms + 5000) * 1_000_000;
        while self.hist.len() > 1 && self.hist[1].0 <= keep {
            self.hist.pop_front();
        }
    }
    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        if id != &*self.timer {
            return;
        }
        self.arrive(t, ctx);
        let d = self.next_delay();
        ctx.set_timer(self.timer.clone(), d);
    }
    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        if !r.client_order_id.starts_with("inf-") {
            return;
        }
        if matches!(r.status, OrderStatus::PartiallyFilled | OrderStatus::Filled) && r.last_filled_qty > 0 {
            self.inv += self.side_pending * r.last_filled_qty;
            let mut d = self.diag.borrow_mut();
            d.fill_lots += r.last_filled_qty;
            d.fill_notional += r.last_filled_price.unwrap_or(0) as f64 * r.last_filled_qty as f64 * 1e-7;
            d.end_inv_lots = self.inv;
        }
    }
}

#[derive(Default)]
pub struct InfTakerBuilder {
    diags: Vec<DiagH>,
}

impl AgentBuilder for InfTakerBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        let p = Params::parse(params)?;
        Ok(CustomGroupInfo {
            reference_feed_symbol: Some(p.perp_symbol),
        })
    }
    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        let p = Arc::new(Params::parse(ctx.params())?);
        let diag: DiagH = Rc::new(RefCell::new(Diag {
            agent_id: ctx.agent_id,
            ..Default::default()
        }));
        self.diags.push(diag.clone());
        let max_inv_lots = ctx
            .units
            .lots_for_notional(p.max_inventory_notional, ctx.start_price_ticks());
        Ok(Box::new(V11InfTaker {
            agent_id: ctx.agent_id,
            symbol: ctx.symbol(),
            p,
            units: ctx.units,
            rng: ctx.strategy_rng(),
            hist: VecDeque::new(),
            bid: None,
            ask: None,
            t0: None,
            inv: 0,
            side_pending: 0,
            max_inv_lots,
            n: 0,
            timer: Arc::from(format!("inf-arrival-{}", ctx.agent_id)),
            diag,
        }))
    }
    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "v11_inftaker".into(),
            json!({"agents": self.diags.len(), "outputs": "v11_inftaker.json"}),
        );
        Ok(())
    }
    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        let rows: Vec<Value> = self
            .diags
            .iter()
            .map(|d| {
                let d = d.borrow();
                json!({"agent_id": d.agent_id, "arrivals": d.arrivals, "orders": d.orders, "fill_lots": d.fill_lots,
                   "fill_notional": d.fill_notional, "end_inv_lots": d.end_inv_lots})
            })
            .collect();
        std::fs::write(
            run_dir.join("v11_inftaker.json"),
            serde_json::to_vec(&json!({"agents": rows}))?,
        )?;
        Ok(())
    }
}
