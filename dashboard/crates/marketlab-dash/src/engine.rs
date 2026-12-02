//! The engine of a session: the world of feed `0` (A) and, with a counterfactual twin, the world of feed
//! `1` (B), each with the framer of its feed and the low-cadence sampler, advanced in step one quantum
//! per call. It knows nothing of wall-clock time: given the same description, the same actions at the
//! same boundaries and the same flush decisions, it produces the same frames byte for byte (the pacing
//! figures of the `perf` block are supplied from outside).
//!
//! Frames close by themselves at two points: before a key frame (one at `q = 0`, one every
//! [`EngineConfig::key_every_q`] quanta and one on request), and after the quantum that carries the slow
//! block (every [`EngineConfig::slow_every_q`] quanta and at the horizon). In between, the caller decides
//! when to [`Engine::flush`].
//!
//! **Action log.** Every accepted action is recorded with the boundary at which it was applied (protocol
//! §2.3). The log of A, with the description, reproduces A: [`Engine::replay`] rebuilds an engine from
//! them at any boundary. The perpetual shocks of the log are part of the tape the world is built with
//! (`marketlab_live::TapeTransform`), so a shock always comes with a new world; every other action is
//! applied again at its boundary through the same code that applied it live. The log of B is always a
//! prefix of the log of A ([`Twin::prefix`]): B is A without what was done to A after the fork.

use crate::framer::{Framer, Layout};
use crate::params::{self, ORDER_BASE, SHOCK_BP, SHOCK_DURATION_NS, WITHDRAWAL_DURATION_NS, WITHDRAWAL_FRACTION};
use crate::refusal::{code, Refused};
use crate::wire::{
    self, Acct, Frame, HashInfo, Lat, Own, Perf, SeatOpen, SeatReport, SeatSlow, Slow, LAT_TO_AGENT, LAT_TO_EXCHANGE,
};
use crate::{refuse, require};
use anyhow::{anyhow, bail, ensure, Context, Result};
use marketlab_core::types::{OrderStatus, Side, TimeInForce};
use marketlab_live::probe::HIST_BINS;
use marketlab_live::reference::Expected;
use marketlab_live::tap::TapBatch;
use marketlab_live::{
    BuildDeps, Model, PerpShock, ProbeMode, SeatOrder, SeatOrderKind, SeatSpec, TapMode, TapeTransform, Withdrawal,
    World, WorldAction, WorldSpec,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};

/// Version string sent in `hello`.
pub const SERVER: &str = concat!("marketlab-dash ", env!("CARGO_PKG_VERSION"));

/// Nanoseconds in a second.
pub const SECOND_NS: i64 = 1_000_000_000;

/// Slices in which a replayed world is advanced (its observer is drained after each).
const REPLAY_SLICE_NS: i64 = SECOND_NS;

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
    /// The world as it is built: seats, overrides and probes applied; the tape is the one of the action
    /// log (set by the engine).
    pub spec: WorldSpec,
    /// The preset at the seed and horizon of the session: no seats, no overrides, no probes.
    pub base: WorldSpec,
    /// The model of the world (the one `spec.model` names): its catalogue says which overrides patch the
    /// world, which kind each one has and where its validated domain ends.
    pub model: &'static dyn Model,
    /// The parameters that differ from the preset, by id (the seed excluded: it is `spec.seed`).
    pub overrides: BTreeMap<String, f64>,
    /// The value of every parameter in the preset (the seed of `base` included).
    pub defaults: BTreeMap<String, f64>,
    /// Whether every agent is wrapped in a probe (needed by `liquidity_withdrawal`).
    pub probes: bool,
    /// Leading part run at full speed and shown as warm-up.
    pub warmup_ns: i64,
    /// The reference run this specification is, if any (probes and pacing do not change the hashes).
    pub reference: Option<ReferenceMatch>,
    /// The reference run `base` is, if any.
    pub base_reference: Option<ReferenceMatch>,
}

impl SessionDesc {
    /// The description with other parameters, seed, number of seats or probes. `overrides` holds the
    /// checked values that differ from the preset ([`crate::params::check_overrides`]); a `seed` among
    /// them sets the seed.
    ///
    /// # Errors
    /// Fails if the latency of the desk is not positive.
    pub fn derive(&self, overrides: &BTreeMap<String, f64>, n_seats: usize, probes: bool) -> Result<SessionDesc> {
        let mut d = self.clone();
        let mut ov = overrides.clone();
        let seed = ov.remove("seed").map_or(self.base.seed, |s| s as u64);
        let mut spec = self.base.clone();
        spec.seed = seed;
        spec.overrides = marketlab_live::Overrides {
            values: params::world_patches(self.model, &ov),
        };
        let lat_ms = ov
            .get("desk.latency")
            .copied()
            .unwrap_or(params::SEAT_LATENCY_NS as f64 / 1e6);
        let lat_ns = (lat_ms * 1e6).round() as i64;
        ensure!(lat_ns > 0, "the latency of the desk must be positive");
        spec.seats = vec![SeatSpec::wide(lat_ns, lat_ns); n_seats];
        spec.probe = if probes { ProbeMode::On } else { ProbeMode::Off };
        spec.tape = TapeTransform::Identity;
        d.overrides = ov;
        d.probes = probes;
        d.spec = spec;
        d.refresh_reference();
        Ok(d)
    }

    /// The warnings of `hello.session.caveats` for this description and an action log (see
    /// [`Engine::caveats`]). The overrides are read with the catalogue of the model of the session.
    pub fn caveats(&self, actions: &[Value]) -> Vec<&'static str> {
        let mut c = Vec::new();
        if has_kind(actions, "perp_shock") {
            c.push("intensity_fixed");
        }
        if !params::outside(self.model, &self.defaults, &self.overrides).is_empty() {
            c.push("outside_domain");
        }
        if !params::world_patches(self.model, &self.overrides).is_empty()
            || has_kind(actions, "perp_shock")
            || has_kind(actions, "liquidity_withdrawal")
        {
            c.push("stress");
        }
        c
    }

    /// Sets [`SessionDesc::reference`]: the reference of `base` when the world is `base` (probes and tape
    /// aside; the action log is checked when the hashes are compared).
    pub fn refresh_reference(&mut self) {
        let mut s = self.spec.clone();
        s.probe = ProbeMode::Off;
        s.tape = TapeTransform::Identity;
        self.reference = if s == self.base {
            self.base_reference.clone()
        } else {
            None
        };
    }

    /// The seed of the world.
    pub fn seed(&self) -> u64 {
        self.spec.seed
    }

    /// Number of desk seats.
    pub fn n_seats(&self) -> usize {
        self.spec.seats.len()
    }

    /// The parameters as `hello.session.spec.overrides`.
    fn overrides_json(&self) -> Value {
        Value::Object(
            self.overrides
                .iter()
                .map(|(k, &v)| {
                    let whole = self
                        .model
                        .param(k)
                        .is_some_and(|d| d.kind == marketlab_live::params::Kind::Int);
                    let n = if whole && v.fract() == 0.0 {
                        Value::from(v as i64)
                    } else {
                        Value::from(v)
                    };
                    (k.clone(), n)
                })
                .collect(),
        )
    }

    /// `hello.session.spec` without the action log.
    pub fn spec_json(&self) -> Value {
        json!({
            "preset": self.preset,
            "model": self.spec.model,
            "window": self.window,
            "seed": self.spec.seed,
            "seats": self.spec.seats.iter().map(|s| json!({"inbound_ns": s.inbound_ns, "outbound_ns": s.outbound_ns}))
                .collect::<Vec<_>>(),
            "overrides": self.overrides_json(),
            "probes": self.probes,
        })
    }
}

/// Steps in which [`Engine::replay_observed`] advances a world when it reports progress: 10 s simulated.
pub const OBSERVED_STEP_NS: i64 = 10 * SECOND_NS;

