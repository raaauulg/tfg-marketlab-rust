//! `XoverBridge` agent (see the crate docs and `docs/fase2/PROTOCOL.md`).
//!
//! YAML params (all optional except `mode`):
//! `mode: relay|observe`, `socket` (relay), `grid_ms` (decision grid: 1, 10, 50 or 100; default 100),
//! `start_s` (actions before this instant are dropped and counted; default 600), `depth_levels` (book levels per
//! side in each observation; default 20), `record: light|full` (default light), `trade_latency_ms` (a public trade
//! stamped s is shown at the first step t >= s + this; default 10), `perp_latency_ms` (same for perp prints;
//! default 100), `perp_symbol` (default "BTCUSDT-PERP").
use crate::protocol::{Io, PROTOCOL_VERSION};
use crate::tape::Recorder;
use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, BuildContext, CustomGroupInfo};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

pub const TYPE_NAME: &str = "XoverBridge";
/// Book side as `[price_ticks, quantity_lots]` levels, best first.
type Levels = Vec<[i64; 2]>;
const MS: i64 = 1_000_000;
const RECORD_NS: i64 = 100 * MS;
const KEYS: [&str; 9] = [
    "mode",
    "socket",
    "grid_ms",
    "start_s",
    "depth_levels",
    "record",
    "trade_latency_ms",
    "perp_latency_ms",
    "perp_symbol",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mode {
    Relay,
    Observe,
}

#[derive(Clone, Debug)]
pub struct Params {
    pub mode: Mode,
    pub socket: Option<String>,
    pub grid_ns: i64,
    pub start_ns: i64,
    pub depth: usize,
    pub full: bool,
    pub trade_lat_ns: i64,
    pub perp_lat_ns: i64,
    pub perp_symbol: String,
}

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
        let mode = match o.get("mode").and_then(|x| x.as_str()) {
            Some("relay") => Mode::Relay,
            Some("observe") => Mode::Observe,
            _ => bail!("params.mode must be relay | observe"),
        };
        let socket = o.get("socket").and_then(|x| x.as_str()).map(|s| s.to_string());
        if mode == Mode::Relay && socket.is_none() {
            bail!("relay mode needs params.socket");
        }
        let grid_ms = int("grid_ms", 100)?;
        if ![1, 10, 50, 100].contains(&grid_ms) {
            bail!("grid_ms must be 1, 10, 50 or 100");
        }
        let full = match o.get("record").and_then(|x| x.as_str()).unwrap_or("light") {
            "light" => false,
            "full" => true,
            x => bail!("params.record must be light | full, got {x}"),
        };
        Ok(Params {
            mode,
            socket,
            grid_ns: grid_ms * MS,
            start_ns: int("start_s", 600)? * 1_000_000_000,
            depth: int("depth_levels", 20)?.max(1) as usize,
            full,
            trade_lat_ns: int("trade_latency_ms", 10)? * MS,
            perp_lat_ns: int("perp_latency_ms", 100)? * MS,
            perp_symbol: o
                .get("perp_symbol")
                .and_then(|x| x.as_str())
                .unwrap_or("BTCUSDT-PERP")
                .to_string(),
        })
    }
}

#[derive(Clone, Debug)]
struct Own {
    cid: String,
    side: i64,
    limit: bool,
    order_id: Option<i64>,
    cancel_pending: bool,
    injected: bool,
}

#[derive(Default, Debug)]
pub struct Summary {
    pub agent_id: i64,
    pub fills: Vec<Value>,
    pub inj_fills: Vec<Value>,
    pub counters: BTreeMap<String, i64>,
    pub pos: i64,
    pub inj_pos: i64,
    pub io: [u64; 4],
    pub steps: i64,
    pub ipc_steps: i64,
}

pub type Shared<T> = Rc<RefCell<T>>;

#[derive(Clone)]
pub struct XoverBridge {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<Params>,
    io: Option<Shared<Io>>,
    rec: Shared<Recorder>,
    sum: Shared<Summary>,
    timer: Arc<str>,
    own: HashMap<String, Own>,
    coid: HashMap<Arc<str>, String>,
    own_trade_ids: HashSet<i64>,
    trades: VecDeque<(i64, i64, i64, i64, i64)>,
    perp: VecDeque<(i64, i64, i64)>,
    reports: Vec<Value>,
    inj_results: Vec<Value>,
    last_book: Option<(Levels, Levels)>,
    last_l1: Option<[i64; 4]>,
    sleep_until: i64,
    wake_mask: i64,
    held: VecDeque<(i64, Value)>,
    spike_extra_ns: i64,
    spike_until: i64,
    n_inj: i64,
    step: i64,
    hello_sent: bool,
}

