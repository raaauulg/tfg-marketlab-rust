//! v1.1 candidate mechanism (V10, rejected; unused by the v1.1 configurations): FAR-BOOK LIQUIDITY PROVIDERS. Each agent keeps a symmetric ladder of resting
//! post-only GTC limit orders at `levels` = [[offset_bp, notional_usdt], ...] from the spot mid it VIEWS (L1 only; no perp,
//! no V level; its market data arrives with the group's OUTBOUND latency, which must be >= 100 ms: it is a quoter, not
//! HFT). Bids at floor(mid * (1 - off)), asks at ceil(mid * (1 + off)). When the viewed mid has moved >= `requote_bp`
//! (per-agent threshold drawn once in [0.75, 1.25] x requote_bp) from the ladder's centre, and at least `min_requote_ms`
//! after the previous re-centre, the whole ladder is cancelled and re-sent around the new mid. A slot that is fully
//! filled, cancelled by the exchange or rejected (post-only would take) is re-sent `refill_delay_ms` later around the
//! current centre. Slots that would increase |inventory| beyond `max_inventory_notional` are not sent. Output
//! `v11_farlp.json`.
use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, BuildContext, CustomGroupInfo, Units};
use rand::RngCore;
use rand_xoshiro::Xoshiro256PlusPlus;
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

pub const TYPE_NAME: &str = "V11FarLp";

#[derive(Clone, Debug)]
pub struct Params {
    pub levels: Vec<(f64, f64)>,
    pub requote_bp: f64,
    pub min_requote_ms: i64,
    pub refill_delay_ms: i64,
    pub max_inventory_notional: f64,
    pub warmup_s: f64,
}

