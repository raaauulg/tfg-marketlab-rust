//! The v1.1 mechanism (candidate V2c): HFT latency-arbitrage TAKERS that read the perpetual (v1.1 design rule:
//! traders with latency < 100 ms may read the perp; quoters keep >= 100 ms and no V-level anchor).
//! Custom type `V11HftArb` (outside the core; the quoters are untouched).
//!
//! State: last perp print p (log), last spot touch (from its own L1 view) and a slow basis estimate
//! b = EMA_H(log mid - log p) (continuous-time EMA, half-life `basis_half_life_s`; the level the arbitrageur believes
//! the spot should hold relative to the perp). Fair spot f = p + b. On every perp print and every L1 update, after the
//! warm-up and at most once per `min_interval_ms`:
//!   * buy  if log(ask) < f - theta - skew(inv): IOC limit at exp(f - exit) (lifts every ask below that price);
//!   * sell if log(bid) > f + theta - skew(inv): IOC limit at exp(f + exit);
//!
//! skew(inv) = skew_bp * inv / max_inventory (a long arbitrageur needs a larger discount to buy more, sells sooner).
//! Size `order_notional` USDT, inventory capped at +-`max_inventory_notional`. The perp reaches the agent with the
//! group profile's OUTBOUND latency (kernel convention for REFERENCE_TRADES), and so do its orders.
//! Output `v11_hftarb.json`: per agent orders, fills, volume, inventory path summary.

use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, BuildContext, CustomGroupInfo, Units};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

pub const TYPE_NAME: &str = "V11HftArb";

#[derive(Clone, Debug)]
pub struct Params {
    pub perp_symbol: String,
    pub theta_bp: f64,
    pub exit_bp: f64,
    pub order_notional: f64,
    pub max_inventory_notional: f64,
    pub skew_bp: f64,
    pub basis_half_life_s: f64,
    pub warmup_s: f64,
    pub min_interval_ms: i64,
}

impl Params {
    pub fn parse(v: &Value) -> Result<Self> {
        let o = v.as_object().ok_or_else(|| anyhow!("params must be a mapping"))?;
        const K: [&str; 9] = [
            "perp_symbol",
            "theta_bp",
            "exit_bp",
            "order_notional",
            "max_inventory_notional",
            "skew_bp",
            "basis_half_life_s",
            "warmup_s",
            "min_interval_ms",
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
            theta_bp: f("theta_bp", 1.0)?,
            exit_bp: f("exit_bp", 0.25)?,
            order_notional: f("order_notional", 20000.0)?,
            max_inventory_notional: f("max_inventory_notional", 200000.0)?,
            skew_bp: f("skew_bp", 1.0)?,
            basis_half_life_s: f("basis_half_life_s", 60.0)?,
            warmup_s: f("warmup_s", 60.0)?,
            min_interval_ms: f("min_interval_ms", 50.0)? as i64,
        };
        if !(p.theta_bp > p.exit_bp && p.exit_bp >= 0.0 && p.order_notional > 0.0 && p.basis_half_life_s > 0.0) {
            bail!("need theta_bp > exit_bp >= 0, order_notional > 0, basis_half_life_s > 0");
        }
        Ok(p)
    }
}

#[derive(Clone, Debug, Default)]
pub struct Diag {
    pub agent_id: i64,
    pub orders: i64,
    pub buys: i64,
    pub sells: i64,
    pub fill_lots: i64,
    pub fill_notional: f64,
    pub fills: i64,
    pub max_abs_inv_lots: i64,
    pub end_inv_lots: i64,
    pub cash_tl: i128,
    pub last_mid2: i64,
}

pub type DiagH = Rc<RefCell<Diag>>;

#[derive(Clone)]
pub struct V11HftArb {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<Params>,
    units: Units,
    lp: Option<f64>,
    bid: Option<i64>,
    ask: Option<i64>,
    b: Option<f64>,
    t_b: i64,
    t0: Option<i64>,
    next_ok: i64,
    inv: i64,
    pending: i64,
    pending_side: i64,
    max_inv_lots: i64,
    n: u64,
    diag: DiagH,
}

impl V11HftArb {
    fn update_basis(&mut self, t: i64) {
        let (Some(lp), Some(b), Some(a)) = (self.lp, self.bid, self.ask) else {
            return;
        };
        let x = (((a + b) as f64) / 2.0).ln() - lp;
        match self.b {
            None => {
                self.b = Some(x);
                self.t_b = t;
            }
            Some(old) => {
                let dt = (t - self.t_b).max(0) as f64 * 1e-9;
                let w = 1.0 - (-dt * std::f64::consts::LN_2 / self.p.basis_half_life_s).exp();
                self.b = Some(old + w * (x - old));
                self.t_b = t;
            }
        }
    }