fn side_i(s: Side) -> i64 {
    if s == Side::Buy {
        1
    } else {
        -1
    }
}

const WAKE_TRADES: i64 = 1;
const WAKE_REPORTS: i64 = 2;
const WAKE_L1: i64 = 4;
const WAKE_BOOK: i64 = 8;
const WAKE_PERP: i64 = 16;

impl XoverBridge {
    fn count(&self, k: &str) {
        *self.sum.borrow_mut().counters.entry(k.to_string()).or_insert(0) += 1;
    }

    /// Quantity of this agent's own resting orders on one side, by price. Built from the order ids of `self.own`
    /// through the public book API, so the engine crates need no change.
    fn own_resting(&self, ctx: &Ctx, bids: bool) -> HashMap<i64, i64> {
        let book = ctx.exchange.book();
        let side = if bids { Side::Buy } else { Side::Sell };
        let mut m = HashMap::new();
        for o in self.own.values() {
            if let Some(r) = o.order_id.and_then(|id| book.get_order(id)) {
                if r.side == side && r.agent_id == self.agent_id {
                    *m.entry(r.price).or_insert(0) += r.remaining_qty;
                }
            }
        }
        m
    }

    /// Levels of one side, best first, with this agent's own resting orders removed. A level that only holds own
    /// orders is dropped, so the strategy never sees its own liquidity (ADR-0002).
    fn net_levels(&self, ctx: &Ctx, bids: bool) -> impl Iterator<Item = (i64, i64)> {
        let book = ctx.exchange.book();
        let own = self.own_resting(ctx, bids);
        let levels = if bids { book.bid_levels() } else { book.ask_levels() };
        levels.into_iter().filter_map(move |l| {
            let q = l.quantity - own.get(&l.price).copied().unwrap_or(0);
            (q > 0).then_some((l.price, q))
        })
    }

    /// Top `n` levels of one side, own resting orders removed (aggregated by price).
    fn levels(&self, ctx: &Ctx, bids: bool, n: usize) -> Vec<[i64; 2]> {
        self.net_levels(ctx, bids).take(n).map(|(p, q)| [p, q]).collect()
    }

    /// Whole side, own resting orders removed, keyed by price.
    fn full_side(&self, ctx: &Ctx, bids: bool) -> BTreeMap<i64, i64> {
        self.net_levels(ctx, bids).collect()
    }

    fn submit(&mut self, ctx: &mut Ctx, cid: &str, side: i64, qty: i64, price: Option<i64>, injected: bool) {
        if qty <= 0 || self.own.contains_key(cid) {
            self.count("bad_actions");
            return;
        }
        let coid: Arc<str> = Arc::from(format!("xb-{}-{}", self.agent_id, cid));
        self.coid.insert(coid.clone(), cid.to_string());
        self.own.insert(
            cid.to_string(),
            Own {
                cid: cid.to_string(),
                side,
                limit: price.is_some(),
                order_id: None,
                cancel_pending: false,
                injected,
            },
        );
        let (otype, tif, post_only) = match price {
            Some(_) => (OrderType::Limit, Some(TimeInForce::Gtc), true),
            None => (OrderType::Market, None, false),
        };
        ctx.submit(SubmitOrder {
            client_order_id: coid,
            symbol: self.symbol.clone(),
            side: if side > 0 { Side::Buy } else { Side::Sell },
            otype,
            quantity: qty,
            price,
            stop_price: None,
            time_in_force: tif,
            post_only,
            stp_mode: None,
        });
        self.count(if price.is_some() { "limits" } else { "markets" });
    }

    fn cancel(&mut self, ctx: &mut Ctx, cid: &str) {
        let Some(o) = self.own.get_mut(cid) else {
            self.count("cancel_unknown");
            return;
        };
        match o.order_id {
            Some(oid) if o.limit => {
                if !o.cancel_pending {
                    o.cancel_pending = true;
                    ctx.cancel(oid);
                }
            }
            None if o.limit => o.cancel_pending = true, // sent on ACCEPTED
            _ => {}
        }
        self.count("cancels");
    }

