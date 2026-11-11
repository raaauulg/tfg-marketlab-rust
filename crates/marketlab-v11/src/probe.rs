//! User-order probes (v1.1 evaluation batteries: own-order impact, cost by size, sweeps against the depth,
//! metaorders, passive fill probability by queue position). Custom agent type `V11Probe`: it follows
//! the public L1 and, at the instants of a pre-built schedule (JSON file, `params.schedule`), sends
//!
//! * `market`  : a MARKET order of `notional` USDT (lots at the current mid);
//! * `ioc`     : a LIMIT IOC of `notional` USDT with the limit `limit_bp` bp through the mid (sweep);
//! * `passive` : a post-only GTC LIMIT at its own side's best price, cancelled after `life_ms`;
//! * `twap`    : `children` MARKET orders of `notional / children` each, every `span_ms / children`.
//!
//! Everything it sees and gets is written to `v11_probe.json`: per order the L1 seen at decision
//! (bid, ask, quantities), lots, accept time, every fill `[t_ns, price, lots]`, final status. The
//! schedule is the same file for every model version (paired design). No decision depends on the
//! market beyond the mid used to size the order and the touch used to price passive/ioc orders.

use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, BuildContext, CustomGroupInfo, Units};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

pub const TYPE_NAME: &str = "V11Probe";
const MS: i64 = 1_000_000;

#[derive(Clone, Debug)]
pub enum OKind {
    Market,
    Ioc { limit_bp: f64 },
    Passive { life_ns: i64 },
    Twap { span_ns: i64, children: i64 },
}

#[derive(Clone, Debug)]
pub struct Sched {
    pub id: i64,
    pub t_ns: i64,
    pub side: i64,
    pub notional: f64,
    pub kind: OKind,
}

fn parse_schedule(path: &str) -> Result<Vec<Sched>> {
    let txt = std::fs::read_to_string(path).map_err(|e| anyhow!("schedule {path}: {e}"))?;
    let v: Value = serde_json::from_str(&txt)?;
    let arr = v
        .get("orders")
        .and_then(|x| x.as_array())
        .ok_or_else(|| anyhow!("schedule: missing 'orders' list"))?;
    let mut out = Vec::with_capacity(arr.len());
    for (i, o) in arr.iter().enumerate() {
        let g = |k: &str| o.get(k).ok_or_else(|| anyhow!("schedule order {i}: missing {k}"));
        let kind = match g("kind")?.as_str().unwrap_or("") {
            "market" => OKind::Market,
            "ioc" => OKind::Ioc {
                limit_bp: g("limit_bp")?.as_f64().ok_or_else(|| anyhow!("limit_bp"))?,
            },
            "passive" => OKind::Passive {
                life_ns: g("life_ms")?.as_i64().ok_or_else(|| anyhow!("life_ms"))? * MS,
            },
            "twap" => OKind::Twap {
                span_ns: g("span_ms")?.as_i64().ok_or_else(|| anyhow!("span_ms"))? * MS,
                children: g("children")?.as_i64().ok_or_else(|| anyhow!("children"))?,
            },
            k => bail!("schedule order {i}: unknown kind {k:?}"),
        };
        let side = g("side")?.as_i64().ok_or_else(|| anyhow!("side"))?;
        if side != 1 && side != -1 {
            bail!("schedule order {i}: side must be 1 or -1");
        }
        out.push(Sched {
            id: g("id")?.as_i64().ok_or_else(|| anyhow!("id"))?,
            t_ns: g("t_ms")?.as_i64().ok_or_else(|| anyhow!("t_ms"))? * MS,
            side,
            notional: g("notional")?.as_f64().ok_or_else(|| anyhow!("notional"))?,
            kind,
        });
    }
    Ok(out)
}

#[derive(Clone, Debug, Default)]
pub struct Rec {
    pub id: i64,
    pub child: i64,
    pub kind: String,
    pub side: i64,
    pub t_ns: i64,
    pub bid: Option<i64>,
    pub ask: Option<i64>,
    pub bid_qty: i64,
    pub ask_qty: i64,
    pub lots: i64,
    pub price: Option<i64>,
    pub t_accept: Option<i64>,
    pub fills: Vec<[i64; 3]>,
    pub status: String,
    pub t_end: Option<i64>,
    pub skipped: Option<String>,
}