/// What watches a replay ([`Engine::replay_observed`]): a callback for the share done and a flag that
/// cancels it. The default watches nothing.
#[derive(Default)]
pub struct Observe<'a> {
    /// Called with the share of the replay done, in [0, 1].
    pub progress: Option<&'a dyn Fn(f64)>,
    /// Raised to stop the replay (it then fails).
    pub cancel: Option<&'a AtomicBool>,
}

impl Observe<'_> {
    /// Replays `records` on `lane` up to `until_ns` (see [`Lane::replay_to`]), reporting `done + share ×` the
    /// part of the lane replayed. Returns how many records were applied.
    fn replay(&self, lane: &mut Lane, records: &[Value], until_ns: i64, done: f64, share: f64) -> Result<usize> {
        let mut next = 0;
        let Some(report) = self.progress else {
            lane.replay_to(records, &mut next, until_ns, self.cancel)?;
            return Ok(next);
        };
        let mut t = 0;
        loop {
            t = (t + OBSERVED_STEP_NS).min(until_ns);
            lane.replay_to(records, &mut next, t, self.cancel)?;
            report(done + share * if until_ns > 0 { t as f64 / until_ns as f64 } else { 1.0 });
            if t >= until_ns {
                return Ok(next);
            }
        }
    }
}

/// The counterfactual twin of a session: feed `1`, labelled B.
#[derive(Clone, Debug)]
pub struct Twin {
    /// Its description (that of A when it was forked, or of the world a `respec` replaced).
    pub desc: SessionDesc,
    /// Its action log is the first `prefix` records of the log of A.
    pub prefix: usize,
}

/// An action held for later (protocol §3, `at_ns`).
#[derive(Clone, Debug)]
pub struct Held {
    /// The instant it is held for: it is applied at the first boundary at or after it.
    pub at_ns: i64,
    /// The boundary at which it was accepted and held (`held_ns` of its record once applied).
    pub held_ns: i64,
    /// The action as sent.
    pub action: Value,
}

/// The hashes of one world at a boundary, to check that a rebuilt world is the one it replaces.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaneDigest {
    /// Boundary of the world.
    pub now_ns: i64,
    /// Digest of the market trajectory (trades and touch), which seats hosted last do not change.
    pub trajectory: [u8; 32],
    /// Event-log hash.
    pub log_hash: String,
    /// Events so far.
    pub events: u64,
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
        /// A limit order that must not take liquidity: refused (`would_cross`) if it crosses the touch at
        /// the boundary it is applied at, rejected by the exchange if it would when it arrives.
        post_only: bool,
    },
    Cancel {
        seat: usize,
        cid: Option<String>,
        order_id: Option<i64>,
    },
    CancelAll {
        seat: usize,
    },
    PerpShock {
        at_ns: Option<i64>,
        bp: f64,
        duration_ns: Option<i64>,
        ramp_ns: i64,
    },
    LiquidityWithdrawal {
        groups: Vec<String>,
        fraction: f64,
        duration_ns: i64,
    },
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

fn field_f64(a: &Value, key: &str) -> Result<Option<f64>> {
    match a.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_f64()
            .filter(|x| x.is_finite())
            .map(Some)
            .ok_or_else(|| anyhow!("`{key}` must be a number")),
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
    // the instrument the action acts on (protocol draft 7, §2.5): the book of the world, instrument 0, for an
    // order, a cancel and a withdrawal; the reference tape, instrument 1, whose prices a shock shifts. A world of
    // this server has those two and no other.
    if let Some(inst) = field_i64(a, "inst")? {
        if kind == "perp_shock" {
            if inst != i64::from(crate::instrument::REFERENCE) {
                bail!(
                    "`inst` {inst} is not what a perp_shock acts on: it shifts the reference tape, instrument {}",
                    crate::instrument::REFERENCE
                );
            }
        } else if inst != i64::from(crate::instrument::PRIMARY) {
            bail!(
                "`inst` {inst} is not an instrument a {kind} can act on: the world has one book, instrument {}",
                crate::instrument::PRIMARY
            );
        }
    }
    Ok(match kind {
        "large_order" => Injection::LargeOrder {
            seat: seat()?,
            side: parse_side(a)?,
            qty: field_i64(a, "qty")?.ok_or_else(|| anyhow!("`qty` (lots) is required"))?,
            limit_price: field_i64(a, "limit_price")?,
            post_only: match a.get("post_only") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => bail!("`post_only` must be true or false"),
            },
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
        "perp_shock" => Injection::PerpShock {
            at_ns: field_i64(a, "at_ns")?,
            bp: field_f64(a, "bp")?.ok_or_else(|| anyhow!("`bp` (basis points) is required"))?,
            duration_ns: field_i64(a, "duration_ns")?,
            ramp_ns: field_i64(a, "ramp_ns")?.unwrap_or(0),
        },
        "liquidity_withdrawal" => Injection::LiquidityWithdrawal {
            groups: match a.get("groups") {
                None | Some(Value::Null) => params::WITHDRAWAL_GROUPS.iter().map(|g| g.to_string()).collect(),
                Some(Value::Array(gs)) => gs
                    .iter()
                    .map(|g| {
                        g.as_str()
                            .map(str::to_string)
                            .ok_or_else(|| anyhow!("`groups` must be a list of group names"))
                    })
                    .collect::<Result<_>>()?,
                Some(_) => bail!("`groups` must be a list of group names"),
            },
            fraction: field_f64(a, "fraction")?.ok_or_else(|| anyhow!("`fraction` (0-1] is required"))?,
            duration_ns: field_i64(a, "duration_ns")?.ok_or_else(|| anyhow!("`duration_ns` is required"))?,
        },
        other => bail!("unknown action kind {other:?}"),
    })
}

/// Boundary of an action record.
fn record_boundary(r: &Value) -> Result<i64> {
    r.get("boundary_ns")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("action record without an integer `boundary_ns`"))
}

/// The shock of a `perp_shock` record.
fn record_shock(r: &Value) -> Result<Option<PerpShock>> {
    let Some(a) = r.get("action") else {
        bail!("action record without `action`")
    };
    if a.get("kind").and_then(Value::as_str) != Some("perp_shock") {
        return Ok(None);
    }
    let Injection::PerpShock {
        bp,
        duration_ns,
        ramp_ns,
        ..
    } = parse_injection(a)?
    else {
        unreachable!("the kind was checked")
    };
    let at_ns = r
        .get("at_ns")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("perp_shock record without `at_ns`"))?;
    Ok(Some(PerpShock {
        at_ns,
        bp,
        duration_ns,
        ramp_ns,
    }))
}

/// The tape of a world whose action log is `records`: the perpetual shocks of the log.
///
/// # Errors
/// Fails if a `perp_shock` record is malformed.
pub fn tape_of(records: &[Value]) -> Result<TapeTransform> {
    let mut shocks = Vec::new();
    for r in records {
        if let Some(s) = record_shock(r)? {
            shocks.push(s);
        }
    }
    Ok(TapeTransform::of_shocks(shocks))
}

/// Whether a log holds an action of `kind`.
fn has_kind(records: &[Value], kind: &str) -> bool {
    records.iter().any(|r| r["action"]["kind"].as_str() == Some(kind))
}