    fn apply_action(&mut self, a: &Value, ctx: &mut Ctx) -> Result<()> {
        let arr = a.as_array().ok_or_else(|| anyhow!("action must be an array"))?;
        let op = arr
            .first()
            .and_then(|x| x.as_str())
            .ok_or_else(|| anyhow!("action op"))?;
        let s = |i: usize| -> Result<String> {
            arr.get(i)
                .and_then(|x| x.as_str())
                .map(|x| x.to_string())
                .ok_or_else(|| anyhow!("action field {i}"))
        };
        let n = |i: usize| -> Result<i64> {
            arr.get(i)
                .and_then(|x| x.as_i64())
                .ok_or_else(|| anyhow!("action field {i}"))
        };
        match op {
            "L" => {
                let (cid, side, price, qty) = (s(1)?, n(2)?, n(3)?, n(4)?);
                self.submit(ctx, &cid, side, qty, Some(price), false)
            }
            "M" => {
                let (cid, side, qty) = (s(1)?, n(2)?, n(3)?);
                self.submit(ctx, &cid, side, qty, None, false)
            }
            "C" => self.cancel(ctx, &s(1)?),
            "X" => {
                let cids: Vec<String> = self
                    .own
                    .values()
                    .filter(|o| o.limit && !o.injected)
                    .map(|o| o.cid.clone())
                    .collect();
                for c in cids {
                    self.cancel(ctx, &c);
                }
            }
            _ => bail!("unknown action op {op}"),
        }
        Ok(())
    }

    fn inject(&mut self, e: &Value, t: i64, ctx: &mut Ctx) -> Value {
        let kind = e.get("kind").and_then(|x| x.as_str()).unwrap_or("");
        match kind {
            "large_order" => {
                let side = e.get("side").and_then(|x| x.as_i64()).unwrap_or(0);
                let qty = e.get("qty").and_then(|x| x.as_i64()).unwrap_or(0);
                if side == 0 || qty <= 0 {
                    return json!({"kind": kind, "ok": false, "reason": "side (+1/-1) and qty (lots > 0) required"});
                }
                self.n_inj += 1;
                let cid = format!("inj{}", self.n_inj);
                self.submit(ctx, &cid, side.signum(), qty, None, true);
                json!({"kind": kind, "ok": true, "cid": cid, "t": t})
            }
            "latency_spike" => {
                let extra = e.get("extra_ms").and_then(|x| x.as_i64()).unwrap_or(0) * MS;
                let dur = e.get("duration_ms").and_then(|x| x.as_i64()).unwrap_or(0) * MS;
                self.spike_extra_ns = extra.max(0);
                self.spike_until = t + dur.max(0);
                json!({"kind": kind, "ok": true, "t": t, "until": self.spike_until})
            }
            "v_jump" | "perp_shock" | "liquidity_withdrawal" => {
                json!({"kind": kind, "ok": false, "reason": "declared in protocol v1, not implemented in this bridge"})
            }
            _ => json!({"kind": kind, "ok": false, "reason": "unknown event kind"}),
        }
    }

    fn record(&mut self, t: i64, ctx: &Ctx) {
        if t % RECORD_NS != 0 {
            return;
        }
        let k = t / RECORD_NS;
        let b = self.levels(ctx, true, 1);
        let a = self.levels(ctx, false, 1);
        let (bb, bq) = b.first().map_or((-1, 0), |l| (l[0], l[1]));
        let (ba, aq) = a.first().map_or((-1, 0), |l| (l[0], l[1]));
        let full = self.rec.borrow().full;
        let sides = if full {
            Some((self.full_side(ctx, true), self.full_side(ctx, false)))
        } else {
            None
        };
        let mut r = self.rec.borrow_mut();
        r.l1.push([k, bb, bq, ba, aq]);
        if let Some((bs, as_)) = sides {
            r.record_book(k, bs, as_);
        }
        r.steps += 1;
    }