pub type Recs = Rc<RefCell<Vec<Rec>>>;

#[derive(Clone)]
pub struct V11Probe {
    agent_id: i64,
    symbol: Arc<str>,
    units: Units,
    sched: Arc<Vec<Sched>>,
    l1: Option<L1Quote>,
    recs: Recs,
    by_coid: HashMap<Arc<str>, usize>,
    order_id: HashMap<usize, i64>,
}

impl V11Probe {
    fn send(&mut self, ctx: &mut Ctx, t: i64, s: &Sched, child: i64, notional: f64) {
        let mut rec = Rec {
            id: s.id,
            child,
            side: s.side,
            t_ns: t,
            status: "SENT".into(),
            ..Default::default()
        };
        rec.kind = match s.kind {
            OKind::Market => "market",
            OKind::Ioc { .. } => "ioc",
            OKind::Passive { .. } => "passive",
            OKind::Twap { .. } => "twap",
        }
        .into();
        let q = self.l1.clone();
        let (bid, ask) = match &q {
            Some(q) => (q.bid_price, q.ask_price),
            None => (None, None),
        };
        rec.bid = bid;
        rec.ask = ask;
        if let Some(q) = &q {
            rec.bid_qty = q.bid_qty;
            rec.ask_qty = q.ask_qty;
        }
        let (Some(b), Some(a)) = (bid, ask) else {
            rec.skipped = Some("no two-sided L1".into());
            self.recs.borrow_mut().push(rec);
            return;
        };
        let mid = (a + b) / 2;
        let lots = self
            .units
            .lots_for_notional(notional, mid)
            .max(self.units.min_sendable_lots(mid));
        rec.lots = lots;
        let side = if s.side > 0 { Side::Buy } else { Side::Sell };
        let (otype, price, tif, post_only) = match s.kind {
            OKind::Market | OKind::Twap { .. } => (OrderType::Market, None, None, false),
            OKind::Ioc { limit_bp } => {
                let m2 = (a + b) as f64 / 2.0;
                let px = if s.side > 0 {
                    (m2 * (1.0 + limit_bp * 1e-4)).floor()
                } else {
                    (m2 * (1.0 - limit_bp * 1e-4)).ceil()
                } as i64;
                (OrderType::Limit, Some(px), Some(TimeInForce::Ioc), false)
            }
            OKind::Passive { .. } => (
                OrderType::Limit,
                Some(if s.side > 0 { b } else { a }),
                Some(TimeInForce::Gtc),
                true,
            ),
        };
        rec.price = price;
        let coid: Arc<str> = Arc::from(format!("prb-{}-{}-{}", self.agent_id, s.id, child));
        let idx = {
            let mut r = self.recs.borrow_mut();
            r.push(rec);
            r.len() - 1
        };
        self.by_coid.insert(coid.clone(), idx);
        ctx.submit(SubmitOrder {
            client_order_id: coid,
            symbol: self.symbol.clone(),
            side,
            otype,
            quantity: lots,
            price,
            stop_price: None,
            time_in_force: tif,
            post_only,
            stp_mode: None,
        });
        if let OKind::Passive { life_ns } = s.kind {
            ctx.set_timer(Arc::from(format!("x{idx}")), life_ns);
        }
    }
}