/// The world specification of a feed: its description with the tape of its action log.
///
/// # Errors
/// Fails if a `perp_shock` record is malformed.
pub fn lane_spec(desc: &SessionDesc, records: &[Value]) -> Result<WorldSpec> {
    let mut spec = desc.spec.clone();
    spec.tape = tape_of(records)?;
    Ok(spec)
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

/// One feed of a session: a world, the framer of its frames and what its slow blocks accumulate.
pub struct Lane {
    feed: u8,
    world: World,
    framer: Framer,
    layout: Layout,
    key_requested: bool,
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
}

impl Lane {
    /// Builds the world of `spec` at `t = 0` (with the full observer) as feed `feed`.
    ///
    /// # Errors
    /// Fails if the world cannot be built.
    pub fn build(spec: &WorldSpec, feed: u8, deps: &BuildDeps, cfg: &EngineConfig) -> Result<Lane> {
        let deps = BuildDeps {
            tap: TapMode::Full,
            log: deps.log,
            tape_cache: deps.tape_cache.clone(),
        };
        let world = World::build(spec, &deps)?;
        let layout = Layout::of(world.meta())?;
        let mut framer = Framer::new(layout.clone(), feed, world.book());
        framer.set_check_every_quantum(cfg.check_every_quantum);
        let n_total = world.meta().n_agents + layout.n_seats;
        let params = world.exchange().params().clone();
        let qupn = params.quote_units_per_notional as f64;
        let bupl = params.base_units_per_lot as f64;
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
        let mut lane = Lane {
            feed,
            framer,
            key_requested: false,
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
            layout,
            world,
        };
        lane.events_at_slow = lane.world.event_count();
        Ok(lane)
    }

    /// A copy of this feed at the current boundary as feed `feed`: the world forked, the desk and the
    /// accumulators copied, a framer of its own that starts with a key frame.
    ///
    /// # Errors
    /// Fails if the world cannot be forked.
    fn fork(&self, feed: u8, cfg: &EngineConfig) -> Result<Lane> {
        let world = self.world.fork()?;
        let mut framer = Framer::new(self.layout.clone(), feed, world.book());
        framer.set_check_every_quantum(cfg.check_every_quantum);
        Ok(Lane {
            feed,
            world,
            framer,
            layout: self.layout.clone(),
            key_requested: true,
            desk: self.desk.clone(),
            desk_seq: self.desk_seq,
            seat_reports: vec![Vec::new(); self.layout.n_seats],
            seat_start: self.seat_start.clone(),
            maker_notional: self.maker_notional.clone(),
            taker_notional: self.taker_notional.clone(),
            lat_prev: self.lat_prev.clone(),
            events_at_slow: self.events_at_slow,
            q_at_slow: self.q_at_slow,
            qupn: self.qupn,
            bupl: self.bupl,
            ticks_per_quote: self.ticks_per_quote,
            lots_per_base: self.lots_per_base,
        })
    }

    /// The world.
    pub fn world(&self) -> &World {
        &self.world
    }

    /// The feed id.
    pub fn feed(&self) -> u8 {
        self.feed
    }

    /// Current boundary.
    pub fn now_ns(&self) -> i64 {
        self.world.now()
    }

    /// The hashes at the current boundary.
    ///
    /// # Errors
    /// Fails if the world has no observer (cannot happen: lanes are built with one).
    pub fn digest(&self) -> Result<LaneDigest> {
        Ok(LaneDigest {
            now_ns: self.world.now(),
            trajectory: self.world.trajectory_digest()?,
            log_hash: self.world.log_hash(),
            events: self.world.event_count(),
        })
    }

    /// Advances the world to `t_ns` (cut to the horizon) in slices, folding what each slice delivered
    /// into the accumulators (trades, desk reports) and discarding the rest.
    fn advance_draining(&mut self, t_ns: i64, cancel: Option<&AtomicBool>) -> Result<()> {
        let t = t_ns.min(self.world.horizon());
        while self.world.now() < t {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                bail!("the rebuild was cancelled");
            }
            let to = self.world.now().saturating_add(REPLAY_SLICE_NS).min(t);
            self.world.step_until(to);
            let batch = self.world.drain();
            self.observe(&batch);
        }
        Ok(())
    }

    /// Replays the records of `records[*next..]` whose boundary is at or before `until_ns`, advancing the
    /// world to each boundary and then to `until_ns`. `next` is the index of the first record not yet
    /// applied, and moves on.
    ///
    /// # Errors
    /// Fails if a record lies before the boundary of the world, beyond the horizon, or is refused, or
    /// if `cancel` is raised.
    pub fn replay_to(
        &mut self,
        records: &[Value],
        next: &mut usize,
        until_ns: i64,
        cancel: Option<&AtomicBool>,
    ) -> Result<()> {
        let until = until_ns.min(self.world.horizon());
        while let Some(r) = records.get(*next) {
            let b = record_boundary(r)?;
            if b > until {
                break;
            }
            ensure!(
                b >= self.world.now(),
                "action {} recorded at {b} ns, but the world is already at {} ns",
                *next,
                self.world.now()
            );
            self.advance_draining(b, cancel)?;
            ensure!(
                self.world.now() == b,
                "action {} recorded at {b} ns, beyond the horizon {} ns",
                *next,
                self.world.horizon()
            );
            self.apply_record(r)
                .with_context(|| format!("action {} of the log", *next))?;
            *next += 1;
        }
        self.advance_draining(until, cancel)
    }

    /// Makes a replayed feed ready to publish from quantum `next_q` on: a fresh framer that starts with
    /// a key frame, and the slow-block counters starting now.
    pub fn go_live(&mut self, next_q: u64, cfg: &EngineConfig) {
        let mut framer = Framer::new(self.layout.clone(), self.feed, self.world.book());
        framer.set_check_every_quantum(cfg.check_every_quantum);
        self.framer = framer;
        self.key_requested = true;
        self.seat_reports = vec![Vec::new(); self.layout.n_seats];
        self.lat_prev = self.lat_counts();
        self.events_at_slow = self.world.event_count();
        self.q_at_slow = next_q;
    }

    fn need_seat(&self, seat: usize) -> Result<()> {
        let n = self.layout.n_seats;
        if n == 0 {
            refuse!(Refused::new(
                code::NEEDS_SEAT,
                "this session has no desk seat: create it with `seats` >= 1 to inject orders",
                None
            ));
        }
        require!(
            seat < n,
            Refused::new(
                code::UNKNOWN_SEAT,
                format!("seat {seat} does not exist (the session has {n})"),
                None
            )
        );
        Ok(())
    }

    fn place_order(
        &mut self,
        seat: usize,
        side: Side,
        qty: i64,
        limit_price: Option<i64>,
        post_only: bool,
    ) -> Result<String> {
        let boundary = self.world.now();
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
                    post_only,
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
        Ok(cid)
    }

    fn cancel_ids(&mut self, seat: usize, ids: &[i64]) -> Result<()> {
        let boundary = self.world.now();
        for &order_id in ids {
            self.world
                .inject(boundary, WorldAction::SeatCancel { seat, order_id })?;
        }
        Ok(())
    }

    /// `(order_id, cid)` of the open orders of a seat that reached the exchange.
    fn open_of(&self, seat: usize) -> Vec<(i64, String)> {
        self.desk
            .iter()
            .filter(|o| o.seat == seat)
            .filter_map(|o| Some((o.order_id?, o.cid.clone())))
            .collect()
    }

    fn withdraw(&mut self, at_ns: i64, groups: Vec<String>, fraction: f64, duration_ns: i64) -> Result<()> {
        self.need_probes()?;
        let w = Withdrawal {
            groups,
            fraction_ppm: (fraction.clamp(0.0, 1.0) * f64::from(marketlab_live::withdrawal::FULL_FRACTION_PPM)).round()
                as u32,
            duration_ns: Some(duration_ns),
            salt: 0,
        };
        self.world.inject(at_ns, WorldAction::Withdrawal(w))?;
        Ok(())
    }

    fn need_probes(&self) -> Result<()> {
        require!(
            self.world.meta().spec.probe == ProbeMode::On,
            Refused::new(
                code::NEEDS_PROBES,
                "liquidity_withdrawal needs a session with probes (`probes: true`)",
                None
            )
        );
        Ok(())
    }

    /// Refuses a `post_only` limit at `price` that would take liquidity from the book at this boundary:
    /// a buy at or above the best ask, a sell at or below the best bid.
    fn refuse_crossing(&self, side: Side, price: i64) -> Result<()> {
        let book = self.world.book();
        let touch = match side {
            Side::Buy => book.best_ask().filter(|&a| price >= a),
            Side::Sell => book.best_bid().filter(|&b| price <= b),
        };
        if let Some(t) = touch {
            let what = if side == Side::Buy { "best ask" } else { "best bid" };
            refuse!(Refused::new(
                code::WOULD_CROSS,
                format!("a post_only limit at {price} ticks would take liquidity: the {what} is at {t} ticks"),
                Some(json!({"field": "limit_price", "touch": t}))
            ));
        }
        Ok(())
    }

    /// Checks a live injection against the ranges of `limits.inject` and what the session has, without
    /// applying it (also for an action held for later).
    fn check_injection(&self, inj: &Injection) -> Result<()> {
        match inj {
            Injection::LargeOrder {
                seat,
                qty,
                limit_price,
                post_only,
                ..
            } => {
                self.need_seat(*seat)?;
                require!(
                    !*post_only || limit_price.is_some(),
                    Refused::new(
                        code::BAD_REQUEST,
                        "`post_only` needs a limit order (`limit_price`)",
                        Some(json!({"field": "post_only"}))
                    )
                );
                let (lo, hi) = ORDER_BASE;
                let (min, max) = ((lo * self.lots_per_base).round(), (hi * self.lots_per_base).round());
                let base = *qty as f64 / self.lots_per_base;
                require!(
                    *qty > 0 && base >= lo - 1e-12 && base <= hi + 1e-12,
                    Refused::out_of_range(
                        "qty",
                        json!(min as i64),
                        json!(max as i64),
                        format!("`qty` must be between {min} and {max} lots ({lo} to {hi} units of the base asset), got {qty}")
                    )
                );
                require!(
                    limit_price.is_none_or(|p| p > 0),
                    Refused::out_of_range(
                        "limit_price",
                        json!(1),
                        Value::Null,
                        "`limit_price` must be a positive price in ticks"
                    )
                );
            }
            Injection::Cancel { seat, .. } | Injection::CancelAll { seat } => self.need_seat(*seat)?,
            Injection::LiquidityWithdrawal {
                groups,
                fraction,
                duration_ns,
                ..
            } => {
                self.need_probes()?;
                let (flo, fhi) = WITHDRAWAL_FRACTION;
                require!(
                    (flo..=fhi).contains(fraction),
                    Refused::out_of_range(
                        "fraction",
                        json!(flo),
                        json!(fhi),
                        format!("`fraction` must be between {flo} and {fhi}, got {fraction}")
                    )
                );
                let (dlo, dhi) = WITHDRAWAL_DURATION_NS;
                require!(
                    (dlo..=dhi).contains(duration_ns),
                    Refused::out_of_range(
                        "duration_ns",
                        json!(dlo),
                        json!(dhi),
                        format!("`duration_ns` must be between {dlo} and {dhi} ns (1 to 300 s), got {duration_ns}")
                    )
                );
                require!(
                    !groups.is_empty(),
                    Refused::new(
                        code::BAD_REQUEST,
                        "`groups` must name at least one group",
                        Some(json!({"field": "groups"}))
                    )
                );
                let probe = Withdrawal {
                    groups: groups.clone(),
                    fraction_ppm: 0,
                    duration_ns: Some(*duration_ns),
                    salt: 0,
                };
                if let Err(e) = self.world.withdrawal_targets(&probe) {
                    refuse!(Refused::new(
                        code::BAD_REQUEST,
                        format!("{e:#}"),
                        Some(json!({"field": "groups"}))
                    ));
                }
            }
            Injection::PerpShock { .. } => {}
        }
        Ok(())
    }

    /// Applies a live injection (not a `perp_shock`) at the current boundary and returns its record. An
    /// `at_ns` at or before the boundary means now.
    fn inject_live(&mut self, inj: Injection, action: &Value) -> Result<Value> {
        self.check_injection(&inj)?;
        let boundary = self.world.now();
        let mut record = Map::new();
        record.insert("boundary_ns".into(), Value::from(boundary));
        record.insert("at_ns".into(), Value::from(boundary));
        match inj {
            Injection::LargeOrder {
                seat,
                side,
                qty,
                limit_price,
                post_only,
            } => {
                if let (true, Some(p)) = (post_only, limit_price) {
                    self.refuse_crossing(side, p)?;
                }
                let cid = self.place_order(seat, side, qty, limit_price, post_only)?;
                record.insert("cid".into(), Value::from(cid));
            }
            Injection::Cancel { seat, cid, order_id } => {
                let open = self.open_of(seat);
                let unknown = |what: String| Refused::new(code::UNKNOWN_ORDER, what, None);
                let (id, c) = match (order_id, cid.as_deref()) {
                    (Some(id), _) => match open.iter().find(|(o, _)| *o == id) {
                        Some(x) => x.clone(),
                        None => refuse!(unknown(format!("seat {seat} has no open order {id}"))),
                    },
                    (None, Some(c)) => {
                        let Some(o) = self.desk.iter().find(|o| o.seat == seat && o.cid == c) else {
                            refuse!(unknown(format!("seat {seat} has no open order {c:?}")))
                        };
                        let Some(id) = o.order_id else {
                            refuse!(unknown(format!("order {c:?} has not reached the exchange yet")))
                        };
                        (id, o.cid.clone())
                    }
                    (None, None) => bail!("`cancel` needs `cid` or `order_id`"),
                };
                self.cancel_ids(seat, &[id])?;
                record.insert("order_ids".into(), json!([id]));
                record.insert("cids".into(), json!([c]));
            }
            Injection::CancelAll { seat } => {
                let open = self.open_of(seat);
                let ids: Vec<i64> = open.iter().map(|(id, _)| *id).collect();
                self.cancel_ids(seat, &ids)?;
                record.insert("order_ids".into(), json!(ids));
                record.insert(
                    "cids".into(),
                    json!(open.iter().map(|(_, c)| c.clone()).collect::<Vec<_>>()),
                );
            }
            Injection::LiquidityWithdrawal {
                groups,
                fraction,
                duration_ns,
                ..
            } => {
                self.withdraw(boundary, groups, fraction, duration_ns)?;
            }
            Injection::PerpShock { .. } => bail!("perp_shock is not an injection of a running world"),
        }
        record.insert("action".into(), action.clone());
        Ok(Value::Object(record))
    }

    /// Applies a record of an action log at its boundary (the current one), as it was applied live.
    fn apply_record(&mut self, r: &Value) -> Result<()> {
        let action = r
            .get("action")
            .ok_or_else(|| anyhow!("action record without `action`"))?;
        match parse_injection(action)? {
            Injection::LargeOrder {
                seat,
                side,
                qty,
                limit_price,
                post_only,
            } => {
                self.need_seat(seat)?;
                let cid = self.place_order(seat, side, qty, limit_price, post_only)?;
                if let Some(logged) = r.get("cid").and_then(Value::as_str) {
                    ensure!(
                        logged == cid,
                        "the desk numbered the order {cid}, the log says {logged}"
                    );
                }
            }
            Injection::Cancel { seat, .. } | Injection::CancelAll { seat } => {
                self.need_seat(seat)?;
                let ids: Vec<i64> = match r.get("cids").and_then(Value::as_array) {
                    // by client id, in the world being replayed (whose exchange ids may differ)
                    Some(cids) => {
                        let open = self.open_of(seat);
                        cids.iter()
                            .filter_map(Value::as_str)
                            .filter_map(|c| open.iter().find(|(_, oc)| oc == c).map(|(id, _)| *id))
                            .collect()
                    }
                    // a log written before the client ids were recorded
                    None => r
                        .get("order_ids")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().filter_map(Value::as_i64).collect())
                        .unwrap_or_default(),
                };
                self.cancel_ids(seat, &ids)?;
            }
            Injection::PerpShock { .. } => {
                // part of the tape the world was built with
                let shock = record_shock(r)?.expect("a perp_shock record");
                ensure!(
                    self.world.meta().spec.tape.shocks().contains(&shock),
                    "the world was not built with the shock of this record"
                );
            }
            Injection::LiquidityWithdrawal {
                groups,
                fraction,
                duration_ns,
                ..
            } => {
                let at = r
                    .get("at_ns")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| anyhow!("liquidity_withdrawal record without `at_ns`"))?;
                self.withdraw(at, groups, fraction, duration_ns)?;
            }
        }
        Ok(())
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

    /// Cumulative latency samples by group and direction (protocol directions: 0 = what reaches the
    /// agent, 1 = what reaches the exchange).
    fn lat_counts(&self) -> Vec<[u64; HIST_BINS]> {
        let meta = self.world.meta();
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
        cur
    }

    fn slow_block(&mut self, cfg: &EngineConfig, next_q: u64, perf: &Perf) -> Result<Slow> {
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
        let cur = self.lat_counts();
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
            for level in levels.iter().take(cfg.own_levels) {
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
        let sim_s = (next_q - self.q_at_slow) as f64 * cfg.quantum_ns as f64 / SECOND_NS as f64;
        let events_per_s = if sim_s > 0.0 {
            (events - self.events_at_slow) as f64 / sim_s
        } else {
            0.0
        };
        self.events_at_slow = events;
        self.q_at_slow = next_q;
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
                speed: perf.speed,
                lag_ms: perf.lag_ms,
                events_per_s,
            }),
            seats,
        })
    }

    /// The `hello` feed of this lane.
    fn feed_json(&self, label: &str, desc: &SessionDesc) -> Value {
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
        let mut window = Map::new();
        window.insert("label".into(), Value::from(desc.window_label.clone()));
        if let Some(t0) = desc.t0_abs_ns {
            window.insert("t0_abs_ns".into(), Value::from(t0));
        }
        let symbol = &meta.symbol;
        let mut feed = json!({
            "feed": self.feed,
            "label": label,
            "source": "sim",
            "symbol": symbol.symbol,
            "base": symbol.base_asset,
            "quote": symbol.quote_asset,
            "tick_size": decimal_f64(&symbol.tick_size),
            "lot_size": decimal_f64(&symbol.step_size),
            "price_base": meta.start_price_ticks,
            "caps": {
                "interactive": self.feed == 0, "groups": true, "order_counts": true, "l3": false,
                "accounts": true, "reference": !meta.feed_symbols.is_empty(), "hashes": true,
            },
            "groups": groups,
            "window": window,
        });
        // the basis the model subtracts from the perpetual to obtain V, when the fundamental replays one
        if let marketlab_config::FundamentalConfig::Replay(r) = &meta.config.fundamental {
            if !meta.feed_symbols.is_empty() {
                feed["ref_base_ticks"] = Value::from(r.base_ticks);
            }
        }
        // the book of the world and the perpetual that drives it (protocol draft 7)
        feed["instruments"] = crate::instrument::declare(&feed, meta.feed_symbols.first().map(String::as_str));
        feed
    }
}

