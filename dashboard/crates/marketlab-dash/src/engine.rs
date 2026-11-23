//! The engine of a session: a world, the framer of its feed and the low-cadence sampler, advanced one
//! quantum per call. It knows nothing of wall-clock time: given the same description, the same actions
//! at the same boundaries and the same flush decisions, it produces the same frames byte for byte (the
//! pacing figures of the `perf` block are supplied from outside).
//!
//! Frames close by themselves at two points: before a key frame (one at `q = 0`, one every
//! [`EngineConfig::key_every_q`] quanta and one on request), and after the quantum that carries the slow
//! block (every [`EngineConfig::slow_every_q`] quanta and at the horizon). In between, the caller decides
//! when to [`Engine::flush`].

use crate::framer::{Framer, Layout};
use crate::wire::{
    self, Acct, Frame, HashInfo, Lat, Own, Perf, SeatOpen, SeatReport, SeatSlow, Slow, LAT_TO_AGENT, LAT_TO_EXCHANGE,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use marketlab_core::types::{OrderStatus, Side, TimeInForce};
use marketlab_live::probe::HIST_BINS;
use marketlab_live::reference::Expected;
use marketlab_live::tap::TapBatch;
use marketlab_live::{BuildDeps, ProbeMode, SeatOrder, SeatOrderKind, TapMode, World, WorldAction, WorldSpec};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};

/// Version string sent in `hello`.
pub const SERVER: &str = concat!("marketlab-dash ", env!("CARGO_PKG_VERSION"));

/// Nanoseconds in a second.
pub const SECOND_NS: i64 = 1_000_000_000;

/// Cadences of the engine.
#[derive(Clone, Debug)]
pub struct EngineConfig {
    /// Sampling grid of the frames.
    pub quantum_ns: i64,
    /// A key frame every this many quanta (5 s).
    pub key_every_q: u64,
    /// The slow block every this many quanta (1 s).
    pub slow_every_q: u64,
    /// Levels per side whose owners go into `own`.
    pub own_levels: usize,
    /// Compare the book mirror with the kernel at every quantum (tests).
    pub check_every_quantum: bool,
}

impl Default for EngineConfig {
    fn default() -> Self {
        EngineConfig {
            quantum_ns: 100_000_000,
            key_every_q: 50,
            slow_every_q: 10,
            own_levels: 20,
            check_every_quantum: false,
        }
    }
}

/// The reference run a session reproduces, if any.
#[derive(Clone, Debug)]
pub struct ReferenceMatch {
    /// Name of the reference.
    pub name: String,
    /// Its pinned outcome.
    pub expected: Expected,
}

/// Everything that describes a session before it is built.
#[derive(Clone, Debug)]
pub struct SessionDesc {
    /// Session id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Preset it was made from.
    pub preset: String,
    /// Token of the window (`synthetic`, `20260921T12Z`, ...).
    pub window: String,
    /// Human label of the window.
    pub window_label: String,
    /// Start of the window in epoch nanoseconds, if it is a dated window.
    pub t0_abs_ns: Option<i64>,
    /// The world.
    pub spec: WorldSpec,
    /// Leading part run at full speed and shown as warm-up.
    pub warmup_ns: i64,
    /// The reference run this specification is, if any (probes and pacing do not change the hashes).
    pub reference: Option<ReferenceMatch>,
}

/// Seat order known to the desk.
#[derive(Clone, Debug)]
struct DeskOrder {
    seat: usize,
    cid: String,
    side: i8,
    price: Option<i64>,
    order_id: Option<i64>,
    remaining: i64,
}

/// An injection of the protocol (§3).
#[derive(Clone, Debug)]
enum Injection {
    LargeOrder {
        seat: usize,
        side: Side,
        qty: i64,
        limit_price: Option<i64>,
    },
    Cancel {
        seat: usize,
        cid: Option<String>,
        order_id: Option<i64>,
    },
    CancelAll {
        seat: usize,
    },
    /// Needs a world rebuilt on a shocked tape (materialisation, a later milestone).
    PerpShock,
    /// Needs the probes to freeze the makers (a later milestone).
    LiquidityWithdrawal,
}

fn field_i64(a: &Value, key: &str) -> Result<Option<i64>> {
    match a.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_i64()
            .or_else(|| {
                v.as_f64()
                    .filter(|f| f.fract() == 0.0 && f.abs() < 9.0e15)
                    .map(|f| f as i64)
            })
            .map(Some)
            .ok_or_else(|| anyhow!("`{key}` must be an integer")),
    }
}

fn parse_side(a: &Value) -> Result<Side> {
    match a.get("side") {
        Some(v) if v.as_i64() == Some(1) || v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("buy")) => Ok(Side::Buy),
        Some(v) if v.as_i64() == Some(-1) || v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("sell")) => {
            Ok(Side::Sell)
        }
        _ => bail!("`side` must be +1 (buy) or -1 (sell)"),
    }
}