impl Params {
    pub fn parse(v: &Value) -> Result<Self> {
        let o = v.as_object().ok_or_else(|| anyhow!("params must be a mapping"))?;
        const K: [&str; 6] = [
            "levels",
            "requote_bp",
            "min_requote_ms",
            "refill_delay_ms",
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
        let mut levels = Vec::new();
        for l in o
            .get("levels")
            .and_then(|x| x.as_array())
            .ok_or_else(|| anyhow!("params.levels: list of [offset_bp, notional]"))?
        {
            let a = l
                .as_array()
                .filter(|a| a.len() == 2)
                .ok_or_else(|| anyhow!("params.levels: each item is [offset_bp, notional]"))?;
            let (off, n) = (a[0].as_f64().unwrap_or(-1.0), a[1].as_f64().unwrap_or(-1.0));
            if !(off > 0.0 && n > 0.0) {
                bail!("params.levels: offset_bp > 0 and notional > 0");
            }
            levels.push((off, n));
        }
        let p = Params {
            levels,
            requote_bp: f("requote_bp", 1.0)?,
            min_requote_ms: f("min_requote_ms", 250.0)? as i64,
            refill_delay_ms: f("refill_delay_ms", 1000.0)? as i64,
            max_inventory_notional: f("max_inventory_notional", 1_000_000.0)?,
            warmup_s: f("warmup_s", 30.0)?,
        };
        if p.levels.is_empty()
            || !(p.requote_bp > 0.0 && p.min_requote_ms >= 0 && p.refill_delay_ms > 0 && p.max_inventory_notional > 0.0)
        {
            bail!("need levels, requote_bp > 0, min_requote_ms >= 0, refill_delay_ms > 0, max_inventory_notional > 0");
        }
        Ok(p)
    }
}

#[derive(Clone, Debug, Default)]
pub struct Diag {
    pub agent_id: i64,
    pub recentres: i64,
    pub submits: i64,
    pub cancels: i64,
    pub rejects: i64,
    pub refills: i64,
    pub fill_lots: i64,
    pub fill_notional: f64,
    pub end_inv_lots: i64,
    pub max_abs_inv_lots: i64,
}
pub type DiagH = Rc<RefCell<Diag>>;

#[derive(Clone, Debug, Default)]
struct Slot {
    side: i64, // +1 bid (buy), -1 ask (sell)
    level: usize,
    gen: u64,
    order_id: Option<i64>,
    live: bool, // sent and not known to be done
    lots: i64,  // remaining lots of the live order (for inventory projection)
}

#[derive(Clone)]
pub struct V11FarLp {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<Params>,
    units: Units,
    thr_bp: f64,
    mid: Option<i64>,
    centre: Option<i64>,
    last_recentre: Option<i64>,
    t0: Option<i64>,
    inv: i64,
    max_inv_lots: i64,
    slots: Vec<Slot>,
    by_coid: HashMap<Arc<str>, (usize, u64)>,
    diag: DiagH,
}

impl V11FarLp {
    fn price(&self, s: &Slot, centre: i64) -> i64 {
        let off = self.p.levels[s.level].0 * 1e-4;
        if s.side > 0 {
            (centre as f64 * (1.0 - off)).floor() as i64
        } else {
            (centre as f64 * (1.0 + off)).ceil() as i64
        }
    }
    fn send(&mut self, k: usize, ctx: &mut Ctx) {
        let Some(c) = self.centre else { return };
        let s = self.slots[k].clone();
        let px = self.price(&s, c);
        let lots = self
            .units
            .lots_for_notional(self.p.levels[s.level].1, px)
            .max(self.units.min_sendable_lots(px));
        // inventory projection: current inventory + all live same-side remaining + this order
        let same: i64 = self
            .slots
            .iter()
            .filter(|x| x.live && x.side == s.side)
            .map(|x| x.lots)
            .sum();
        let proj = self.inv + s.side * (same + lots);
        if proj.abs() > self.max_inv_lots && proj.abs() > self.inv.abs() {
            return;
        }
        let gen = s.gen + 1;
        let coid: Arc<str> = Arc::from(format!("flp-{}-{}-{}", self.agent_id, k, gen));
        self.by_coid.insert(coid.clone(), (k, gen));
        {
            let sl = &mut self.slots[k];
            sl.gen = gen;
            sl.order_id = None;
            sl.live = true;
            sl.lots = lots;
        }
        ctx.submit(SubmitOrder {
            client_order_id: coid,
            symbol: self.symbol.clone(),
            side: if s.side > 0 { Side::Buy } else { Side::Sell },
            otype: OrderType::Limit,
            quantity: lots,
            price: Some(px),
            stop_price: None,
            time_in_force: Some(TimeInForce::Gtc),
            post_only: true,
            stp_mode: None,
        });
        self.diag.borrow_mut().submits += 1;
    }
    fn recentre(&mut self, t: i64, ctx: &mut Ctx) {
        let Some(m) = self.mid else { return };
        self.centre = Some(m);
        self.last_recentre = Some(t);
        self.diag.borrow_mut().recentres += 1;
        for k in 0..self.slots.len() {
            if self.slots[k].live {
                if let Some(oid) = self.slots[k].order_id {
                    ctx.cancel(oid);
                    self.diag.borrow_mut().cancels += 1;
                }
                // an unacknowledged order is left to its fate (its reports are ignored after the generation bump)
            }
            self.slots[k].live = false;
            self.slots[k].lots = 0;
            self.send(k, ctx);
        }
    }
}

impl marketlab_core::kernel::AgentLogic for V11FarLp {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        ctx.subscribe(Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None));
    }
    fn on_l1(&mut self, q: &L1Quote, ctx: &mut Ctx) {
        let (Some(b), Some(a)) = (q.bid_price, q.ask_price) else {
            return;
        };
        let m = (a + b) / 2;
        self.mid = Some(m);
        let t = ctx.now_ns;
        let t0 = *self.t0.get_or_insert(t);
        if ((t - t0) as f64) * 1e-9 < self.p.warmup_s {
            return;
        }
        let moved = match self.centre {
            None => true,
            Some(c) => ((m - c).abs() as f64) * 1e4 / c as f64 >= self.thr_bp,
        };
        let spaced = self
            .last_recentre
            .is_none_or(|l| t - l >= self.p.min_requote_ms * 1_000_000);
        if moved && spaced {
            self.recentre(t, ctx);
        }
    }
    fn on_timer(&mut self, id: &str, _t: i64, ctx: &mut Ctx) {
        let Some(rest) = id.strip_prefix("flp-refill-") else {
            return;
        };
        let mut it = rest.split('-');
        let (Some(k), Some(g)) = (
            it.next().and_then(|x| x.parse::<usize>().ok()),
            it.nth(1).and_then(|x| x.parse::<u64>().ok()),
        ) else {
            return;
        };
        if k < self.slots.len() && self.slots[k].gen == g && !self.slots[k].live {
            self.diag.borrow_mut().refills += 1;
            self.send(k, ctx);
        }
    }
    fn on_execution_report(&mut self, r: &ExecutionReport, ctx: &mut Ctx) {
        let Some(&(k, gen)) = self.by_coid.get(&r.client_order_id) else {
            return;
        };
        let side = self.slots[k].side;
        if matches!(r.status, OrderStatus::PartiallyFilled | OrderStatus::Filled) && r.last_filled_qty > 0 {
            // fills count for the inventory whatever the generation
            self.inv += side * r.last_filled_qty;
            let mut d = self.diag.borrow_mut();
            d.fill_lots += r.last_filled_qty;
            d.fill_notional += r.last_filled_price.unwrap_or(0) as f64 * r.last_filled_qty as f64 * 1e-7;
            d.end_inv_lots = self.inv;
            d.max_abs_inv_lots = d.max_abs_inv_lots.max(self.inv.abs());
        }
        let current = self.slots[k].gen == gen;
        if !current {
            if matches!(r.status, OrderStatus::Accepted) {
                ctx.cancel(r.order_id); // late ack of a superseded order: cancel it
                self.diag.borrow_mut().cancels += 1;
            }
            if matches!(
                r.status,
                OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected
            ) {
                self.by_coid.remove(&r.client_order_id);
            }
            return;
        }
        match r.status {
            OrderStatus::Accepted => {
                self.slots[k].order_id = Some(r.order_id);
            }
            OrderStatus::PartiallyFilled => {
                self.slots[k].lots = r.remaining_qty;
            }
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected => {
                if r.status == OrderStatus::Rejected {
                    self.diag.borrow_mut().rejects += 1;
                }
                self.slots[k].live = false;
                self.slots[k].lots = 0;
                self.slots[k].order_id = None;
                self.by_coid.remove(&r.client_order_id);
                ctx.set_timer(
                    Arc::from(format!("flp-refill-{}-x-{}", k, gen)),
                    self.p.refill_delay_ms * 1_000_000,
                );
            }
            _ => {}
        }
    }
}

