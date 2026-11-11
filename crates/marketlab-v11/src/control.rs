//! Strategy control (v1.1 baseline protocol): the three control strategies of the Python research prototype
//! (`ctl_core.py`) (naive maker, perp->spot lead-lag, 10 s momentum) as a custom agent type
//! `V11Control`. The decision cores are a line-by-line port of `ctl_core.MakerCore / LeadLagCore /
//! MomentumCore` (integers only, exact rational thresholds) and the wrapper follows
//! `ctl_agents._Control` (100 ms timer grid anchored at t = 0, last public L1 seen, perp through
//! REFERENCE_TRADES queried only up to `g - perp_latency` by source stamp, reports of own orders).
//!
//! One addition (pre-registered in the v1.1 study): `start_s` — the core is not called before
//! `g >= start_s` (the sim's warm-up); `start_s: 0` is the original protocol. The real-data backtest
//! of the study applies the same gate.
//!
//! YAML params: `strategy: maker|leadlag|momentum`, optional overrides of the shared control file
//! (`grid_ms` 100, `clip_lots` 10000, `perp_latency_ms` 100, `maker_cap_clips` 3, `maker_lockout_ms`
//! 1000, `ll_x_bp` `[1,1]` (num, den), `ll_hold_ms` 5000, `ll_lockout_ms` 1000, `mom_y_bp` `[2,1]`,
//! `mom_period_ms` 10000, `start_s` 600, `perp_symbol` "BTCUSDT-PERP").
//! Output: `v11_control.json` (fills `[t_ns, side, price, lots, maker, cid]`, final_mid2, end_pos, stats).

use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, BuildContext, CustomGroupInfo};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

pub const TYPE_NAME: &str = "V11Control";
const MS: i64 = 1_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Maker,
    LeadLag,
    Momentum,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Kind::Maker => "maker",
            Kind::LeadLag => "leadlag",
            Kind::Momentum => "momentum",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Params {
    pub kind: Kind,
    pub grid_ns: i64,
    pub clip: i64,
    pub perp_lat_ns: i64,
    pub mm_cap_clips: i64,
    pub mm_lockout_ns: i64,
    pub ll_x_bp: (i64, i64),
    pub ll_hold_ns: i64,
    pub ll_lockout_ns: i64,
    pub mom_y_bp: (i64, i64),
    pub mom_period_ns: i64,
    pub start_ns: i64,
    pub perp_symbol: String,
}

const KEYS: [&str; 13] = [
    "strategy",
    "grid_ms",
    "clip_lots",
    "perp_latency_ms",
    "maker_cap_clips",
    "maker_lockout_ms",
    "ll_x_bp",
    "ll_hold_ms",
    "ll_lockout_ms",
    "mom_y_bp",
    "mom_period_ms",
    "start_s",
    "perp_symbol",
];

impl Params {
    pub fn parse(v: &Value) -> Result<Self> {
        let o = v.as_object().ok_or_else(|| anyhow!("params must be a mapping"))?;
        for k in o.keys() {
            if !KEYS.contains(&k.as_str()) {
                bail!("unknown params key {k:?}; accepted: {KEYS:?}");
            }
        }
        let int = |k: &str, d: i64| -> Result<i64> {
            match o.get(k) {
                None => Ok(d),
                Some(x) => x.as_i64().ok_or_else(|| anyhow!("params.{k} must be an integer")),
            }
        };
        let frac = |k: &str, d: (i64, i64)| -> Result<(i64, i64)> {
            match o.get(k) {
                None => Ok(d),
                Some(Value::Array(a)) if a.len() == 2 => {
                    let n = a[0].as_i64().ok_or_else(|| anyhow!("params.{k}[0] integer"))?;
                    let dd = a[1].as_i64().ok_or_else(|| anyhow!("params.{k}[1] integer"))?;
                    if dd <= 0 || n <= 0 {
                        bail!("params.{k} must be [num>0, den>0]");
                    }
                    Ok((n, dd))
                }
                Some(x) => x
                    .as_i64()
                    .map(|n| (n, 1))
                    .ok_or_else(|| anyhow!("params.{k} must be an integer or [num, den]")),
            }
        };
        let kind = match o.get("strategy").and_then(|x| x.as_str()) {
            Some("maker") => Kind::Maker,
            Some("leadlag") => Kind::LeadLag,
            Some("momentum") => Kind::Momentum,
            _ => bail!("params.strategy must be maker | leadlag | momentum"),
        };
        let p = Params {
            kind,
            grid_ns: int("grid_ms", 100)? * MS,
            clip: int("clip_lots", 10_000)?,
            perp_lat_ns: int("perp_latency_ms", 100)? * MS,
            mm_cap_clips: int("maker_cap_clips", 3)?,
            mm_lockout_ns: int("maker_lockout_ms", 1000)? * MS,
            ll_x_bp: frac("ll_x_bp", (1, 1))?,
            ll_hold_ns: int("ll_hold_ms", 5000)? * MS,
            ll_lockout_ns: int("ll_lockout_ms", 1000)? * MS,
            mom_y_bp: frac("mom_y_bp", (2, 1))?,
            mom_period_ns: int("mom_period_ms", 10_000)? * MS,
            start_ns: int("start_s", 600)? * 1_000_000_000,
            perp_symbol: o
                .get("perp_symbol")
                .and_then(|x| x.as_str())
                .unwrap_or("BTCUSDT-PERP")
                .to_string(),
        };
        if p.grid_ns <= 0 || p.clip <= 0 || p.mom_period_ns % p.grid_ns != 0 {
            bail!("grid_ms > 0, clip_lots > 0 and mom_period_ms a multiple of grid_ms are required");
        }
        Ok(p)
    }
}