/// The engine of a session. See the module documentation.
pub struct Engine {
    cfg: EngineConfig,
    desc: SessionDesc,
    hello: Value,
    next_q: u64,
    n_quanta: u64,
    perf: Perf,
    actions: Vec<Value>,
    /// A, and B when there is a twin.
    lanes: Vec<Lane>,
    twin: Option<Twin>,
    /// Actions held for later, applied at the first boundary at or after their `at_ns`.
    scheduled: Vec<Held>,
    /// Per feed, the first quantum whose frames in the stream are of this world (`hello` `since_q`).
    since_q: [u64; 2],
    // tests
    retain_batch: bool,
    last_batch: Option<TapBatch>,
    fault_at_q: Option<u64>,
}

impl Engine {
    /// Builds the world of `desc` (with the full observer) and the framer of its feed.
    ///
    /// # Errors
    /// Fails if the world cannot be built.
    pub fn build(desc: &SessionDesc, deps: &BuildDeps, cfg: EngineConfig) -> Result<Engine> {
        Engine::replay(desc, Vec::new(), None, 0, deps, cfg)
    }

    /// Rebuilds a session from its description, its action log and its twin, at boundary `until_ns` (a
    /// multiple of the quantum, or the horizon): every world is built from `t = 0` and replayed, and the
    /// frames start at `until_ns` with a key frame.
    ///
    /// # Errors
    /// Fails if a world cannot be built, the boundary is not one of the grid, or a record is refused.
    pub fn replay(
        desc: &SessionDesc,
        records: Vec<Value>,
        twin: Option<Twin>,
        until_ns: i64,
        deps: &BuildDeps,
        cfg: EngineConfig,
    ) -> Result<Engine> {
        Engine::replay_observed(desc, records, twin, until_ns, deps, cfg, &Observe::default())
    }