fn parse_injection(a: &Value) -> Result<Injection> {
    let kind = a
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("the action has no `kind`"))?;
    let seat = || -> Result<usize> {
        let s = field_i64(a, "seat")?.unwrap_or(0);
        usize::try_from(s).map_err(|_| anyhow!("`seat` must not be negative"))
    };
    Ok(match kind {
        "large_order" => Injection::LargeOrder {
            seat: seat()?,
            side: parse_side(a)?,
            qty: field_i64(a, "qty")?.ok_or_else(|| anyhow!("`qty` (lots) is required"))?,
            limit_price: field_i64(a, "limit_price")?,
        },
        "cancel" => {
            // `order_id` as reported in `seats.open` (a number, or its text); a text that is no number is
            // taken as the client order id
            let (order_id, cid) = match a.get("order_id") {
                Some(Value::String(t)) => match t.trim().parse::<i64>() {
                    Ok(id) => (Some(id), None),
                    Err(_) => (None, Some(t.clone())),
                },
                _ => (field_i64(a, "order_id")?, None),
            };
            Injection::Cancel {
                seat: seat()?,
                cid: cid.or_else(|| a.get("cid").and_then(Value::as_str).map(str::to_string)),
                order_id,
            }
        }
        "cancel_all" => Injection::CancelAll { seat: seat()? },
        "perp_shock" => Injection::PerpShock,
        "liquidity_withdrawal" => Injection::LiquidityWithdrawal,
        other => bail!("unknown action kind {other:?}"),
    })
}

fn group_latency_ns(meta: &marketlab_live::WorldMeta, profile: &str) -> (f64, f64) {
    let lat = &meta.config.latency;
    let p = lat
        .profiles
        .iter()
        .find(|(n, _)| n == profile)
        .map_or(&lat.default, |(_, p)| p);
    let typical = |d: &marketlab_config::LatencyDist| match d {
        marketlab_config::LatencyDist::Constant { value_ns } => *value_ns as f64,
        marketlab_config::LatencyDist::Uniform { low_ns, high_ns } => (*low_ns + *high_ns) as f64 / 2.0,
        marketlab_config::LatencyDist::Lognormal { median_ns, .. } => *median_ns as f64,
    };
    (typical(&p.inbound), typical(&p.outbound))
}

/// `1 / x`, rounded to an integer when it is one (tick and lot sizes are powers of ten).
fn reciprocal(x: f64) -> f64 {
    let r = 1.0 / x;
    if (r - r.round()).abs() < 1e-6 * r.abs() {
        r.round()
    } else {
        r
    }
}

fn decimal_f64(d: &marketlab_config::Decimal) -> f64 {
    d.to_canonical_string().parse().unwrap_or(f64::NAN)
}

/// The engine of a session. See the module documentation.
pub struct Engine {
    world: World,
    framer: Framer,
    layout: Layout,
    cfg: EngineConfig,
    desc: SessionDesc,
    hello: Value,
    next_q: u64,
    n_quanta: u64,
    key_requested: bool,
    perf: Perf,
    actions: Vec<Value>,
    // desk
    desk: Vec<DeskOrder>,
    desk_seq: u64,
    seat_reports: Vec<Vec<SeatReport>>,
    seat_start: Vec<(f64, f64)>,
    // slow block
    maker_notional: Vec<f64>,
    taker_notional: Vec<f64>,
    lat_prev: Vec<[u64; HIST_BINS]>,
    events_at_slow: u64,
    q_at_slow: u64,
    qupn: f64,
    bupl: f64,
    /// Ticks per quote-asset unit and lots per base-asset unit (`1 / tick_size`, `1 / lot_size`): dividing
    /// by an exact integer keeps round balances round.
    ticks_per_quote: f64,
    lots_per_base: f64,
    // tests
    retain_batch: bool,
    last_batch: Option<TapBatch>,
    fault_at_q: Option<u64>,
}