impl marketlab_core::kernel::AgentLogic for V11Probe {
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        ctx.subscribe(Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None));
        let sched = self.sched.clone();
        for (k, s) in sched.iter().enumerate() {
            if s.t_ns > t {
                ctx.set_timer(Arc::from(format!("o{k}")), s.t_ns - t);
            }
            if let OKind::Twap { span_ns, children } = s.kind {
                for c in 1..children {
                    let tc = s.t_ns + span_ns * c / children;
                    ctx.set_timer(Arc::from(format!("c{k}_{c}")), tc - t);
                }
            }
        }
    }

    fn on_l1(&mut self, q: &L1Quote, _ctx: &mut Ctx) {
        self.l1 = Some(q.clone());
    }

    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        if let Some(rest) = id.strip_prefix('o') {
            let k: usize = rest.parse().unwrap();
            let s = self.sched[k].clone();
            let n = match s.kind {
                OKind::Twap { children, .. } => s.notional / children as f64,
                _ => s.notional,
            };
            self.send(ctx, t, &s, 0, n);
        } else if let Some(rest) = id.strip_prefix('c') {
            let mut it = rest.split('_');
            let k: usize = it.next().unwrap().parse().unwrap();
            let c: i64 = it.next().unwrap().parse().unwrap();
            let s = self.sched[k].clone();
            if let OKind::Twap { children, .. } = s.kind {
                self.send(ctx, t, &s, c, s.notional / children as f64);
            }
        } else if let Some(rest) = id.strip_prefix('x') {
            let idx: usize = rest.parse().unwrap();
            let live = self.recs.borrow()[idx].t_end.is_none();
            if live {
                if let Some(&oid) = self.order_id.get(&idx) {
                    ctx.cancel(oid);
                }
            }
        }
    }

    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        let Some(&idx) = self.by_coid.get(&r.client_order_id) else {
            return;
        };
        let mut recs = self.recs.borrow_mut();
        let rec = &mut recs[idx];
        match r.status {
            OrderStatus::Accepted => {
                self.order_id.insert(idx, r.order_id);
                rec.t_accept = Some(r.time_ns);
                rec.status = "ACCEPTED".into();
            }
            OrderStatus::PartiallyFilled | OrderStatus::Filled => {
                if r.last_filled_qty > 0 {
                    rec.fills
                        .push([r.time_ns, r.last_filled_price.unwrap_or(0), r.last_filled_qty]);
                }
                if r.status == OrderStatus::Filled {
                    rec.status = "FILLED".into();
                    rec.t_end = Some(r.time_ns);
                }
            }
            OrderStatus::Canceled | OrderStatus::Expired => {
                if rec.t_end.is_none() {
                    rec.status = r.status.as_str().into();
                    rec.t_end = Some(r.time_ns);
                }
            }
            OrderStatus::Rejected => {
                if rec.t_end.is_none() && !self.order_id.contains_key(&idx) {
                    rec.status = format!("REJECTED:{:?}", r.reason);
                    rec.t_end = Some(r.time_ns);
                }
            }
            _ => {}
        }
    }
}

#[derive(Default)]
pub struct ProbeBuilder {
    recs: Vec<(i64, Recs)>,
}

impl AgentBuilder for ProbeBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        let path = params
            .get("schedule")
            .and_then(|x| x.as_str())
            .ok_or_else(|| anyhow!("params.schedule (path) is required"))?;
        parse_schedule(path)?;
        Ok(Default::default())
    }

    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        let path = ctx
            .params()
            .get("schedule")
            .and_then(|x| x.as_str())
            .unwrap()
            .to_string();
        let sched = Arc::new(parse_schedule(&path)?);
        let recs: Recs = Default::default();
        self.recs.push((ctx.agent_id, recs.clone()));
        Ok(Box::new(V11Probe {
            agent_id: ctx.agent_id,
            symbol: ctx.symbol(),
            units: ctx.units,
            sched,
            l1: None,
            recs,
            by_coid: HashMap::new(),
            order_id: HashMap::new(),
        }))
    }

    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "v11_probe".into(),
            json!({"agents": self.recs.len(), "outputs": "v11_probe.json"}),
        );
        Ok(())
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        let mut agents = Vec::new();
        for (id, recs) in &self.recs {
            let rows: Vec<Value> = recs
                .borrow()
                .iter()
                .map(|r| {
                    json!({"id": r.id, "child": r.child, "kind": r.kind, "side": r.side, "t_ns": r.t_ns, "bid": r.bid, "ask": r.ask,
                           "bid_qty": r.bid_qty, "ask_qty": r.ask_qty, "lots": r.lots, "price": r.price, "t_accept": r.t_accept,
                           "fills": r.fills, "status": r.status, "t_end": r.t_end, "skipped": r.skipped})
                })
                .collect();
            agents.push(json!({"agent_id": id, "orders": rows}));
        }
        std::fs::write(
            run_dir.join("v11_probe.json"),
            serde_json::to_vec(&json!({"agents": agents}))?,
        )?;
        Ok(())
    }
}
