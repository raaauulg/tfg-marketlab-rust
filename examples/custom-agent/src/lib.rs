//! # Tutorial: adding your own agent type
//!
//! This crate adds a new agent type, `BackgroundQuoter`, to MarketLab **without touching the core,
//! the configuration reader or the host**. Everything lives here and is plugged in with a single
//! [`AgentRegistry::register`] call. Read the file top to bottom; it follows the five steps every
//! custom agent needs.
//!
//! `BackgroundQuoter` is a background liquidity provider. On each wake-up (a Poisson process with rate
//! `wakeup_rate_per_s`) it rests a GTC limit order `offset_bps` away from the mid, on a random side,
//! for `size_notional` USDT. It follows the L1 quotes (with its own per-subscription conflation,
//! `l1_min_interval_ms`, price changes only) and cancels every resting order whose anchor mid (the mid
//! when it was placed) is more than `stale_bps` away from the current mid.
//!
//! ## Step 1: the parameters ([`BackgroundQuoterParams`])
//!
//! A population group of the new type is written in the simulation YAML with a free-form `params`
//! mapping, which the host hands to your code untouched. Parse it strictly: unknown keys, missing keys
//! and out-of-range values should be errors that name the key.
//!
//! ```yaml
//! - name: bg-quoter
//!   type: BackgroundQuoter       # the name registered in step 5
//!   count: 5
//!   latency: default
//!   initial_balance: {quote: 60000, base_notional: 60000}
//!   params:
//!     wakeup_rate_per_s: 0.5     # > 0
//!     offset_bps: 4.0            # >= 0, distance from the mid at placement
//!     stale_bps: 3.0             # > 0, cancel when the mid moved more than this from the anchor
//!     size_notional: 300         # > 0, USDT per order
//!     max_open_orders: 4         # >= 1
//!     l1_min_interval_ms: 50     # optional, >= 0 (0 = no extra conflation)
//! ```
//!
//! ## Step 2: the agent ([`BackgroundQuoter`])
//!
//! An agent implements `marketlab_core::kernel::AgentLogic`: the kernel calls `on_start`, `on_timer`,
//! `on_l1` (and the other market-data callbacks) and `on_execution_report`, and the agent answers by
//! pushing actions through the [`Ctx`] (`subscribe`, `set_timer`, `submit`, `cancel`). Prices are
//! integer ticks and quantities integer lots; the only floats are transient ones quantised in the
//! same expression (see `next_delay_ns` below and `Units::bps_to_ticks_at`).
//!
//! All randomness comes from the entity stream the host derives from the seed, group name and
//! replica (`BuildContext::strategy_rng`), so a run is reproducible and adding agents elsewhere does
//! not change this agent's draws.
//!
//! ## Step 3: the builder ([`BackgroundQuoterBuilder`])
//!
//! An [`AgentBuilder`] connects the type name to the agent. `validate_params` runs when the
//! configuration is loaded (bad parameters fail before anything is built), `build` is called once per
//! replica in agent-id order with a [`BuildContext`] (symbol, unit conversions, RNG stream, latency),
//! and the optional `manifest_extra` / `write_extra_outputs` hooks add keys to `manifest.json` and
//! files to the run directory. This builder keeps the diagnostics of every agent and writes them to
//! `background_quoter.json`.
//!
//! ## Step 4: the binary (`src/bin/marketlab-custom-agent.rs`)
//!
//! The binary is the stock `marketlab` command line with one extra registration. Without it the
//! type is unknown and the configuration is rejected.
//!
//! ## Step 5: register, configure, run
//!
//! [`register`] adds the builder to a registry:
//!
//! ```
//! let mut registry = marketlab_host::AgentRegistry::new();
//! marketlab_example_custom_agent::register(&mut registry).unwrap();
//! assert!(registry.is_registered("BackgroundQuoter"));
//! ```
//!
//! then run the example configuration (the default population plus one `BackgroundQuoter` group):
//!
//! ```text
//! cargo run --release -p marketlab-example-custom-agent -- \
//!     sim run --config configs/examples/custom-agent.yaml --duration 20s --seed 1 --out runs
//! ```
//!
//! The run directory gets a `background_quoter.json` with the counters of the five agents, and the
//! manifest a `background_quoter` entry. `tests/background_quoter.rs` runs the same configuration in
//! process, checks that the agents act, that bad parameters fail at load, and pins the hashes of a
//! 5 s run: any change in the agent's logic that alters its behaviour changes those hashes, which is
//! how you notice. The pinned values were produced by an independently validated build of the
//! simulator with this agent logic.
//!
//! Client order ids are of the form `scb-<agent id>-<n>`; the prefix is part of the event log and
//! therefore of the pinned hashes.