impl Engine {
    /// Builds the world of `desc` (with probes and the full observer) and the framer of its feed.
    ///
    /// # Errors
    /// Fails if the world cannot be built.
    pub fn build(desc: &SessionDesc, deps: &BuildDeps, cfg: EngineConfig) -> Result<Engine> {
        ensure!(cfg.quantum_ns > 0, "the quantum must be positive");
        ensure!(
            cfg.key_every_q > 0 && cfg.slow_every_q > 0,
            "the cadences must be positive"
        );
        let mut spec = desc.spec.clone();
        spec.probe = ProbeMode::On;
        let deps = BuildDeps {
            tap: TapMode::Full,
            log: deps.log,
            tape_cache: deps.tape_cache.clone(),
        };
        let world = World::build(&spec, &deps).with_context(|| format!("building the world of session {}", desc.id))?;
        let layout = Layout::of(world.meta())?;
        let mut framer = Framer::new(layout.clone(), 0, world.book());
        framer.set_check_every_quantum(cfg.check_every_quantum);
        let n_total = world.meta().n_agents + layout.n_seats;
        let params = world.exchange().params().clone();
        let qupn = params.quote_units_per_notional as f64;
        let bupl = params.base_units_per_lot as f64;
        let n_quanta = (spec.duration_ns + cfg.quantum_ns - 1) / cfg.quantum_ns;
        let seat_start = world
            .meta()
            .seat_ids
            .iter()
            .map(|&id| {
                let b = world.balances(id);
                (
                    (b.base_free + b.base_locked) as f64 / bupl,
                    (b.quote_free + b.quote_locked) as f64 / qupn,
                )
            })
            .collect();
        let mut engine = Engine {
            hello: Value::Null,
            framer,
            layout: layout.clone(),
            cfg,
            desc: desc.clone(),
            next_q: 0,
            n_quanta: n_quanta as u64,
            key_requested: false,
            perf: Perf::default(),
            actions: Vec::new(),
            desk: Vec::new(),
            desk_seq: 0,
            seat_reports: vec![Vec::new(); layout.n_seats],
            seat_start,
            maker_notional: vec![0.0; n_total],
            taker_notional: vec![0.0; n_total],
            lat_prev: vec![[0; HIST_BINS]; layout.n_groups * 2],
            events_at_slow: 0,
            q_at_slow: 0,
            qupn,
            bupl,
            ticks_per_quote: reciprocal(decimal_f64(&world.meta().symbol.tick_size)),
            lots_per_base: reciprocal(decimal_f64(&world.meta().symbol.step_size)),
            retain_batch: false,
            last_batch: None,
            fault_at_q: None,
            world,
        };
        engine.hello = engine.make_hello();
        engine.events_at_slow = engine.world.event_count();
        Ok(engine)
    }

    fn make_hello(&self) -> Value {
        let meta = self.world.meta();
        let groups: Vec<Value> = meta
            .groups
            .iter()
            .enumerate()
            .map(|(g, gi)| {
                let (inbound, outbound) = group_latency_ns(meta, &gi.latency);
                json!({
                    "g": g, "name": gi.name, "kind": gi.type_name, "count": gi.count,
                    "first_agent": gi.first_agent, "latency": {"inbound": inbound, "outbound": outbound},
                })
            })
            .collect();
        let seats = &self.desc.spec.seats;
        let mut window = Map::new();
        window.insert("label".into(), Value::from(self.desc.window_label.clone()));
        if let Some(t0) = self.desc.t0_abs_ns {
            window.insert("t0_abs_ns".into(), Value::from(t0));
        }
        let symbol = &meta.symbol;
        let mut hello = json!({
            "t": "hello",
            "proto": wire::PROTO,
            "server": SERVER,
            "session": {
                "id": self.desc.id,
                "name": self.desc.name,
                "kind": "live",
                "quantum_ns": self.cfg.quantum_ns,
                "horizon_ns": self.desc.spec.duration_ns,
                "warmup_ns": self.desc.warmup_ns,
                "spec": {
                    "preset": self.desc.preset,
                    "window": self.desc.window,
                    "seed": self.desc.spec.seed,
                    "seats": seats.iter().map(|s| json!({"inbound_ns": s.inbound_ns, "outbound_ns": s.outbound_ns}))
                        .collect::<Vec<_>>(),
                    "overrides": {},
                    "actions": [],
                },
                "feeds": [{
                    "feed": 0,
                    "label": "sim",
                    "source": "sim",
                    "symbol": symbol.symbol,
                    "base": symbol.base_asset,
                    "quote": symbol.quote_asset,
                    "tick_size": decimal_f64(&symbol.tick_size),
                    "lot_size": decimal_f64(&symbol.step_size),
                    "price_base": meta.start_price_ticks,
                    "caps": {
                        "interactive": true, "groups": true, "order_counts": true, "l3": false,
                        "accounts": true, "reference": !meta.feed_symbols.is_empty(), "hashes": true,
                    },
                    "groups": groups,
                    "window": window,
                }],
            },
        });
        // the basis the model subtracts from the perpetual to obtain V, when the fundamental replays one
        if let marketlab_config::FundamentalConfig::Replay(r) = &meta.config.fundamental {
            if !meta.feed_symbols.is_empty() {
                hello["session"]["feeds"][0]["ref_base_ticks"] = Value::from(r.base_ticks);
            }
        }
        hello
    }

    /// The `hello` of the session, as built (its action log is empty).
    pub fn hello(&self) -> &Value {
        &self.hello
    }

    /// The `hello` with the action log so far, as stored in a saved recording.
    pub fn hello_with_actions(&self) -> Value {
        let mut h = self.hello.clone();
        h["session"]["spec"]["actions"] = Value::Array(self.actions.clone());
        h
    }