    fn step_relay(&mut self, t: i64, ctx: &mut Ctx) -> Result<()> {
        // release held (latency-spiked) actions that are due
        while self.held.front().is_some_and(|(due, _)| *due <= t) {
            let (_, a) = self.held.pop_front().unwrap();
            self.apply_action(&a, ctx)?;
        }
        let depth = self.p.depth;
        let bids = self.levels(ctx, true, depth);
        let asks = self.levels(ctx, false, depth);
        let l1 = [
            bids.first().map_or(-1, |l| l[0]),
            bids.first().map_or(0, |l| l[1]),
            asks.first().map_or(-1, |l| l[0]),
            asks.first().map_or(0, |l| l[1]),
        ];
        let tl = t - self.p.trade_lat_ns;
        let n_tr = self.trades.iter().take_while(|x| x.0 <= tl).count();
        let pl = t - self.p.perp_lat_ns;
        let n_pp = self.perp.iter().take_while(|x| x.0 <= pl).count();
        let book_changed = self.last_book.as_ref().is_none_or(|(b, a)| *b != bids || *a != asks);
        let l1_changed = self.last_l1 != Some(l1);
        let mut events = 0;
        if n_tr > 0 {
            events |= WAKE_TRADES;
        }
        if !self.reports.is_empty() || !self.inj_results.is_empty() {
            events |= WAKE_REPORTS;
        }
        if l1_changed {
            events |= WAKE_L1;
        }
        if book_changed {
            events |= WAKE_BOOK;
        }
        if n_pp > 0 {
            events |= WAKE_PERP;
        }
        self.step += 1;
        self.sum.borrow_mut().steps += 1;
        if t < self.sleep_until && (events & self.wake_mask) == 0 {
            return Ok(()); // nothing the controller asked to be woken for: no IPC this step
        }
        let tr: Vec<Value> = self
            .trades
            .drain(..n_tr)
            .filter(|x| x.4 == 0)
            .map(|x| json!([x.0, x.1, x.2, x.3]))
            .collect();
        let pp: Vec<Value> = self.perp.drain(..n_pp).map(|x| json!([x.0, x.1, x.2])).collect();
        let pos = self.sum.borrow().pos;
        let mut obs = Map::new();
        obs.insert("type".into(), json!("obs"));
        obs.insert("step".into(), json!(self.step));
        obs.insert("t".into(), json!(t));
        obs.insert("trade".into(), json!(t >= self.p.start_ns));
        if book_changed {
            obs.insert("book".into(), json!({"b": bids, "a": asks}));
        }
        obs.insert("tr".into(), Value::Array(tr));
        obs.insert("pp".into(), Value::Array(pp));
        obs.insert("rep".into(), Value::Array(std::mem::take(&mut self.reports)));
        if !self.inj_results.is_empty() {
            obs.insert("inj".into(), Value::Array(std::mem::take(&mut self.inj_results)));
        }
        obs.insert("pos".into(), json!(pos));
        if book_changed {
            self.last_book = Some((bids, asks));
        }
        self.last_l1 = Some(l1);
        let io = self.io.clone().expect("relay without socket");
        let reply = {
            let mut io = io.borrow_mut();
            io.send(&Value::Object(obs))?;
            io.recv()?
        };
        self.sum.borrow_mut().ipc_steps += 1;
        if reply.get("type").and_then(|x| x.as_str()) != Some("act") {
            bail!("expected an act frame, got {reply}");
        }
        self.sleep_until = t + reply.get("sleep_ns").and_then(|x| x.as_i64()).unwrap_or(0).max(0);
        self.wake_mask = reply.get("wake").and_then(|x| x.as_i64()).unwrap_or(0);
        if let Some(inj) = reply.get("inj").and_then(|x| x.as_array()) {
            for e in inj.clone() {
                let r = self.inject(&e, t, ctx);
                self.inj_results.push(r);
            }
        }
        if let Some(acts) = reply.get("a").and_then(|x| x.as_array()) {
            if t < self.p.start_ns {
                if !acts.is_empty() {
                    self.count("actions_before_start");
                }
            } else if t < self.spike_until && self.spike_extra_ns > 0 {
                for a in acts.clone() {
                    self.held.push_back((t + self.spike_extra_ns, a));
                }
            } else {
                for a in acts.clone() {
                    self.apply_action(&a, ctx)?;
                }
            }
        }
        Ok(())
    }
}