/// `|p_new - p_old| / p_old >= num/den` bp, exact (ctl_core.moved).
fn moved(p_new: i64, p_old: i64, thr: (i64, i64)) -> bool {
    ((p_new - p_old).abs() as i128) * 10_000 * thr.1 as i128 >= thr.0 as i128 * p_old as i128
}

fn sgn(x: i64) -> i64 {
    (x > 0) as i64 - (x < 0) as i64
}

#[derive(Clone, Debug)]
enum Intent {
    Mkt {
        side: i64,
        lots: i64,
        cid: String,
    },
    Lmt {
        side: i64,
        price: i64,
        lots: i64,
        cid: String,
    },
    Cxl {
        cid: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum QState {
    New,
    Live,
}

#[derive(Clone, Debug)]
struct Quote {
    cid: String,
    price: i64,
    state: QState,
}

/// Perp last-price series by source stamp (ctl_core.PerpSeries).
#[derive(Clone, Debug, Default)]
struct Perp {
    t: Vec<i64>,
    p: Vec<i64>,
}

impl Perp {
    fn last_at(&self, t: i64) -> Option<i64> {
        let i = self.t.partition_point(|&x| x <= t);
        if i > 0 {
            Some(self.p[i - 1])
        } else {
            None
        }
    }
}

#[derive(Clone, Debug)]
struct Core {
    p: Arc<Params>,
    pos: i64,
    n_orders: i64,
    stats: BTreeMap<String, i64>,
    // maker
    orders: [Option<Quote>; 2], // 0 = bid (+1), 1 = ask (-1)
    dying: HashSet<String>,
    flat_until: i64,
    // leadlag
    ll_state: u8, // 0 idle, 1 in, 2 out
    t_exit: i64,
    t_idle: i64,
    // momentum
    prev_mid2: Option<i64>,
}

fn si(s: i64) -> usize {
    if s > 0 {
        0
    } else {
        1
    }
}

impl Core {
    fn new(p: Arc<Params>) -> Self {
        Core {
            p,
            pos: 0,
            n_orders: 0,
            stats: BTreeMap::new(),
            orders: [None, None],
            dying: HashSet::new(),
            flat_until: -1,
            ll_state: 0,
            t_exit: 0,
            t_idle: 0,
            prev_mid2: None,
        }
    }
    fn count(&mut self, k: &str) {
        *self.stats.entry(k.to_string()).or_insert(0) += 1;
    }
    fn cid(&mut self, tag: &str) -> String {
        self.n_orders += 1;
        format!("{}{}{}", &self.p.kind.name()[..2], tag, self.n_orders)
    }
    fn find(&self, cid: &str) -> Option<usize> {
        (0..2).find(|&i| self.orders[i].as_ref().is_some_and(|o| o.cid == cid))
    }
    fn on_fill(&mut self, side: i64, lots: i64) {
        self.pos += side * lots;
    }
    fn on_live(&mut self, cid: &str) {
        if self.p.kind != Kind::Maker {
            return;
        }
        if let Some(i) = self.find(cid) {
            let o = self.orders[i].as_mut().unwrap();
            if o.state == QState::New {
                o.state = QState::Live;
            }
        }
    }
    fn on_closed(&mut self, cid: &str) {
        if self.p.kind != Kind::Maker {
            return;
        }
        if self.dying.remove(cid) {
            return;
        }
        if let Some(i) = self.find(cid) {
            self.orders[i] = None;
        }
    }
    fn on_rejected(&mut self, cid: &str) {
        if self.p.kind != Kind::Maker {
            return;
        }
        if let Some(i) = self.find(cid) {
            if self.orders[i].as_ref().unwrap().state == QState::New {
                self.orders[i] = None;
                self.count("rejected");
            }
        }
    }
    fn cancel(&mut self, i: usize, out: &mut Vec<Intent>) {
        let o = self.orders[i].take().unwrap();
        self.dying.insert(o.cid.clone());
        out.push(Intent::Cxl { cid: o.cid });
    }

    fn on_tick(&mut self, g: i64, bid: Option<i64>, ask: Option<i64>, perp: &Perp) -> Vec<Intent> {
        match self.p.kind {
            Kind::Maker => self.tick_maker(g, bid, ask),
            Kind::LeadLag => self.tick_leadlag(g, perp),
            Kind::Momentum => self.tick_momentum(g, bid, ask),
        }
    }

    fn tick_maker(&mut self, g: i64, bid: Option<i64>, ask: Option<i64>) -> Vec<Intent> {
        let p = self.p.clone();
        let mut out = Vec::new();
        let cap = p.mm_cap_clips * p.clip;
        let at_cap = self.pos.abs() >= cap;
        if at_cap && g >= self.flat_until {
            let cid = self.cid("F");
            out.push(Intent::Mkt {
                side: -sgn(self.pos),
                lots: self.pos.abs(),
                cid,
            });
            self.flat_until = g + p.mm_lockout_ns;
            self.count("flatten");
        }
        if at_cap || g < self.flat_until {
            for i in 0..2 {
                if self.orders[i].as_ref().is_some_and(|o| o.state == QState::Live) {
                    self.cancel(i, &mut out);
                }
            }
            return out;
        }
        let (Some(bid), Some(ask)) = (bid, ask) else { return out };
        for (s, target, allowed) in [
            (1i64, bid, self.pos + p.clip <= cap),
            (-1i64, ask, self.pos - p.clip >= -cap),
        ] {
            let i = si(s);
            let stale = self.orders[i]
                .as_ref()
                .is_some_and(|o| o.state == QState::Live && (o.price != target || !allowed));
            if stale {
                self.cancel(i, &mut out);
                self.count("requotes");
            }
            if self.orders[i].is_none() && allowed {
                let cid = self.cid(if s > 0 { "B" } else { "A" });
                self.orders[i] = Some(Quote {
                    cid: cid.clone(),
                    price: target,
                    state: QState::New,
                });
                out.push(Intent::Lmt {
                    side: s,
                    price: target,
                    lots: p.clip,
                    cid,
                });
                self.count("quotes");
            }
        }
        out
    }

    fn tick_leadlag(&mut self, g: i64, perp: &Perp) -> Vec<Intent> {
        let p = self.p.clone();
        let mut out = Vec::new();
        if self.ll_state == 1 && g >= self.t_exit {
            if self.pos != 0 {
                let cid = self.cid("X");
                out.push(Intent::Mkt {
                    side: -sgn(self.pos),
                    lots: self.pos.abs(),
                    cid,
                });
            }
            self.ll_state = 2;
            self.t_idle = g + p.ll_lockout_ns;
        } else if self.ll_state == 2 && g >= self.t_idle {
            if self.pos != 0 {
                let cid = self.cid("X");
                out.push(Intent::Mkt {
                    side: -sgn(self.pos),
                    lots: self.pos.abs(),
                    cid,
                });
                self.t_idle = g + p.ll_lockout_ns;
                self.count("exit_retries");
            } else {
                self.ll_state = 0;
            }
        } else if self.ll_state == 0 {
            let pa = perp.last_at(g - p.perp_lat_ns);
            let pb = perp.last_at(g - p.perp_lat_ns - p.grid_ns);
            if let (Some(pa), Some(pb)) = (pa, pb) {
                if pa != pb && moved(pa, pb, p.ll_x_bp) {
                    let cid = self.cid("E");
                    out.push(Intent::Mkt {
                        side: sgn(pa - pb),
                        lots: p.clip,
                        cid,
                    });
                    self.ll_state = 1;
                    self.t_exit = g + p.ll_hold_ns;
                    self.count("signals");
                }
            }
        }
        out
    }

    fn tick_momentum(&mut self, g: i64, bid: Option<i64>, ask: Option<i64>) -> Vec<Intent> {
        let p = self.p.clone();
        let mut out = Vec::new();
        let per = p.mom_period_ns;
        if (g + p.grid_ns) % per == 0 && self.pos != 0 {
            let cid = self.cid("X");
            out.push(Intent::Mkt {
                side: -sgn(self.pos),
                lots: self.pos.abs(),
                cid,
            });
        }
        if g > 0 && g % per == 0 {
            let mid2 = match (bid, ask) {
                (Some(b), Some(a)) => Some(b + a),
                _ => None,
            };
            let prev = self.prev_mid2;
            self.prev_mid2 = mid2;
            if self.pos != 0 {
                let cid = self.cid("X");
                out.push(Intent::Mkt {
                    side: -sgn(self.pos),
                    lots: self.pos.abs(),
                    cid,
                });
                self.count("late_exits");
            } else if let (Some(pv), Some(m)) = (prev, mid2) {
                if moved(m, pv, p.mom_y_bp) {
                    let cid = self.cid("E");
                    out.push(Intent::Mkt {
                        side: sgn(m - pv),
                        lots: p.clip,
                        cid,
                    });
                    self.count("signals");
                }
            }
        }
        out
    }
}

#[derive(Clone, Debug, Default)]
pub struct Summary {
    pub agent_id: i64,
    pub kind: String,
    pub fills: Vec<[Value; 6]>,
    pub final_mid2: Option<i64>,
    pub end_pos: i64,
    pub stats: BTreeMap<String, i64>,
    pub grid_steps: i64,
    pub rejects: i64,
    pub perp_ticks_seen: i64,
}

pub type SummaryHandle = Rc<RefCell<Summary>>;

#[derive(Clone)]
pub struct V11Control {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<Params>,
    core: Core,
    perp: Perp,
    bid: Option<i64>,
    ask: Option<i64>,
    coid_to_cid: HashMap<Arc<str>, String>,
    side: HashMap<String, i64>,
    maker: HashSet<String>,
    order_id: HashMap<String, i64>,
    timer: Arc<str>,
    sum: SummaryHandle,
}

impl V11Control {
    fn submit(&mut self, ctx: &mut Ctx, cid: &str, side: i64, lots: i64, limit: Option<i64>) {
        let coid: Arc<str> = Arc::from(format!("ctl-{}-{}", self.agent_id, cid));
        self.coid_to_cid.insert(coid.clone(), cid.to_string());
        self.side.insert(cid.to_string(), side);
        let (otype, tif, post_only) = match limit {
            Some(_) => (OrderType::Limit, Some(TimeInForce::Gtc), true),
            None => (OrderType::Market, None, false),
        };
        ctx.submit(SubmitOrder {
            client_order_id: coid,
            symbol: self.symbol.clone(),
            side: if side > 0 { Side::Buy } else { Side::Sell },
            otype,
            quantity: lots,
            price: limit,
            stop_price: None,
            time_in_force: tif,
            post_only,
            stp_mode: None,
        });
    }
}

impl marketlab_core::kernel::AgentLogic for V11Control {
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        ctx.subscribe(Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None));
        if self.p.kind == Kind::LeadLag {
            ctx.subscribe(Subscribe::new(
                Arc::from(self.p.perp_symbol.as_str()),
                MarketDataKind::ReferenceTrades,
                None,
            ));
        }
        ctx.set_timer(self.timer.clone(), self.p.grid_ns - t.rem_euclid(self.p.grid_ns));
    }