    /// The accepted actions so far.
    pub fn actions(&self) -> &[Value] {
        &self.actions
    }

    /// The description of the session.
    pub fn desc(&self) -> &SessionDesc {
        &self.desc
    }

    /// The configuration of the engine.
    pub fn config(&self) -> &EngineConfig {
        &self.cfg
    }

    /// The world, read-only.
    pub fn world(&self) -> &World {
        &self.world
    }

    /// The framer, read-only.
    pub fn framer(&self) -> &Framer {
        &self.framer
    }

    /// Index of the next quantum to simulate.
    pub fn next_q(&self) -> u64 {
        self.next_q
    }

    /// Number of quanta of the session.
    pub fn n_quanta(&self) -> u64 {
        self.n_quanta
    }

    /// Current boundary of the world, in ns.
    pub fn now_ns(&self) -> i64 {
        self.world.now()
    }

    /// End of the next quantum, in ns (cut to the horizon).
    pub fn next_end_ns(&self) -> i64 {
        ((self.next_q as i64 + 1) * self.cfg.quantum_ns).min(self.desc.spec.duration_ns)
    }

    /// Whether the world reached its horizon.
    pub fn finished(&self) -> bool {
        self.next_q >= self.n_quanta
    }

    /// The next quantum starts a key frame.
    pub fn request_key(&mut self) {
        self.key_requested = true;
    }

    /// The pacing figures of the next slow blocks.
    pub fn set_perf(&mut self, speed: f64, lag_ms: f64) {
        self.perf.speed = speed;
        self.perf.lag_ms = lag_ms;
    }

    /// Keeps the observer batch of the last quantum for [`Engine::last_batch`] (tests).
    pub fn retain_batches(&mut self, on: bool) {
        self.retain_batch = on;
    }

    /// The observer batch of the last quantum, if retained.
    pub fn last_batch(&self) -> Option<&TapBatch> {
        self.last_batch.as_ref()
    }

    /// Makes the step of quantum `q` panic (tests of the session's panic handling).
    pub fn set_fault_at(&mut self, q: Option<u64>) {
        self.fault_at_q = q;
    }

    /// Simulates the next quantum. Returns the frames that closed (zero, one or two).
    ///
    /// # Errors
    /// Fails if the session is finished or the framer fails (book self-check).
    pub fn step(&mut self) -> Result<Vec<Frame>> {
        ensure!(!self.finished(), "the session reached its horizon");
        let q = self.next_q;
        if self.fault_at_q == Some(q) {
            panic!("fault injected at quantum {q}");
        }
        let mut out = Vec::new();
        let key = q.is_multiple_of(self.cfg.key_every_q) || std::mem::take(&mut self.key_requested);
        if key {
            out.extend(self.framer.flush());
        }
        let end = self.next_end_ns();
        self.world.step_until(end);
        let batch = self.world.drain();
        self.framer.add_quantum(q, &batch, self.world.book(), key)?;
        self.observe(&batch);
        self.next_q += 1;
        if self.next_q.is_multiple_of(self.cfg.slow_every_q) || self.finished() {
            let slow = self.slow_block()?;
            self.framer.attach_slow(slow)?;
            out.extend(self.framer.flush());
        }
        if self.retain_batch {
            self.last_batch = Some(batch);
        }
        Ok(out)
    }

    /// Closes the frame being filled, if any.
    pub fn flush(&mut self) -> Option<Frame> {
        self.framer.flush()
    }

    fn observe(&mut self, batch: &TapBatch) {
        for t in &batch.trades {
            let notional = t.price as f64 * t.qty as f64;
            if let Ok(i) = usize::try_from(t.maker_agent) {
                if let Some(v) = self.maker_notional.get_mut(i) {
                    *v += notional;
                }
            }
            if let Ok(i) = usize::try_from(t.taker_agent) {
                if let Some(v) = self.taker_notional.get_mut(i) {
                    *v += notional;
                }
            }
        }
        for r in &batch.seat_reports {
            let Some(seat) = usize::try_from(r.agent_id - self.layout.first_seat_id)
                .ok()
                .filter(|&s| s < self.layout.n_seats)
            else {
                continue;
            };
            let cid = r.client_order_id.to_string();
            self.seat_reports[seat].push(SeatReport {
                ts: r.time_ns,
                order_id: r.order_id,
                cid: cid.clone(),
                status: r.status.as_str().to_string(),
                qty: r.last_filled_qty,
                price: r.last_filled_price,
                remaining: r.remaining_qty,
                reason: r.reason.map(|x| x.as_str().to_string()),
            });
            let terminal = matches!(
                r.status,
                OrderStatus::Filled | OrderStatus::Canceled | OrderStatus::Expired | OrderStatus::Rejected
            );
            let found = self.desk.iter().position(|o| {
                o.seat == seat && (o.order_id == Some(r.order_id) || (o.order_id.is_none() && o.cid == cid))
            });
            if let Some(i) = found {
                if terminal {
                    self.desk.remove(i);
                } else {
                    self.desk[i].order_id = Some(r.order_id);
                    self.desk[i].remaining = r.remaining_qty;
                }
            }
        }
    }