impl marketlab_core::kernel::AgentLogic for XoverBridge {
    fn on_start(&mut self, t: i64, ctx: &mut Ctx) {
        ctx.subscribe(Subscribe::new(ctx.symbol.clone(), MarketDataKind::Trades, None));
        ctx.subscribe(Subscribe::new(
            Arc::from(self.p.perp_symbol.as_str()),
            MarketDataKind::ReferenceTrades,
            None,
        ));
        ctx.set_timer(self.timer.clone(), self.p.grid_ns - t.rem_euclid(self.p.grid_ns));
        if self.p.mode == Mode::Relay && !self.hello_sent {
            let path = self.p.socket.clone().unwrap();
            let mut io = Io::connect(&path).unwrap_or_else(|e| panic!("XoverBridge: {e:#}"));
            io.send(&json!({"type": "hello", "protocol": PROTOCOL_VERSION, "agent_id": self.agent_id, "symbol": &*self.symbol,
                "grid_ns": self.p.grid_ns, "start_ns": self.p.start_ns, "depth_levels": self.p.depth, "t": t}))
                .unwrap_or_else(|e| panic!("XoverBridge: {e:#}"));
            self.io = Some(Rc::new(RefCell::new(io)));
            self.hello_sent = true;
        }
    }

    fn on_trade(&mut self, tr: &PublicTrade, _ctx: &mut Ctx) {
        if *tr.symbol != *self.symbol {
            return;
        }
        let own = self.own_trade_ids.contains(&tr.trade_id) as i64;
        let row = (tr.time_ns, tr.price, tr.quantity, side_i(tr.aggressor_side), own);
        self.rec.borrow_mut().trades.push([row.0, row.1, row.2, row.3, row.4]);
        if self.p.mode == Mode::Relay {
            // keep stamp order (deliveries can arrive out of stamp order under random latency)
            let pos = self.trades.iter().rposition(|x| x.0 <= row.0).map_or(0, |i| i + 1);
            self.trades.insert(pos, row);
        }
    }

    fn on_reference_trade(&mut self, r: &ReferenceTrade, ctx: &mut Ctx) {
        if *r.symbol != *self.p.perp_symbol {
            return;
        }
        // Fixed perception latency check: a print must be delivered before its release instant
        // (stamp + perp_latency_ms); otherwise the strategy would see it later than in R1/R2.
        if ctx.now_ns > r.time_ns + self.p.perp_lat_ns {
            self.count("perp_late");
        }
        let row = (r.time_ns, r.price, side_i(r.aggressor_side));
        self.rec.borrow_mut().perp.push([row.0, row.1, row.2]);
        if self.p.mode == Mode::Relay {
            self.perp.push_back(row);
        }
    }

    fn on_timer(&mut self, id: &str, t: i64, ctx: &mut Ctx) {
        if id != &*self.timer {
            return;
        }
        let g = self.p.grid_ns;
        ctx.set_timer(self.timer.clone(), g - t.rem_euclid(g));
        self.record(t, ctx);
        if self.p.mode == Mode::Relay {
            if let Err(e) = self.step_relay(t, ctx) {
                panic!("XoverBridge relay failed at t={t}: {e:#}");
            }
        } else {
            self.sum.borrow_mut().steps += 1;
        }
    }

    fn on_execution_report(&mut self, r: &ExecutionReport, ctx: &mut Ctx) {
        let Some(cid) = self.coid.get(&r.client_order_id).cloned() else {
            return;
        };
        let Some(o) = self.own.get(&cid).cloned() else { return };
        let st = r.status.as_str();
        if let Some(tid) = r.trade_id {
            self.own_trade_ids.insert(tid);
        }
        match r.status {
            OrderStatus::Accepted => {
                self.own.get_mut(&cid).unwrap().order_id = Some(r.order_id);
                if o.cancel_pending && o.limit {
                    ctx.cancel(r.order_id);
                }
            }
            OrderStatus::PartiallyFilled | OrderStatus::Filled if r.last_filled_qty > 0 => {
                let price = r.last_filled_price.expect("fill without price");
                let row = json!([r.time_ns, o.side, price, r.last_filled_qty, o.limit as i64, &cid]);
                let mut s = self.sum.borrow_mut();
                if o.injected {
                    s.inj_pos += o.side * r.last_filled_qty;
                    s.inj_fills.push(row);
                } else {
                    s.pos += o.side * r.last_filled_qty;
                    s.fills.push(row);
                }
            }
            _ => {}
        }
        let done = matches!(
            r.status,
            OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected
        ) || (r.status == OrderStatus::Accepted && !o.limit && r.remaining_qty == 0);
        if r.status == OrderStatus::Rejected {
            self.count("rejects");
        }
        if !o.injected {
            let mut rep = json!({"cid": cid, "st": st, "t": r.time_ns, "rem": r.remaining_qty});
            if r.last_filled_qty > 0 {
                rep["q"] = json!(r.last_filled_qty);
                rep["p"] = json!(r.last_filled_price);
                rep["mk"] = json!(o.limit);
            }
            if let Some(reason) = r.reason {
                rep["why"] = json!(reason.as_str());
            }
            self.reports.push(rep);
        }
        if done && r.status != OrderStatus::Accepted {
            self.own.remove(&cid);
        }
        if !o.limit && r.status == OrderStatus::Expired {
            self.count("market_unfilled_rest");
        }
    }
}