    fn act(&mut self, t: i64, ctx: &mut Ctx) {
        let t0 = *self.t0.get_or_insert(t);
        if (t - t0) as f64 * 1e-9 < self.p.warmup_s || t < self.next_ok || self.pending != 0 {
            return;
        }
        let (Some(lp), Some(b), Some(bid), Some(ask)) = (self.lp, self.b, self.bid, self.ask) else {
            return;
        };
        let f = lp + b;
        let skew = if self.max_inv_lots > 0 {
            self.p.skew_bp * 1e-4 * self.inv as f64 / self.max_inv_lots as f64
        } else {
            0.0
        };
        let th = self.p.theta_bp * 1e-4;
        let mid = (bid + ask) / 2;
        let lots = self
            .units
            .lots_for_notional(self.p.order_notional, mid)
            .max(self.units.min_sendable_lots(mid));
        let side;
        let px;
        if (ask as f64).ln() < f - th - skew && self.inv + lots <= self.max_inv_lots {
            side = Side::Buy;
            px = (f - self.p.exit_bp * 1e-4).exp().floor() as i64;
        } else if (bid as f64).ln() > f + th - skew && self.inv - lots >= -self.max_inv_lots {
            side = Side::Sell;
            px = (f + self.p.exit_bp * 1e-4).exp().ceil() as i64;
        } else {
            return;
        }
        self.n += 1;
        let coid: Arc<str> = Arc::from(format!("hft-{}-{}", self.agent_id, self.n));
        ctx.submit(SubmitOrder {
            client_order_id: coid,
            symbol: self.symbol.clone(),
            side,
            otype: OrderType::Limit,
            quantity: lots,
            price: Some(px),
            stop_price: None,
            time_in_force: Some(TimeInForce::Ioc),
            post_only: false,
            stp_mode: None,
        });
        self.pending = 1;
        self.pending_side = if side == Side::Buy { 1 } else { -1 };
        self.next_ok = t + self.p.min_interval_ms * 1_000_000;
        let mut d = self.diag.borrow_mut();
        d.orders += 1;
        if side == Side::Buy {
            d.buys += 1
        } else {
            d.sells += 1
        }
    }
}

impl marketlab_core::kernel::AgentLogic for V11HftArb {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        ctx.subscribe(Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None));
        ctx.subscribe(Subscribe::new(
            Arc::from(self.p.perp_symbol.as_str()),
            MarketDataKind::ReferenceTrades,
            None,
        ));
    }

    fn on_l1(&mut self, q: &L1Quote, ctx: &mut Ctx) {
        self.bid = q.bid_price;
        self.ask = q.ask_price;
        let t = ctx.now_ns;
        self.update_basis(t);
        self.act(t, ctx);
    }

    fn on_reference_trade(&mut self, r: &ReferenceTrade, ctx: &mut Ctx) {
        if *r.symbol != *self.p.perp_symbol {
            return;
        }
        self.lp = Some((r.price as f64).ln());
        let t = ctx.now_ns;
        self.update_basis(t);
        self.act(t, ctx);
    }

    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        if !r.client_order_id.starts_with("hft-") {
            return;
        }
        let mut d = self.diag.borrow_mut();
        match r.status {
            OrderStatus::PartiallyFilled | OrderStatus::Filled => {
                if r.last_filled_qty > 0 {
                    let px = r.last_filled_price.unwrap_or(0);
                    self.inv += self.pending_side * r.last_filled_qty;
                    d.cash_tl -= (self.pending_side * px * r.last_filled_qty) as i128;
                    d.fills += 1;
                    d.fill_lots += r.last_filled_qty;
                    d.fill_notional += px as f64 * r.last_filled_qty as f64 * 1e-7;
                    d.max_abs_inv_lots = d.max_abs_inv_lots.max(self.inv.abs());
                    d.end_inv_lots = self.inv;
                }
                if r.status == OrderStatus::Filled {
                    self.pending = 0;
                }
            }
            OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected => self.pending = 0,
            _ => {}
        }
        if let (Some(b), Some(a)) = (self.bid, self.ask) {
            d.last_mid2 = a + b;
        }
    }
}

#[derive(Default)]
pub struct HftArbBuilder {
    diags: Vec<DiagH>,
}

impl AgentBuilder for HftArbBuilder {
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
        let p0 = ctx.start_price_ticks();
        let max_inv_lots = ctx.units.lots_for_notional(p.max_inventory_notional, p0);
        Ok(Box::new(V11HftArb {
            agent_id: ctx.agent_id,
            symbol: ctx.symbol(),
            p,
            units: ctx.units,
            lp: None,
            bid: None,
            ask: None,
            b: None,
            t_b: 0,
            t0: None,
            next_ok: 0,
            inv: 0,
            pending: 0,
            pending_side: 0,
            max_inv_lots,
            n: 0,
            diag,
        }))
    }

    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "v11_hftarb".into(),
            json!({"agents": self.diags.len(), "outputs": "v11_hftarb.json"}),
        );
        Ok(())
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        let rows: Vec<Value> = self.diags.iter().map(|d| {
            let d = d.borrow();
            json!({"agent_id": d.agent_id, "orders": d.orders, "buys": d.buys, "sells": d.sells, "fills": d.fills, "fill_lots": d.fill_lots,
                   "fill_notional": d.fill_notional, "max_abs_inv_lots": d.max_abs_inv_lots, "end_inv_lots": d.end_inv_lots,
                   "cash_tl": d.cash_tl.to_string(), "last_mid2": d.last_mid2})
        }).collect();
        std::fs::write(
            run_dir.join("v11_hftarb.json"),
            serde_json::to_vec(&json!({"agents": rows}))?,
        )?;
        Ok(())
    }
}