    /// Cumulative fees of every agent `0..n` in the quote and in the base asset, in raw units of the exchange,
    /// from the observer's running totals per agent and asset.
    fn fees_by_agent(&self, n: usize) -> (Vec<i64>, Vec<i64>) {
        let (mut quote, mut base) = (vec![0i64; n], vec![0i64; n]);
        let Some(totals) = self.world.tap_totals() else {
            return (quote, base);
        };
        let params = self.world.exchange().params();
        for ((agent, asset), &units) in &totals.fees_by_agent {
            let Some(i) = usize::try_from(*agent).ok().filter(|&i| i < n) else {
                continue;
            };
            if **asset == *params.quote_asset {
                quote[i] += units;
            } else if **asset == *params.base_asset {
                base[i] += units;
            }
        }
        (quote, base)
    }

    fn slow_block(&mut self) -> Result<Slow> {
        let meta = self.world.meta();
        let n_total = meta.n_agents + self.layout.n_seats;
        // balances and notional per agent (seats follow the population)
        let mut acct = Acct::default();
        let (fee_quote, fee_base) = self.fees_by_agent(n_total);
        for id in 0..n_total {
            let b = self.world.balances(id as i64);
            // quote units -> tick·lot -> quote asset; base units -> lots -> base asset
            let per_quote = self.ticks_per_quote * self.lots_per_base;
            let quote = (b.quote_free + b.quote_locked) as f64 / (self.qupn * per_quote);
            let base = (b.base_free + b.base_locked) as f64 / (self.bupl * self.lots_per_base);
            wire::push(&mut acct.quote_f64, quote);
            wire::push(&mut acct.base_f64, base);
            wire::push(&mut acct.mkr_f64, self.maker_notional[id] / per_quote);
            wire::push(&mut acct.tkr_f64, self.taker_notional[id] / per_quote);
            wire::push(&mut acct.feeq_f64, fee_quote[id] as f64 / (self.qupn * per_quote));
            wire::push(
                &mut acct.feeb_f64,
                fee_base[id] as f64 / (self.bupl * self.lots_per_base),
            );
        }
        // latency samples since the previous block, by group and direction
        let mut cur = vec![[0u64; HIST_BINS]; self.layout.n_groups * 2];
        for id in 0..meta.n_agents {
            let Some(stats) = self.world.probe_stats(id as i64) else {
                continue;
            };
            let g = usize::from(self.layout.group(id as i64));
            if g >= self.layout.n_groups {
                continue;
            }
            // protocol directions: 0 = what reaches the agent (reports, market data, reference prints),
            // 1 = what reaches the exchange (the probe's inbound latency)
            let (to_agent, to_exchange) = cur.split_at_mut(g * 2 + 1);
            let to_agent = &mut to_agent[g * 2];
            for (b, c) in to_agent.iter_mut().enumerate() {
                *c += stats.outbound_reports.counts[b]
                    + stats.outbound_market.counts[b]
                    + stats.outbound_reference.counts[b];
            }
            for (c, n) in to_exchange[0].iter_mut().zip(stats.inbound.counts.iter()) {
                *c += n;
            }
        }
        let mut lat = Lat::default();
        for (slot, (now, prev)) in cur.iter().zip(&self.lat_prev).enumerate() {
            for b in 0..HIST_BINS {
                let c = now[b].saturating_sub(prev[b]);
                if c > 0 {
                    wire::push(&mut lat.g_u8, (slot / 2) as u8);
                    wire::push(
                        &mut lat.dir_u8,
                        if slot % 2 == 0 { LAT_TO_AGENT } else { LAT_TO_EXCHANGE },
                    );
                    wire::push(&mut lat.bin_u8, b as u8);
                    wire::push(&mut lat.c_u32, u32::try_from(c).unwrap_or(u32::MAX));
                }
            }
        }
        self.lat_prev = cur;
        // owners of the best levels
        let book = self.world.book();
        let mut own = Own::default();
        for (side, code, levels) in [
            (Side::Buy, 1i8, book.bid_levels()),
            (Side::Sell, -1i8, book.ask_levels()),
        ] {
            for level in levels.iter().take(self.cfg.own_levels) {
                let mut by_group: BTreeMap<u8, i64> = BTreeMap::new();
                for o in book.level_orders(side, level.price) {
                    *by_group.entry(self.layout.group(o.agent_id)).or_insert(0) += o.remaining_qty;
                }
                let p = self.layout.offset(level.price)?;
                for (g, q) in by_group {
                    wire::push(&mut own.s_i8, code);
                    wire::push(&mut own.p_i32, p);
                    wire::push(&mut own.g_u8, g);
                    wire::push(&mut own.q_f64, q as f64);
                }
            }
        }
        let events = self.world.event_count();
        let sim_s = (self.next_q - self.q_at_slow) as f64 * self.cfg.quantum_ns as f64 / SECOND_NS as f64;
        let events_per_s = if sim_s > 0.0 {
            (events - self.events_at_slow) as f64 / sim_s
        } else {
            0.0
        };
        self.events_at_slow = events;
        self.q_at_slow = self.next_q;
        let seats = (self.layout.n_seats > 0).then(|| {
            (0..self.layout.n_seats)
                .map(|k| {
                    let b = self.world.balances(self.layout.first_seat_id + k as i64);
                    let (base0, quote0) = self.seat_start[k];
                    SeatSlow {
                        seat: k as u32,
                        pos_f64: wire::bin([(b.base_free + b.base_locked) as f64 / self.bupl - base0]),
                        cash_f64: wire::bin([(b.quote_free + b.quote_locked) as f64 / self.qupn - quote0]),
                        open: self
                            .desk
                            .iter()
                            .filter(|o| o.seat == k)
                            .filter_map(|o| {
                                o.order_id.map(|id| SeatOpen {
                                    order_id: id,
                                    cid: o.cid.clone(),
                                    side: o.side,
                                    price: o.price,
                                    remaining: o.remaining,
                                })
                            })
                            .collect(),
                        reports: std::mem::take(&mut self.seat_reports[k]),
                    }
                })
                .collect()
        });
        Ok(Slow {
            acct: Some(acct),
            lat: Some(lat),
            own: Some(own),
            hash: Some(HashInfo {
                log: self.world.log_hash(),
                events,
            }),
            perf: Some(Perf {
                speed: self.perf.speed,
                lag_ms: self.perf.lag_ms,
                events_per_s,
            }),
            seats,
        })
    }