    fn on_l1(&mut self, q: &L1Quote, _ctx: &mut Ctx) {
        self.bid = q.bid_price;
        self.ask = q.ask_price;
    }

    fn on_reference_trade(&mut self, r: &ReferenceTrade, _ctx: &mut Ctx) {
        if self.p.kind == Kind::LeadLag && *r.symbol == *self.p.perp_symbol {
            self.perp.t.push(r.time_ns);
            self.perp.p.push(r.price);
        }
    }

    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        if id != &*self.timer {
            return;
        }
        let grid = self.p.grid_ns;
        ctx.set_timer(self.timer.clone(), grid - t.rem_euclid(grid));
        {
            let mut s = self.sum.borrow_mut();
            s.grid_steps += 1;
            if let (Some(b), Some(a)) = (self.bid, self.ask) {
                s.final_mid2 = Some(b + a);
            }
            s.perp_ticks_seen = self.perp.t.len() as i64;
        }
        if t < self.p.start_ns {
            return;
        }
        let intents = self.core.on_tick(t, self.bid, self.ask, &self.perp);
        for it in intents {
            match it {
                Intent::Mkt { side, lots, cid } => self.submit(ctx, &cid, side, lots, None),
                Intent::Lmt { side, price, lots, cid } => {
                    self.maker.insert(cid.clone());
                    self.submit(ctx, &cid, side, lots, Some(price));
                }
                Intent::Cxl { cid } => {
                    if let Some(&oid) = self.order_id.get(&cid) {
                        ctx.cancel(oid);
                    }
                }
            }
        }
        let mut s = self.sum.borrow_mut();
        s.end_pos = self.core.pos;
        s.stats = self.core.stats.clone();
    }

    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        let Some(cid) = self.coid_to_cid.get(&r.client_order_id).cloned() else {
            return;
        };
        match r.status {
            OrderStatus::Accepted => {
                self.order_id.insert(cid.clone(), r.order_id);
                self.core.on_live(&cid);
            }
            OrderStatus::PartiallyFilled | OrderStatus::Filled => {
                if r.last_filled_qty > 0 {
                    let side = self.side[&cid];
                    let maker = self.maker.contains(&cid);
                    let price = r.last_filled_price.expect("fill without price");
                    self.sum.borrow_mut().fills.push([
                        json!(r.time_ns),
                        json!(side),
                        json!(price),
                        json!(r.last_filled_qty),
                        json!(maker as i64),
                        json!(cid),
                    ]);
                    self.core.on_fill(side, r.last_filled_qty);
                }
                if r.status == OrderStatus::Filled {
                    self.core.on_closed(&cid);
                }
            }
            OrderStatus::Canceled | OrderStatus::Expired => self.core.on_closed(&cid),
            OrderStatus::Rejected => {
                // as ctl_agents: every REJECTED report counts; the core acts only on a quote still "new"
                self.sum.borrow_mut().rejects += 1;
                self.core.on_rejected(&cid);
            }
            _ => {}
        }
        let mut s = self.sum.borrow_mut();
        s.end_pos = self.core.pos;
    }
}