#[derive(Default)]
pub struct FarLpBuilder {
    diags: Vec<DiagH>,
}

impl AgentBuilder for FarLpBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        Params::parse(params)?;
        Ok(CustomGroupInfo {
            reference_feed_symbol: None,
        })
    }
    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        let p = Arc::new(Params::parse(ctx.params())?);
        let diag: DiagH = Rc::new(RefCell::new(Diag {
            agent_id: ctx.agent_id,
            ..Default::default()
        }));
        self.diags.push(diag.clone());
        let mut rng: Xoshiro256PlusPlus = ctx.strategy_rng();
        let u = ((rng.next_u64() >> 11) as f64 + 0.5) / (1u64 << 53) as f64;
        let thr_bp = p.requote_bp * (0.75 + 0.5 * u);
        let max_inv_lots = ctx
            .units
            .lots_for_notional(p.max_inventory_notional, ctx.start_price_ticks());
        let mut slots = Vec::new();
        for side in [1i64, -1] {
            for level in 0..p.levels.len() {
                slots.push(Slot {
                    side,
                    level,
                    ..Default::default()
                });
            }
        }
        Ok(Box::new(V11FarLp {
            agent_id: ctx.agent_id,
            symbol: ctx.symbol(),
            p,
            units: ctx.units,
            thr_bp,
            mid: None,
            centre: None,
            last_recentre: None,
            t0: None,
            inv: 0,
            max_inv_lots,
            slots,
            by_coid: HashMap::new(),
            diag,
        }))
    }
    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "v11_farlp".into(),
            json!({"agents": self.diags.len(), "outputs": "v11_farlp.json"}),
        );
        Ok(())
    }
    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        let rows: Vec<Value> = self.diags.iter().map(|d| {
            let d = d.borrow();
            json!({"agent_id": d.agent_id, "recentres": d.recentres, "submits": d.submits, "cancels": d.cancels, "rejects": d.rejects,
                   "refills": d.refills, "fill_lots": d.fill_lots, "fill_notional": d.fill_notional, "end_inv_lots": d.end_inv_lots,
                   "max_abs_inv_lots": d.max_abs_inv_lots})
        }).collect();
        std::fs::write(
            run_dir.join("v11_farlp.json"),
            serde_json::to_vec(&json!({"agents": rows}))?,
        )?;
        Ok(())
    }
}