    /// Applies an injection (protocol §3) at the current boundary and returns its record for the action
    /// log. The record says at which boundary it was applied, so the pair (description, action log)
    /// reproduces the session.
    ///
    /// # Errors
    /// Fails, with a message for the client, if the action is malformed, needs what the session does not
    /// have (a seat), or is not available yet (`perp_shock`, `liquidity_withdrawal`).
    pub fn inject(&mut self, action: &Value) -> Result<Value> {
        ensure!(!self.finished(), "the session reached its horizon");
        let injection = parse_injection(action)?;
        let boundary = self.world.now();
        let n_seats = self.layout.n_seats;
        let need_seat = |seat: usize| -> Result<()> {
            if n_seats == 0 {
                bail!("this session has no desk seat: create it with `seats` >= 1 to inject orders");
            }
            ensure!(seat < n_seats, "seat {seat} does not exist (the session has {n_seats})");
            Ok(())
        };
        let mut record = Map::new();
        record.insert("boundary_ns".into(), Value::from(boundary));
        record.insert("at_ns".into(), Value::from(boundary));
        match injection {
            Injection::LargeOrder {
                seat,
                side,
                qty,
                limit_price,
            } => {
                need_seat(seat)?;
                ensure!(qty > 0, "`qty` must be a positive number of lots");
                ensure!(
                    limit_price.is_none_or(|p| p > 0),
                    "`limit_price` must be a positive price in ticks"
                );
                self.desk_seq += 1;
                let cid = format!("desk-{seat}-{}", self.desk_seq);
                let order = SeatOrder {
                    client_order_id: cid.clone(),
                    side,
                    qty_lots: qty,
                    kind: match limit_price {
                        None => SeatOrderKind::Market,
                        Some(p) => SeatOrderKind::Limit {
                            price_ticks: p,
                            time_in_force: TimeInForce::Gtc,
                            post_only: false,
                        },
                    },
                };
                self.world.inject(boundary, WorldAction::SeatOrder { seat, order })?;
                self.desk.push(DeskOrder {
                    seat,
                    cid: cid.clone(),
                    side: if side == Side::Buy { 1 } else { -1 },
                    price: limit_price,
                    order_id: None,
                    remaining: qty,
                });
                record.insert("cid".into(), Value::from(cid));
            }
            Injection::Cancel { seat, cid, order_id } => {
                need_seat(seat)?;
                let id = match (order_id, cid.as_deref()) {
                    (Some(id), _) => id,
                    (None, Some(c)) => self
                        .desk
                        .iter()
                        .find(|o| o.seat == seat && o.cid == c)
                        .ok_or_else(|| anyhow!("seat {seat} has no open order {c:?}"))?
                        .order_id
                        .ok_or_else(|| anyhow!("order {c:?} has not reached the exchange yet"))?,
                    (None, None) => bail!("`cancel` needs `cid` or `order_id`"),
                };
                self.world
                    .inject(boundary, WorldAction::SeatCancel { seat, order_id: id })?;
                record.insert("order_ids".into(), json!([id]));
            }
            Injection::CancelAll { seat } => {
                need_seat(seat)?;
                let ids: Vec<i64> = self
                    .desk
                    .iter()
                    .filter(|o| o.seat == seat)
                    .filter_map(|o| o.order_id)
                    .collect();
                for &id in &ids {
                    self.world
                        .inject(boundary, WorldAction::SeatCancel { seat, order_id: id })?;
                }
                record.insert("order_ids".into(), json!(ids));
            }
            Injection::PerpShock => {
                bail!("perp_shock is not available yet: it needs a world rebuilt on the shocked tape (materialisation)")
            }
            Injection::LiquidityWithdrawal => {
                bail!("liquidity_withdrawal is not available yet: it needs the probes to freeze the market makers")
            }
        }
        record.insert("action".into(), action.clone());
        let record = Value::Object(record);
        self.actions.push(record.clone());
        Ok(record)
    }