    /// [`Engine::replay`] that reports its progress and can be cancelled ([`Observe`]). With a progress
    /// callback each world is advanced in steps of [`OBSERVED_STEP_NS`] (the same worlds: a replay may be cut
    /// anywhere), and the callback gets the share done, in [0, 1], after each.
    ///
    /// # Errors
    /// As [`Engine::replay`], and when `observe.cancel` is raised.
    pub fn replay_observed(
        desc: &SessionDesc,
        records: Vec<Value>,
        twin: Option<Twin>,
        until_ns: i64,
        deps: &BuildDeps,
        cfg: EngineConfig,
        observe: &Observe<'_>,
    ) -> Result<Engine> {
        check_cfg(&cfg)?;
        let horizon = desc.spec.duration_ns;
        ensure!(
            (0..=horizon).contains(&until_ns) && (until_ns % cfg.quantum_ns == 0 || until_ns == horizon),
            "cannot rebuild at {until_ns} ns: not a boundary of the quantum grid within the horizon"
        );
        let next_q = quantum_at(until_ns, cfg.quantum_ns);
        let mut lanes = Vec::new();
        let a_spec = lane_spec(desc, &records)?;
        let mut a = Lane::build(&a_spec, 0, deps, &cfg)
            .with_context(|| format!("building the world of session {}", desc.id))?;
        let share = 1.0 / (1.0 + f64::from(u8::from(twin.is_some())));
        let next = observe.replay(&mut a, &records, until_ns, 0.0, share)?;
        ensure!(
            next == records.len(),
            "{} action(s) of the log lie after {until_ns} ns",
            records.len() - next
        );
        if until_ns > 0 {
            a.go_live(next_q, &cfg);
        }
        lanes.push(a);
        if let Some(t) = &twin {
            ensure!(t.prefix <= records.len(), "the twin's log is longer than the session's");
            let prefix = &records[..t.prefix];
            let mut b = Lane::build(&lane_spec(&t.desc, prefix)?, 1, deps, &cfg).context("building the twin")?;
            observe.replay(&mut b, prefix, until_ns, share, share)?;
            b.go_live(next_q, &cfg);
            lanes.push(b);
        }
        Engine::assemble(desc.clone(), records, lanes, twin, next_q, cfg)
    }

    /// An engine at `t = 0` whose world has the tape of the whole action log `log`, which the caller then
    /// applies record by record with [`Engine::apply_due`] (`record --actions`).
    ///
    /// # Errors
    /// Fails if the world cannot be built or a `perp_shock` record is malformed.
    pub fn for_log(desc: &SessionDesc, log: &[Value], deps: &BuildDeps, cfg: EngineConfig) -> Result<Engine> {
        check_cfg(&cfg)?;
        let a = Lane::build(&lane_spec(desc, log)?, 0, deps, &cfg)
            .with_context(|| format!("building the world of session {}", desc.id))?;
        Engine::assemble(desc.clone(), Vec::new(), vec![a], None, 0, cfg)
    }