#![warn(missing_docs)]

use anyhow::{anyhow, bail, Result};
use marketlab_core::kernel::{Ctx, DynAgent, Kernel, MarketDataKind, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use marketlab_host::{AgentBuilder, AgentRegistry, BuildContext, CustomGroupInfo, Units};
use rand::Rng;
use rand_xoshiro::Xoshiro256PlusPlus;
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

/// The `type:` name of the group in the simulation YAML.
pub const TYPE_NAME: &str = "BackgroundQuoter";

/// Registers every example type of this crate in `registry`.
///
/// # Errors
/// Fails if the type name is already registered (or is a built-in name).
pub fn register(registry: &mut AgentRegistry) -> Result<()> {
    registry.register(TYPE_NAME, Box::new(BackgroundQuoterBuilder::default()))
}

// ------------------------------------------------------------------------------- step 1: params

/// Parameters of one `BackgroundQuoter` group (its `params` mapping in the YAML).
#[derive(Clone, Debug, PartialEq)]
pub struct BackgroundQuoterParams {
    /// Wake-up rate of the Poisson process, per second.
    pub wakeup_rate_per_s: f64,
    /// Distance of a new order from the mid, in basis points.
    pub offset_bps: f64,
    /// An order is cancelled when the mid has moved more than this from its anchor, in basis points.
    pub stale_bps: f64,
    /// Order size in USDT notional.
    pub size_notional: f64,
    /// Maximum number of resting orders per agent.
    pub max_open_orders: usize,
    /// Per-subscription L1 conflation interval, in milliseconds (0 = none).
    pub l1_min_interval_ms: i64,
}

const KEYS: [&str; 6] = [
    "wakeup_rate_per_s",
    "offset_bps",
    "stale_bps",
    "size_notional",
    "max_open_orders",
    "l1_min_interval_ms",
];

impl BackgroundQuoterParams {
    /// Strict parse: unknown keys, missing keys and out-of-range values are errors.
    ///
    /// # Errors
    /// Fails with a message naming the offending key.
    pub fn parse(v: &Value) -> Result<Self> {
        let o = v.as_object().ok_or_else(|| anyhow!("params must be a mapping"))?;
        let mut unknown: Vec<&str> = o.keys().map(|k| k.as_str()).filter(|k| !KEYS.contains(k)).collect();
        unknown.sort();
        if !unknown.is_empty() {
            bail!("unknown params key(s) {unknown:?}; accepted keys: {KEYS:?}");
        }
        let num = |k: &str| -> Result<f64> {
            let x = o.get(k).ok_or_else(|| anyhow!("params.{k} is required"))?;
            x.as_f64()
                .filter(|f| f.is_finite())
                .ok_or_else(|| anyhow!("params.{k} must be a finite number, got {x}"))
        };
        let int = |k: &str, default: Option<i64>| -> Result<i64> {
            match o.get(k) {
                None => default.ok_or_else(|| anyhow!("params.{k} is required")),
                Some(x) => x
                    .as_i64()
                    .ok_or_else(|| anyhow!("params.{k} must be an integer, got {x}")),
            }
        };
        let p = BackgroundQuoterParams {
            wakeup_rate_per_s: num("wakeup_rate_per_s")?,
            offset_bps: num("offset_bps")?,
            stale_bps: num("stale_bps")?,
            size_notional: num("size_notional")?,
            max_open_orders: int("max_open_orders", None)?
                .try_into()
                .map_err(|_| anyhow!("params.max_open_orders must be >= 1"))?,
            l1_min_interval_ms: int("l1_min_interval_ms", Some(0))?,
        };
        if p.wakeup_rate_per_s <= 0.0 {
            bail!("params.wakeup_rate_per_s must be > 0");
        }
        if p.offset_bps < 0.0 {
            bail!("params.offset_bps must be >= 0");
        }
        if p.stale_bps <= 0.0 {
            bail!("params.stale_bps must be > 0");
        }
        if p.size_notional <= 0.0 {
            bail!("params.size_notional must be > 0");
        }
        if p.max_open_orders < 1 {
            bail!("params.max_open_orders must be >= 1");
        }
        if p.l1_min_interval_ms < 0 {
            bail!("params.l1_min_interval_ms must be >= 0");
        }
        Ok(p)
    }
}

// ------------------------------------------------------------------------------- diagnostics

/// Counters of one agent, written to `background_quoter.json` (observation only: they never feed
/// back into decisions, so they cannot change the simulation).
#[derive(Clone, Debug, Default)]
pub struct QuoterDiag {
    /// Wake-ups handled.
    pub wakeups: i64,
    /// Orders submitted.
    pub submitted: i64,
    /// Orders acknowledged by the exchange.
    pub accepted: i64,
    /// Cancels sent for stale orders.
    pub stale_cancels_sent: i64,
    /// Orders confirmed canceled (or expired).
    pub canceled: i64,
    /// Orders completely filled.
    pub filled: i64,
    /// Orders rejected.
    pub rejected: i64,
    /// L1 quotes seen.
    pub l1_seen: i64,
    /// Inbound latency profile read from `Ctx` at start.
    pub latency_inbound: String,
    /// Outbound latency profile read from `Ctx` at start.
    pub latency_outbound: String,
    /// Effective L1 conflation interval of the subscription, in nanoseconds.
    pub l1_min_interval_ns: i64,
    /// Whether the L1 subscription delivers price changes only.
    pub l1_price_changes_only: bool,
    /// The agent's subscriptions as read from `Ctx`.
    pub subscriptions: Vec<String>,
}

impl QuoterDiag {
    fn json(&self, agent_id: i64) -> Value {
        json!({
            "agent_id": agent_id,
            "wakeups": self.wakeups,
            "submitted": self.submitted,
            "accepted": self.accepted,
            "stale_cancels_sent": self.stale_cancels_sent,
            "canceled": self.canceled,
            "filled": self.filled,
            "rejected": self.rejected,
            "l1_seen": self.l1_seen,
            "latency_inbound": self.latency_inbound,
            "latency_outbound": self.latency_outbound,
            "l1_min_interval_ns": self.l1_min_interval_ns,
            "l1_price_changes_only": self.l1_price_changes_only,
            "subscriptions": self.subscriptions,
        })
    }
}

/// Diagnostics shared between an agent and the builder that reports them after the run.
pub type DiagHandle = Rc<RefCell<QuoterDiag>>;

// ------------------------------------------------------------------------------- step 2: the agent

#[derive(Clone, Debug)]
struct Resting {
    client_order_id: Arc<str>,
    order_id: Option<i64>,
    /// `bid + ask` (twice the mid, integer ticks) when the order was placed.
    anchor_mid2: i64,
    cancel_sent: bool,
}

/// The agent: one instance per replica of the group.
#[derive(Clone)]
pub struct BackgroundQuoter {
    agent_id: i64,
    symbol: Arc<str>,
    p: Arc<BackgroundQuoterParams>,
    units: Units,
    rng: Xoshiro256PlusPlus,
    timer: Arc<str>,
    mid2: Option<i64>,
    resting: Vec<Resting>,
    next_cid: u64,
    diag: DiagHandle,
}

impl BackgroundQuoter {
    /// Creates the agent. `units` and `rng` come from the [`BuildContext`] of the builder.
    pub fn new(
        agent_id: i64,
        symbol: Arc<str>,
        p: Arc<BackgroundQuoterParams>,
        units: Units,
        rng: Xoshiro256PlusPlus,
        diag: DiagHandle,
    ) -> Self {
        BackgroundQuoter {
            agent_id,
            symbol,
            p,
            units,
            rng,
            timer: Arc::from("wake"),
            mid2: None,
            resting: Vec::new(),
            next_cid: 0,
            diag,
        }
    }

    /// Exponential inter-arrival in ns (transient float quantised in the same expression).
    fn next_delay_ns(&mut self) -> i64 {
        let u: f64 = self.rng.random::<f64>();
        ((-(1.0 - u).ln() / self.p.wakeup_rate_per_s) * 1e9)
            .round_ties_even()
            .max(1.0) as i64
    }

    /// `|mid - anchor| > stale_bps` (in bps of the anchor).
    fn is_stale(&self, anchor_mid2: i64, mid2: i64) -> bool {
        ((mid2 - anchor_mid2).abs() as f64) * 10_000.0 > self.p.stale_bps * anchor_mid2 as f64
    }
}

impl marketlab_core::kernel::AgentLogic for BackgroundQuoter {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        let mut sub = Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None).price_changes_only();
        if self.p.l1_min_interval_ms > 0 {
            sub = sub.with_min_interval_ms(self.p.l1_min_interval_ms);
        }
        ctx.subscribe(sub);
        let d = self.next_delay_ns();
        ctx.set_timer(self.timer.clone(), d);
        let mut diag = self.diag.borrow_mut();
        if let Some(l) = ctx.latency() {
            diag.latency_inbound = format!("{:?}", l.inbound);
            diag.latency_outbound = format!("{:?}", l.outbound);
        }
    }

    fn on_l1(&mut self, q: &L1Quote, ctx: &mut Ctx) {
        {
            let mut diag = self.diag.borrow_mut();
            if diag.l1_seen == 0 {
                // Subscribe took effect synchronously at start: the view shows the effective filters.
                let s = ctx.subscriptions();
                diag.l1_min_interval_ns = s.l1_min_interval_ns;
                diag.l1_price_changes_only = s.l1_price_changes_only;
                diag.subscriptions = s.list().iter().map(|(k, sym)| format!("{k:?}:{sym}")).collect();
            }
            diag.l1_seen += 1;
        }
        let (Some(b), Some(a)) = (q.bid_price, q.ask_price) else {
            return;
        };
        let mid2 = a + b;
        self.mid2 = Some(mid2);
        let mut sent = 0;
        for i in 0..self.resting.len() {
            let r = &self.resting[i];
            if r.cancel_sent || !self.is_stale(r.anchor_mid2, mid2) {
                continue;
            }
            let Some(order_id) = r.order_id else { continue }; // not acknowledged yet
            ctx.cancel(order_id);
            self.resting[i].cancel_sent = true;
            sent += 1;
        }
        self.diag.borrow_mut().stale_cancels_sent += sent;
    }

    fn on_timer(&mut self, _id: &str, _t: i64, ctx: &mut Ctx) {
        let d = self.next_delay_ns();
        ctx.set_timer(self.timer.clone(), d);
        self.diag.borrow_mut().wakeups += 1;
        let Some(mid2) = self.mid2 else { return };
        if self.resting.len() >= self.p.max_open_orders {
            return;
        }
        let buy = self.rng.random::<bool>();
        let mid = mid2.div_euclid(2);
        let off = self.units.bps_to_ticks_at(mid, self.p.offset_bps).max(1);
        let price = if buy { mid - off } else { mid + off + mid2.rem_euclid(2) };
        if price <= 0 {
            return;
        }
        let qty = self
            .units
            .lots_for_notional(self.p.size_notional, price)
            .max(self.units.min_sendable_lots(price));
        self.next_cid += 1;
        let cid: Arc<str> = Arc::from(format!("scb-{}-{}", self.agent_id, self.next_cid));
        ctx.submit(SubmitOrder {
            client_order_id: cid.clone(),
            symbol: self.symbol.clone(),
            side: if buy { Side::Buy } else { Side::Sell },
            otype: OrderType::Limit,
            quantity: qty,
            price: Some(price),
            stop_price: None,
            time_in_force: Some(TimeInForce::Gtc),
            post_only: false,
            stp_mode: None,
        });
        self.resting.push(Resting {
            client_order_id: cid,
            order_id: None,
            anchor_mid2: mid2,
            cancel_sent: false,
        });
        self.diag.borrow_mut().submitted += 1;
    }

    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        let Some(i) = self
            .resting
            .iter()
            .position(|x| x.order_id == Some(r.order_id) || x.client_order_id == r.client_order_id)
        else {
            return;
        };
        let mut diag = self.diag.borrow_mut();
        match r.status {
            OrderStatus::Accepted => {
                self.resting[i].order_id = Some(r.order_id);
                diag.accepted += 1;
            }
            OrderStatus::PartiallyFilled | OrderStatus::Amended | OrderStatus::Triggered => {}
            OrderStatus::Filled => {
                diag.filled += 1;
                self.resting.remove(i);
            }
            OrderStatus::Canceled | OrderStatus::Expired => {
                diag.canceled += 1;
                self.resting.remove(i);
            }
            OrderStatus::Rejected => {
                // A rejected cancel (the order traded first) keeps the order until its own report.
                if self.resting[i].order_id != Some(r.order_id) || !self.resting[i].cancel_sent {
                    diag.rejected += 1;
                    self.resting.remove(i);
                }
            }
        }
    }
}