    /// The book of the kernel at the current boundary (the end of quantum `next_q - 1`), every level, as
    /// the wire carries it: prices as offsets from `price_base`, quantities in lots, best level first.
    /// `{q, now_ns, bids: [[p, q], ...], asks: [[p, q], ...]}`, where `q` is the last quantum simulated
    /// (`-1` before the first). For the test routes of the server (`serve --debug-api`).
    ///
    /// # Errors
    /// Fails if a price does not fit the column of the feed.
    pub fn book_snapshot(&self) -> Result<Value> {
        let layout = self.framer.layout();
        let book = self.world.book();
        let rows = |levels: Vec<marketlab_core::types::BookLevel>| -> Result<Vec<Value>> {
            levels
                .iter()
                .map(|l| Ok(json!([layout.offset(l.price)?, l.quantity])))
                .collect()
        };
        Ok(json!({
            "q": self.next_q as i64 - 1,
            "now_ns": self.world.now(),
            "bids": rows(book.bid_levels())?,
            "asks": rows(book.ask_levels())?,
        }))
    }

    /// Fields of the `verify` event: the hashes at the horizon and, when the session is a reference run,
    /// whether they match it.
    ///
    /// # Errors
    /// Fails if the economic hash cannot be computed (no observer, which cannot happen here).
    pub fn verify_fields(&self) -> Result<Map<String, Value>> {
        let log_hash = self.world.log_hash();
        let econ_hash = self.world.economic_hash()?;
        let events = self.world.event_count();
        let mut m = Map::new();
        m.insert("log_hash".into(), Value::from(log_hash.clone()));
        m.insert("econ_hash".into(), Value::from(econ_hash.clone()));
        m.insert("events".into(), Value::from(events));
        m.insert("horizon_ns".into(), Value::from(self.desc.spec.duration_ns));
        m.insert("finished".into(), Value::from(self.world.finished()));
        match &self.desc.reference {
            Some(r) if self.actions.is_empty() && self.world.finished() => {
                let e = &r.expected;
                let ok = log_hash == e.log_hash && econ_hash == e.economic_hash && events == e.event_count;
                m.insert("reference".into(), Value::from(r.name.clone()));
                m.insert(
                    "expected".into(),
                    json!({"log_hash": e.log_hash, "econ_hash": e.economic_hash, "events": e.event_count}),
                );
                m.insert("match".into(), Value::from(ok));
            }
            // `reference` and `match` are left out when the session is no reference run
            _ => {}
        }
        Ok(m)
    }

    /// Applies the records of an action log whose boundary is the current one (`record --actions`).
    ///
    /// # Errors
    /// Fails if a record lies before the current boundary or its action is rejected.
    pub fn apply_due(&mut self, log: &mut std::collections::VecDeque<Value>) -> Result<()> {
        let now = self.world.now();
        while let Some(r) = log.front() {
            let b = r.get("boundary_ns").and_then(Value::as_i64).unwrap_or(0);
            if b > now {
                break;
            }
            ensure!(
                b == now,
                "action recorded at {b} ns, but the session is already at {now} ns"
            );
            let r = log.pop_front().expect("front exists");
            let action = r
                .get("action")
                .ok_or_else(|| anyhow!("action record without `action`"))?;
            self.inject(action)?;
        }
        Ok(())
    }
}

/// Fields of an `action` event (protocol §2.3): the action record as accepted (or `{action}` as
/// refused), whether it was accepted, why not, and the boundary quantum at which it was applied.
pub fn action_fields(record: Value, q: u64, refused: Option<&String>) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("action".into(), record);
    m.insert("ok".into(), Value::from(refused.is_none()));
    if let Some(r) = refused {
        m.insert("reason".into(), Value::from(r.clone()));
    }
    m.insert("q".into(), Value::from(q));
    m
}