    /// An engine from lanes already at the boundary of quantum `next_q` (the rebuild of a live session).
    ///
    /// # Errors
    /// Fails if a lane is not at that boundary or the action log is malformed.
    pub fn assemble(
        mut desc: SessionDesc,
        actions: Vec<Value>,
        lanes: Vec<Lane>,
        twin: Option<Twin>,
        next_q: u64,
        cfg: EngineConfig,
    ) -> Result<Engine> {
        check_cfg(&cfg)?;
        ensure!(
            !lanes.is_empty() && lanes.len() == 1 + usize::from(twin.is_some()),
            "a session has one lane per feed"
        );
        let at = (next_q as i64 * cfg.quantum_ns).min(desc.spec.duration_ns);
        for l in &lanes {
            ensure!(
                l.now_ns() == at,
                "feed {} is at {} ns, not at {at} ns",
                l.feed,
                l.now_ns()
            );
        }
        desc.spec.tape = tape_of(&actions)?;
        let n_quanta = ((desc.spec.duration_ns + cfg.quantum_ns - 1) / cfg.quantum_ns) as u64;
        let mut engine = Engine {
            cfg,
            desc,
            hello: Value::Null,
            next_q,
            n_quanta,
            perf: Perf::default(),
            actions,
            lanes,
            twin,
            scheduled: Vec::new(),
            since_q: [0; 2],
            retain_batch: false,
            last_batch: None,
            fault_at_q: None,
        };
        engine.hello = engine.make_hello();
        Ok(engine)
    }

    fn make_hello(&self) -> Value {
        let mut spec = self.desc.spec_json();
        spec["actions"] = json!([]);
        let mut feeds = vec![self.lanes[0].feed_json("A", &self.desc)];
        feeds[0]["since_q"] = Value::from(self.since_q[0]);
        if let (Some(b), Some(t)) = (self.lanes.get(1), &self.twin) {
            let mut f = b.feed_json("B", &t.desc);
            let mut ts = t.desc.spec_json();
            ts["actions_prefix"] = Value::from(t.prefix);
            f["spec"] = ts;
            f["since_q"] = Value::from(self.since_q[1]);
            feeds.push(f);
        }
        if self.twin.is_none() {
            // a session without twin keeps the label of version 1
            feeds[0]["label"] = Value::from("sim");
        }
        let mut session = json!({
            "id": self.desc.id,
            "name": self.desc.name,
            "kind": "live",
            "quantum_ns": self.cfg.quantum_ns,
            "horizon_ns": self.desc.spec.duration_ns,
            "warmup_ns": self.desc.warmup_ns,
            "spec": spec,
            "feeds": feeds,
        });
        let caveats = self.caveats();
        if !caveats.is_empty() {
            session["caveats"] = json!(caveats);
        }
        // an experimental model (not validated against the real market) says so in the session itself, so that
        // a recording played without the server can mark it (absent = false)
        if self.desc.model.experimental() {
            session["experimental"] = Value::Bool(true);
        }
        json!({"t": "hello", "proto": wire::PROTO, "server": SERVER, "session": session})
    }