#[derive(Default)]
pub struct ControlBuilder {
    sums: Vec<SummaryHandle>,
}

impl AgentBuilder for ControlBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        let p = Params::parse(params)?;
        let mut info = CustomGroupInfo::default();
        if p.kind == Kind::LeadLag {
            info.reference_feed_symbol = Some(p.perp_symbol.clone());
        }
        Ok(info)
    }

    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        let p = Arc::new(Params::parse(ctx.params())?);
        let sum: SummaryHandle = Rc::new(RefCell::new(Summary {
            agent_id: ctx.agent_id,
            kind: p.kind.name().into(),
            ..Default::default()
        }));
        self.sums.push(sum.clone());
        Ok(Box::new(V11Control {
            agent_id: ctx.agent_id,
            symbol: ctx.symbol(),
            core: Core::new(p.clone()),
            p,
            perp: Perp::default(),
            bid: None,
            ask: None,
            coid_to_cid: HashMap::new(),
            side: HashMap::new(),
            maker: HashSet::new(),
            order_id: HashMap::new(),
            timer: Arc::from("g"),
            sum,
        }))
    }

    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "v11_control".into(),
            json!({"agents": self.sums.len(), "outputs": "v11_control.json"}),
        );
        Ok(())
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        let agents: Vec<Value> = self
            .sums
            .iter()
            .map(|s| {
                let s = s.borrow();
                json!({"agent_id": s.agent_id, "kind": s.kind, "fills": s.fills, "final_mid2": s.final_mid2, "end_pos": s.end_pos,
                       "stats": s.stats, "grid_steps": s.grid_steps, "rejects": s.rejects, "perp_ticks_seen": s.perp_ticks_seen})
            })
            .collect();
        std::fs::write(
            run_dir.join("v11_control.json"),
            serde_json::to_vec(&json!({"agents": agents}))?,
        )?;
        Ok(())
    }
}