/// Splits the frames of a stream into per-quantum records, so that two framings of the same quanta can
/// be compared. `perf` is left out (it depends on the wall clock).
pub fn per_quantum(frames: &[Frame], quantum_ns: i64) -> Result<Vec<Value>> {
    let mut out = Vec::new();
    for f in frames {
        let l1_bb = wire::col::<i32>(&f.l1.bb_i32)?;
        let l1_bq = wire::col::<f64>(&f.l1.bq_f64)?;
        let l1_ba = wire::col::<i32>(&f.l1.ba_i32)?;
        let l1_aq = wire::col::<f64>(&f.l1.aq_f64)?;
        ensure!(
            l1_bb.len() == f.n as usize,
            "frame {} has {} touch rows for {} quanta",
            f.q0,
            l1_bb.len(),
            f.n
        );
        let (bk, bs, bp, bq) = match &f.book {
            Some(b) => (
                wire::col::<u16>(&b.k_u16)?,
                wire::col::<i8>(&b.s_i8)?,
                wire::col::<i32>(&b.p_i32)?,
                wire::col::<f64>(&b.q_f64)?,
            ),
            None => Default::default(),
        };
        let trades: Vec<Value> = match &f.tr {
            Some(t) => {
                let ts = wire::col::<f64>(&t.ts_f64)?;
                let p = wire::col::<i32>(&t.p_i32)?;
                let q = wire::col::<f64>(&t.q_f64)?;
                let a = wire::col::<i8>(&t.a_i8)?;
                let tg = wire::col::<u8>(&t.tg_u8)?;
                let mg = wire::col::<u8>(&t.mg_u8)?;
                let pb = wire::col::<i32>(&t.pb_i32)?;
                let pa = wire::col::<i32>(&t.pa_i32)?;
                let fl = wire::col::<u8>(&t.fl_u8)?;
                (0..ts.len())
                    .map(|i| json!([ts[i], p[i], q[i], a[i], tg[i], mg[i], pb[i], pa[i], fl[i]]))
                    .collect()
            }
            None => Vec::new(),
        };
        let refs: Vec<Value> = match &f.refs {
            Some(r) => {
                let ts = wire::col::<f64>(&r.ts_f64)?;
                let p = wire::col::<i32>(&r.p_i32)?;
                let s = wire::col::<i8>(&r.s_i8)?;
                (0..ts.len()).map(|i| json!([ts[i], p[i], s[i]])).collect()
            }
            None => Vec::new(),
        };
        let (fk, fg, fkind, fc) = match &f.flow {
            Some(x) => (
                wire::col::<u16>(&x.k_u16)?,
                wire::col::<u8>(&x.g_u8)?,
                wire::col::<u8>(&x.kind_u8)?,
                wire::col::<u32>(&x.c_u32)?,
            ),
            None => Default::default(),
        };
        for k in 0..f.n as usize {
            let q = f.q0 + k as u64;
            let end = (q as i64 + 1) * quantum_ns;
            let start = q as i64 * quantum_ns;
            let in_q = |ts: f64| ts >= start as f64 && ts < end as f64;
            let levels: Vec<Value> = (0..bk.len())
                .filter(|&i| usize::from(bk[i]) == k)
                .map(|i| json!([bs[i], bp[i], bq[i]]))
                .collect();
            let flow: Vec<Value> = (0..fk.len())
                .filter(|&i| usize::from(fk[i]) == k)
                .map(|i| json!([fg[i], fkind[i], fc[i]]))
                .collect();
            let mut rec = json!({
                "q": q,
                "key": k == 0 && f.is_key(),
                "l1": [l1_bb[k], l1_bq[k], l1_ba[k], l1_aq[k]],
                "book": levels,
                "tr": trades.iter().filter(|t| in_q(t[0].as_f64().unwrap_or(-1.0))).cloned().collect::<Vec<_>>(),
                "ref": refs.iter().filter(|t| in_q(t[0].as_f64().unwrap_or(-1.0))).cloned().collect::<Vec<_>>(),
                "flow": flow,
            });
            if k + 1 == f.n as usize {
                if let Some(s) = &f.slow {
                    let mut s = s.clone();
                    s.perf = s.perf.map(|p| Perf {
                        speed: 0.0,
                        lag_ms: 0.0,
                        ..p
                    });
                    rec["slow"] = serde_json::to_value(&s)?;
                }
            }
            out.push(rec);
        }
    }
    Ok(out)
}

/// Maps group names to group ids for the tests.
pub fn group_ids(hello: &Value) -> HashMap<String, u8> {
    hello["session"]["feeds"][0]["groups"]
        .as_array()
        .map(|gs| {
            gs.iter()
                .filter_map(|g| Some((g["name"].as_str()?.to_string(), g["g"].as_u64()? as u8)))
                .collect()
        })
        .unwrap_or_default()
}