/// Shared state of the one bridge agent built in a run, read back after the run to write the outputs.
type Built = (Shared<Summary>, Shared<Recorder>, Arc<Params>, Option<Shared<Io>>);

#[derive(Default)]
pub struct BridgeBuilder {
    built: Vec<Built>,
    start_price_ticks: i64,
    duration_ns: i64,
}

impl AgentBuilder for BridgeBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        let p = Params::parse(params)?;
        Ok(CustomGroupInfo {
            reference_feed_symbol: Some(p.perp_symbol.clone()),
        })
    }

    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        if !self.built.is_empty() {
            bail!("only one XoverBridge agent per run");
        }
        let p = Arc::new(Params::parse(ctx.params())?);
        let sum = Rc::new(RefCell::new(Summary {
            agent_id: ctx.agent_id,
            ..Default::default()
        }));
        let rec = Rc::new(RefCell::new(Recorder {
            full: p.full,
            ..Default::default()
        }));
        self.built.push((sum.clone(), rec.clone(), p.clone(), None));
        self.start_price_ticks = ctx.start_price_ticks();
        self.duration_ns = ctx.duration_ns();
        Ok(Box::new(XoverBridge {
            agent_id: ctx.agent_id,
            symbol: ctx.symbol(),
            p,
            io: None,
            rec,
            sum,
            timer: Arc::from("xb"),
            own: HashMap::new(),
            coid: HashMap::new(),
            own_trade_ids: HashSet::new(),
            trades: VecDeque::new(),
            perp: VecDeque::new(),
            reports: Vec::new(),
            inj_results: Vec::new(),
            last_book: None,
            last_l1: None,
            sleep_until: 0,
            wake_mask: 0,
            held: VecDeque::new(),
            spike_extra_ns: 0,
            spike_until: 0,
            n_inj: 0,
            step: 0,
            hello_sent: false,
        }))
    }

    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "xover_bridge".into(),
            json!({"agents": self.built.len(), "outputs": ["xover_bridge.json", "tape/"]}),
        );
        Ok(())
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        for (sum, rec, p, _) in &self.built {
            let s = sum.borrow();
            let v = json!({
                "agent_id": s.agent_id, "mode": if p.mode == Mode::Relay {"relay"} else {"observe"},
                "grid_ns": p.grid_ns, "start_ns": p.start_ns, "fills": s.fills, "inj_fills": s.inj_fills,
                "pos": s.pos, "inj_pos": s.inj_pos, "counters": s.counters, "steps": s.steps, "ipc_steps": s.ipc_steps,
                "start_price_ticks": self.start_price_ticks, "duration_ns": self.duration_ns,
            });
            std::fs::write(run_dir.join("xover_bridge.json"), serde_json::to_vec(&v)?)?;
            let meta = json!({"record_ns": RECORD_NS, "full": p.full, "start_price_ticks": self.start_price_ticks,
                "duration_ns": self.duration_ns, "steps": rec.borrow().steps, "trade_cols": ["t_ns","price","qty","aggr","own"],
                "book_cols": ["k","side","price","qty"], "l1_cols": ["k","bid","bid_qty","ask","ask_qty"], "perp_cols": ["t_ns","price","aggr"]});
            rec.borrow().write(&run_dir.join("tape"), meta)?;
        }
        Ok(())
    }
}