// ------------------------------------------------------------------------------- step 3: the builder

/// Builder registered under [`TYPE_NAME`]; keeps every agent's diagnostics for the outputs.
#[derive(Default)]
pub struct BackgroundQuoterBuilder {
    diags: Vec<(i64, String, DiagHandle)>,
}

impl AgentBuilder for BackgroundQuoterBuilder {
    fn validate_params(&self, _group: &str, params: &Value) -> Result<CustomGroupInfo> {
        BackgroundQuoterParams::parse(params)?;
        Ok(Default::default())
    }

    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        let p = Arc::new(BackgroundQuoterParams::parse(ctx.params())?);
        let diag: DiagHandle = Default::default();
        self.diags.push((ctx.agent_id, ctx.group.name.clone(), diag.clone()));
        Ok(Box::new(BackgroundQuoter::new(
            ctx.agent_id,
            ctx.symbol(),
            p,
            ctx.units,
            ctx.strategy_rng(),
            diag,
        )))
    }

    fn manifest_extra(&mut self, _kernel: &Kernel, out: &mut Map<String, Value>) -> Result<()> {
        out.insert(
            "background_quoter".into(),
            json!({"agents": self.diags.len(), "outputs": "background_quoter.json"}),
        );
        Ok(())
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        let agents: Vec<Value> = self
            .diags
            .iter()
            .map(|(id, g, d)| {
                let mut v = d.borrow().json(*id);
                v["group"] = json!(g);
                v
            })
            .collect();
        std::fs::write(
            run_dir.join("background_quoter.json"),
            serde_json::to_vec_pretty(&json!({"agents": agents}))?,
        )?;
        Ok(())
    }
}