    /// The warnings of `hello.session.caveats`: `intensity_fixed` once the perpetual was shocked (the
    /// intensity of the agents is an input computed in advance), `outside_domain` when a parameter lies
    /// outside the validated domain, `stress` when the world is a manual scenario (parameters changed, a
    /// shock or a withdrawal).
    pub fn caveats(&self) -> Vec<&'static str> {
        self.desc.caveats(&self.actions)
    }

    /// Rebuilds the `hello` (the description changed); returns whether it differs from the last one.
    pub fn refresh_hello(&mut self) -> bool {
        let h = self.make_hello();
        let changed = h != self.hello;
        self.hello = h;
        changed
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

    /// The twin, if any.
    pub fn twin(&self) -> Option<&Twin> {
        self.twin.as_ref()
    }

    /// The configuration of the engine.
    pub fn config(&self) -> &EngineConfig {
        &self.cfg
    }

    /// The world of feed 0, read-only.
    pub fn world(&self) -> &World {
        &self.lanes[0].world
    }

    /// The world of the twin, read-only.
    pub fn twin_world(&self) -> Option<&World> {
        self.lanes.get(1).map(|l| &l.world)
    }

    /// The framer of feed 0, read-only.
    pub fn framer(&self) -> &Framer {
        &self.lanes[0].framer
    }

    /// The hashes of every feed at the current boundary (A first).
    ///
    /// # Errors
    /// See [`Lane::digest`].
    pub fn digests(&self) -> Result<Vec<LaneDigest>> {
        self.lanes.iter().map(Lane::digest).collect()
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
        self.lanes[0].world.now()
    }

    /// End of the next quantum, in ns (cut to the horizon).
    pub fn next_end_ns(&self) -> i64 {
        ((self.next_q as i64 + 1) * self.cfg.quantum_ns).min(self.desc.spec.duration_ns)
    }

    /// Whether the world reached its horizon.
    pub fn finished(&self) -> bool {
        self.next_q >= self.n_quanta
    }

    /// The next quantum starts a key frame on every feed.
    pub fn request_key(&mut self) {
        for l in &mut self.lanes {
            l.key_requested = true;
        }
    }

    /// The pacing figures of the next slow blocks.
    pub fn set_perf(&mut self, speed: f64, lag_ms: f64) {
        self.perf.speed = speed;
        self.perf.lag_ms = lag_ms;
    }

    /// Keeps the observer batch of the last quantum of feed 0 for [`Engine::last_batch`] (tests).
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

    /// Simulates the next quantum on every feed. Returns the frames that closed (A's before B's).
    ///
    /// # Errors
    /// Fails if the session is finished or a framer fails (book self-check).
    pub fn step(&mut self) -> Result<Vec<Frame>> {
        ensure!(!self.finished(), "the session reached its horizon");
        let q = self.next_q;
        if self.fault_at_q == Some(q) {
            panic!("fault injected at quantum {q}");
        }
        let mut out = Vec::new();
        let due_key = q.is_multiple_of(self.cfg.key_every_q);
        let end = self.next_end_ns();
        let mut first_batch = None;
        for lane in &mut self.lanes {
            let key = due_key || std::mem::take(&mut lane.key_requested);
            if key {
                out.extend(lane.framer.flush());
            }
            lane.world.step_until(end);
            let batch = lane.world.drain();
            lane.framer.add_quantum(q, &batch, lane.world.book(), key)?;
            lane.observe(&batch);
            if first_batch.is_none() {
                first_batch = Some(batch);
            }
        }
        self.next_q += 1;
        if self.next_q.is_multiple_of(self.cfg.slow_every_q) || self.finished() {
            for lane in &mut self.lanes {
                let slow = lane.slow_block(&self.cfg, self.next_q, &self.perf)?;
                lane.framer.attach_slow(slow)?;
                out.extend(lane.framer.flush());
            }
        }
        if self.retain_batch {
            self.last_batch = first_batch;
        }
        Ok(out)
    }

    /// Closes the frames being filled, if any (A's before B's).
    pub fn flush(&mut self) -> Vec<Frame> {
        self.lanes.iter_mut().filter_map(|l| l.framer.flush()).collect()
    }

    /// Applies an injection (protocol §3) to feed 0 at the current boundary and returns its record for
    /// the action log. The record says at which boundary it was applied, so the pair (description, action
    /// log) reproduces the session. A `perp_shock` needs a world rebuilt on another tape and a
    /// `large_order` in a session without seats a world rebuilt with one: the live session does both
    /// ([`crate::session`]); here they are refused.
    ///
    /// # Errors
    /// Fails, with a message for the client, if the action is malformed, out of range, or needs what the
    /// session does not have.
    ///
    /// A `large_order` or `liquidity_withdrawal` whose `at_ns` lies after the boundary is checked and held:
    /// the answer is `{scheduled: true, at_ns, action}`, and [`Engine::apply_scheduled`] applies it at the
    /// first boundary at or after `at_ns`.
    pub fn inject(&mut self, action: &Value) -> Result<Value> {
        self.inject_since(action, None)
    }

    /// [`Engine::inject`] for an action accepted at an earlier boundary `held_ns` (the first order of a
    /// session without seats, held through the rebuild that gives it one): held, it keeps that boundary as
    /// its `held_ns`; applied now, its record carries it.
    ///
    /// # Errors
    /// See [`Engine::inject`].
    pub fn inject_since(&mut self, action: &Value, held_ns: Option<i64>) -> Result<Value> {
        require!(!self.finished(), Refused::bad("the session reached its horizon"));
        let inj = parse_injection(action)?;
        if matches!(inj, Injection::PerpShock { .. }) {
            bail!("perp_shock needs a world rebuilt on the shocked tape (a live session rebuilds it)");
        }
        let held = matches!(
            inj,
            Injection::LargeOrder { .. } | Injection::LiquidityWithdrawal { .. }
        );
        if let Some(t) = field_i64(action, "at_ns")?.filter(|&t| held && t > self.now_ns()) {
            let horizon = self.desc.spec.duration_ns;
            require!(
                t < horizon,
                Refused::out_of_range(
                    "at_ns",
                    json!(self.now_ns()),
                    json!(horizon - 1),
                    format!("`at_ns` must be before the horizon {horizon} ns, got {t}")
                )
            );
            self.lanes[0].check_injection(&inj)?;
            self.check_overlap(&inj, t)?;
            self.scheduled.push(Held {
                at_ns: t,
                held_ns: held_ns.unwrap_or(self.now_ns()),
                action: action.clone(),
            });
            return Ok(json!({"scheduled": true, "at_ns": t, "action": action}));
        }
        self.lanes[0].check_injection(&inj)?;
        self.check_overlap(&inj, self.now_ns())?;
        let mut record = self.lanes[0].inject_live(inj, action)?;
        if let Some(h) = held_ns {
            record["held_ns"] = Value::from(h);
        }
        self.actions.push(record.clone());
        Ok(record)
    }

    /// Applies the held actions that are due (`at_ns` at or before the current boundary), in the order
    /// of their instants; returns, for each, its record (with `held_ns`) or the action and why it was
    /// refused.
    pub fn apply_scheduled(&mut self) -> Vec<std::result::Result<Value, (Value, anyhow::Error)>> {
        if self.finished() || !self.has_due() {
            return Vec::new();
        }
        let now = self.now_ns();
        let (mut due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut self.scheduled)
            .into_iter()
            .partition(|h| h.at_ns <= now);
        self.scheduled = keep;
        due.sort_by_key(|h| h.at_ns);
        due.into_iter()
            .map(|h| {
                let out = parse_injection(&h.action).and_then(|inj| self.lanes[0].inject_live(inj, &h.action));
                match out {
                    Ok(mut record) => {
                        record["held_ns"] = Value::from(h.held_ns);
                        self.actions.push(record.clone());
                        Ok(record)
                    }
                    Err(e) => Err((h.action, e)),
                }
            })
            .collect()
    }

    /// Whether a held action is due at the current boundary (the next step applies it first).
    pub fn has_due(&self) -> bool {
        let now = self.now_ns();
        self.scheduled.iter().any(|h| h.at_ns <= now)
    }

    /// The boundary at which an action held for `t_ns` is applied: the first one at or after it.
    fn boundary_of(&self, t_ns: i64) -> i64 {
        let q = self.cfg.quantum_ns;
        (quantum_at(t_ns, q) as i64 * q).min(self.desc.spec.duration_ns)
    }

    /// Refuses a `liquidity_withdrawal` applied at the boundary of `at_ns` whose span `[start, start +
    /// duration]` meets that of another withdrawal of the session, applied or held, on a group they share:
    /// the agents taken would be frozen twice, and the first resume would end both (protocol §3).
    fn check_overlap(&self, inj: &Injection, at_ns: i64) -> Result<()> {
        let Injection::LiquidityWithdrawal {
            groups, duration_ns, ..
        } = inj
        else {
            return Ok(());
        };
        let start = self.boundary_of(at_ns);
        let end = start.saturating_add(*duration_ns);
        let applied = self
            .actions
            .iter()
            .filter_map(|r| Some((r.get("at_ns")?.as_i64()?, r.get("action")?)));
        let held = self.scheduled.iter().map(|h| (self.boundary_of(h.at_ns), &h.action));
        for (s, a) in applied.chain(held) {
            let Ok(Injection::LiquidityWithdrawal {
                groups: g,
                duration_ns: d,
                ..
            }) = parse_injection(a)
            else {
                continue;
            };
            let e = s.saturating_add(d);
            let shared: Vec<&String> = g.iter().filter(|x| groups.contains(x)).collect();
            if s <= end && start <= e && !shared.is_empty() {
                refuse!(Refused::new(
                    code::OVERLAP,
                    format!(
                        "this withdrawal ({start} to {end} ns) meets another one ({s} to {e} ns) on the group(s) \
                         {shared:?}: withdrawals of the same group must not overlap"
                    ),
                    Some(json!({"field": "at_ns", "other": {"at_ns": s, "until_ns": e, "groups": g}}))
                ));
            }
        }
        Ok(())
    }

    /// Withdraws the actions of `kind` held for `at_ns`; returns how many. A `perp_shock` is part of the
    /// world once accepted and cannot be withdrawn.
    ///
    /// # Errors
    /// Fails with `not_scheduled` if nothing of that kind is held for that instant.
    pub fn unschedule(&mut self, at_ns: i64, kind: &str) -> Result<usize> {
        if kind == "perp_shock" {
            refuse!(Refused::new(
                code::NOT_SCHEDULED,
                "a perp_shock is built into the world once accepted and cannot be withdrawn",
                Some(serde_json::json!({"built": true}))
            ));
        }
        let before = self.scheduled.len();
        self.scheduled
            .retain(|h| !(h.at_ns == at_ns && h.action["kind"].as_str() == Some(kind)));
        let n = before - self.scheduled.len();
        require!(
            n > 0,
            Refused::new(code::NOT_SCHEDULED, format!("no {kind} is held for {at_ns} ns"), None)
        );
        Ok(n)
    }

    /// The actions held for later.
    pub fn scheduled(&self) -> &[Held] {
        &self.scheduled
    }

    /// Replaces the actions held for later (a rebuilt engine takes those of the one it replaces).
    pub fn set_scheduled(&mut self, held: Vec<Held>) {
        self.scheduled = held;
    }

    /// Refuses, before anything is rebuilt for it, a `post_only` limit applied now that would take
    /// liquidity (`would_cross`); a held one is checked when it falls due.
    ///
    /// # Errors
    /// The refusal, or why the action is malformed.
    pub fn check_crossing(&self, action: &Value) -> Result<()> {
        if let Injection::LargeOrder {
            side,
            limit_price: Some(p),
            post_only: true,
            ..
        } = parse_injection(action)?
        {
            if field_i64(action, "at_ns")?.is_none_or(|t| t <= self.now_ns()) {
                self.lanes[0].refuse_crossing(side, p)?;
            }
        }
        Ok(())
    }

    /// Whether `action` is a `large_order` and the session has no seat.
    pub fn needs_seat(&self, action: &Value) -> bool {
        action.get("kind").and_then(Value::as_str) == Some("large_order") && self.lanes[0].layout.n_seats == 0
    }

    /// Checks a `perp_shock` against the ranges of `limits.inject` and returns its record, with the
    /// instant it takes effect: `at_ns` as sent, which must not be earlier than `earliest_ns`, or
    /// `earliest_ns` when absent.
    ///
    /// # Errors
    /// Fails, naming the field, if the shock is malformed, out of range, or cannot be reached in time.
    pub fn shock_record(&self, action: &Value, earliest_ns: i64) -> Result<Value> {
        ensure!(!self.finished(), "the session reached its horizon");
        let Injection::PerpShock {
            at_ns,
            bp,
            duration_ns,
            ramp_ns,
        } = parse_injection(action)?
        else {
            bail!("not a perp_shock");
        };
        require!(
            matches!(
                self.world().meta().config.fundamental,
                marketlab_config::FundamentalConfig::Replay(_)
            ),
            Refused::bad("perp_shock needs a world whose fundamental replays the perpetual")
        );
        let (lo, hi) = SHOCK_BP;
        require!(
            (lo..=hi).contains(&bp.abs()),
            Refused::out_of_range(
                "bp",
                json!(lo),
                json!(hi),
                format!("`bp` must be between {lo} and {hi} basis points in absolute value, got {bp}")
            )
        );
        let (dlo, dhi) = SHOCK_DURATION_NS;
        if let Some(d) = duration_ns {
            require!(
                (dlo..=dhi).contains(&d),
                Refused::out_of_range(
                    "duration_ns",
                    json!(dlo),
                    json!(dhi),
                    format!(
                        "`duration_ns` must be between {dlo} and {dhi} ns (1 s to 30 min), or absent for a shock to the \
                         end, got {d}"
                    )
                )
            );
        }
        let max_ramp = duration_ns.unwrap_or(dhi).min(dhi);
        require!(
            (0..=max_ramp).contains(&ramp_ns),
            Refused::out_of_range(
                "ramp_ns",
                json!(0),
                json!(max_ramp),
                format!("`ramp_ns` must be between 0 and {max_ramp} ns (at most the duration), got {ramp_ns}")
            )
        );
        let horizon = self.desc.spec.duration_ns;
        let too_late = |what: String| Refused::new(code::TOO_LATE, what, Some(json!({"earliest_ns": earliest_ns})));
        let at = match at_ns {
            Some(t) => {
                require!(
                    t >= earliest_ns,
                    too_late(format!(
                        "`at_ns` {t} cannot be reached in time: the world must be rebuilt first, and the earliest \
                         instant it can take is {earliest_ns} ns"
                    ))
                );
                t
            }
            None => earliest_ns,
        };
        require!(
            at < horizon,
            too_late(format!(
                "`at_ns` must be before the horizon {horizon} ns (the earliest instant now is {earliest_ns} ns)"
            ))
        );
        Ok(json!({"boundary_ns": self.now_ns(), "at_ns": at, "action": action}))
    }

    /// Adds the twin: feed 1, a fork of feed 0 at the current boundary.
    ///
    /// # Errors
    /// Fails if there is a twin already or the world cannot be forked.
    pub fn fork_twin(&mut self) -> Result<()> {
        ensure!(self.twin.is_none(), "the session has a twin already");
        let b = self.lanes[0].fork(1, &self.cfg)?;
        self.lanes.push(b);
        self.twin = Some(Twin {
            desc: self.desc.clone(),
            prefix: self.actions.len(),
        });
        self.since_q[1] = self.next_q;
        self.refresh_hello();
        Ok(())
    }

    /// Per feed, the first quantum whose frames in the stream are of the world of that feed: before it,
    /// the frames of feed 0 are of the world a `respec` replaced, and B was feed 0 (protocol §3.2).
    pub fn since_q(&self) -> [u64; 2] {
        self.since_q
    }

    /// Sets [`Engine::since_q`] (after a rebuild) and the `hello`.
    pub fn set_since_q(&mut self, since: [u64; 2]) {
        self.since_q = since;
        self.refresh_hello();
    }

    /// Drops the twin; returns whether there was one.
    pub fn drop_twin(&mut self) -> bool {
        if self.twin.take().is_none() {
            return false;
        }
        self.lanes.truncate(1);
        self.refresh_hello();
        true
    }

    /// The book of the kernel at the current boundary (the end of quantum `next_q - 1`), every level, as
    /// the wire carries it: prices as offsets from `price_base`, quantities in lots, best level first.
    /// `{q, now_ns, bids: [[p, q], ...], asks: [[p, q], ...]}`, where `q` is the last quantum simulated
    /// (`-1` before the first). For the test routes of the server (`serve --debug-api`).
    ///
    /// # Errors
    /// Fails if a price does not fit the column of the feed.
    pub fn book_snapshot(&self) -> Result<Value> {
        let layout = self.lanes[0].framer.layout();
        let book = self.world().book();
        let rows = |levels: Vec<marketlab_core::types::BookLevel>| -> Result<Vec<Value>> {
            levels
                .iter()
                .map(|l| Ok(json!([layout.offset(l.price)?, l.quantity])))
                .collect()
        };
        Ok(json!({
            "q": self.next_q as i64 - 1,
            "now_ns": self.world().now(),
            "bids": rows(book.bid_levels())?,
            "asks": rows(book.ask_levels())?,
        }))
    }

    /// Fields of the `verify` event: the hashes at the horizon and, when the session is a reference run,
    /// whether they match it; with a twin, its hashes as `twin`. A session of another model than the
    /// reference one names it (`model`), and an experimental model says so (`experimental: true`).
    ///
    /// # Errors
    /// Fails if the economic hash cannot be computed (no observer, which cannot happen here).
    pub fn verify_fields(&self) -> Result<Map<String, Value>> {
        let world = self.world();
        let log_hash = world.log_hash();
        let econ_hash = world.economic_hash()?;
        let events = world.event_count();
        let mut m = Map::new();
        m.insert("log_hash".into(), Value::from(log_hash.clone()));
        m.insert("econ_hash".into(), Value::from(econ_hash.clone()));
        m.insert("events".into(), Value::from(events));
        m.insert("horizon_ns".into(), Value::from(self.desc.spec.duration_ns));
        m.insert("finished".into(), Value::from(world.finished()));
        // the model whose reference run `reference` is (always the model of the session), written only when it
        // is not the reference model; `experimental` only when it is not validated
        if self.desc.model.id() != marketlab_live::DEFAULT_MODEL {
            m.insert("model".into(), Value::from(self.desc.model.id()));
        }
        if self.desc.model.experimental() {
            m.insert("experimental".into(), Value::Bool(true));
        }
        match &self.desc.reference {
            Some(r) if self.actions.is_empty() && world.finished() => {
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
        if let Some(b) = self.twin_world() {
            m.insert(
                "twin".into(),
                json!({"log_hash": b.log_hash(), "econ_hash": b.economic_hash()?, "events": b.event_count()}),
            );
        }
        Ok(m)
    }

    /// Applies the records of an action log whose boundary is the current one (`record --actions`), as
    /// they were applied when the log was written. The engine must have been built with the tape of the
    /// whole log ([`lane_spec`]) when the log holds shocks.
    ///
    /// # Errors
    /// Fails if a record lies before the current boundary or its action is rejected.
    pub fn apply_due(&mut self, log: &mut std::collections::VecDeque<Value>) -> Result<()> {
        let now = self.now_ns();
        while let Some(r) = log.front() {
            let b = record_boundary(r)?;
            if b > now {
                break;
            }
            ensure!(
                b == now,
                "action recorded at {b} ns, but the session is already at {now} ns"
            );
            let r = log.pop_front().expect("front exists");
            self.lanes[0].apply_record(&r)?;
            self.actions.push(r);
        }
        Ok(())
    }
}

fn check_cfg(cfg: &EngineConfig) -> Result<()> {
    ensure!(cfg.quantum_ns > 0, "the quantum must be positive");
    ensure!(
        cfg.key_every_q > 0 && cfg.slow_every_q > 0,
        "the cadences must be positive"
    );
    Ok(())
}

/// Index of the quantum that starts at boundary `t_ns` (the number of quanta before it, the last one cut
/// to the horizon).
pub fn quantum_at(t_ns: i64, quantum_ns: i64) -> u64 {
    ((t_ns + quantum_ns - 1) / quantum_ns).max(0) as u64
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
