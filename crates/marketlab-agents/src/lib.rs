//! Built-in agents of MarketLab and the fundamental-value processes they trade against.
//!
//! This crate sits between `marketlab-core` (matching engine, exchange and event kernel) and the
//! host that assembles a simulation: each agent implements
//! [`AgentLogic`](marketlab_core::kernel::AgentLogic) (plus `Clone`, which makes it a
//! [`DynAgent`] the kernel can host) and only sees the world
//! through the kernel `Ctx`; it acts by pushing `Action`s. Callbacks never read the exchange.
//!
//! Every agent owns one `Xoshiro256PlusPlus` stream
//! (`marketlab_core::rng::stream_rng(seed, group, replica, "strategy")`) and consumes it in a
//! fixed order, so the same configuration and seed reproduce the same event log bit for bit.
//! Prices are integer ticks, quantities integer lots and times integer nanoseconds. The
//! behaviour reproduces, statistically, the numpy-based Python prototype of the project (the
//! generator itself differs); rounding, floor division, clips, minimum notional, inventory
//! limits, order types and time in force, client order ids and discarded draws are faithful.
//!
//! # Built-in agent types
//!
//! | YAML `type:` | Rust type | behaviour |
//! |---|---|---|
//! | `ZeroIntelligenceAgent` | [`ZeroIntelligenceAgent`] | random side; cancels a random own order, posts a limit order around the own-side best, or sends a market order |
//! | `NoiseTrader` | [`NoiseTrader`] | market orders of random side and size at the start price; sees no market data |
//! | `Fundamentalist` | [`Fundamentalist`] | trades towards a (privately perceived) fundamental value |
//! | `Chartist` | [`Chartist`] | market orders in the direction of a fast-minus-slow EWMA of the mid price |
//!
//! `MarketMaker`, `RestingPopulation` and `event_taker` groups are implemented by the sibling
//! crates `marketlab-agents-mm` and `marketlab-agents-resting`; [`build_agent`] returns `Ok(None)`
//! for them (and for custom types), so a host can chain builders.
//!
//! # Public API
//! * [`AgentEnv`]: run-level inputs shared by every agent (seed, symbol constants, the shared
//!   `Arc<Fundamental>`, plus caches of the intensity and aggressor-size files and of the
//!   fundamentalist pairing biases). Build it with [`AgentEnv::new`] or [`AgentEnv::from_resolved`].
//! * [`build_agent`]: one `Box<dyn DynAgent>` for `(group, replica, agent_id)`.
//! * [`build_fundamental`], [`Fundamental`], [`ReplayTape`]: the shared, immutable fundamental
//!   value `V(t)` (ou, gbm_jumps and sv_jumps are precomputed on a grid from the `fundamental`
//!   stream; replay reads an already loaded tape). `value_at(t_ns)` is a pure read.
//! * [`common`]: reusable helpers (random draws, sizing, wake-up scheduling, metaorders,
//!   own-order bookkeeping) for custom agents.
//! * [`fast_tracking`] and [`min_notional_buffer`]: integer primitives and an option shared with
//!   agents implemented outside this crate.
//!
//! # Example
//!
//! ```
//! use marketlab_agents::common::{draw_side, sample, Draws};
//! use marketlab_agents::AgentEnv;
//! use marketlab_config::Dist;
//! use marketlab_core::rng::stream_rng;
//!
//! // The environment carries the symbol constants every agent is built from.
//! let env = AgentEnv::new(42, 3_000_000, "BTCUSDT", "BTC", 100_000, 500_000, 0.01, None);
//! assert_eq!(env.start_price_ticks, 3_000_000);
//!
//! // Draws come from the agent's own deterministic stream.
//! let mut rng = stream_rng(42, "noise", 0, "strategy");
//! let rate = sample(&Dist::Constant(0.5), &mut rng); // a constant draws nothing
//! assert_eq!(rate, 0.5);
//! let side = draw_side(&mut rng);
//! let again = draw_side(&mut stream_rng(42, "noise", 0, "strategy"));
//! assert_eq!(side, again);
//! assert!(rng.random() < 1.0);
//! ```

#![warn(missing_docs)]

pub mod chartist;
pub mod common;
pub mod fast_tracking;
pub mod fundamental;
pub mod fundamentalist;
pub mod min_notional_buffer;
pub mod noise_trader;
pub mod zero_intelligence;

pub use chartist::Chartist;
pub use common::{
    AgentRng, Consts, Draws, InflightB, Intensity, MetaFlow, MetaParams, OrderBookA, Rng, RngCall, ScriptedRng,
};
pub use fundamental::{build_fundamental, Fundamental, ReplayTape};
pub use fundamentalist::{pairing_biases, pairing_biases_with, Fundamentalist};
pub use min_notional_buffer::{buffered_min_lots, draw_buffer_ppm, parse_min_notional_buffer, MinNotionalBuffer};
pub use noise_trader::NoiseTrader;
pub use zero_intelligence::ZeroIntelligenceAgent;

use anyhow::{anyhow, bail, Result};
use marketlab_config::{FileRef, MetaordersConfig, Resolved, ResolvedGroup, ResolvedParams, SymbolConfig};
use marketlab_core::kernel::DynAgent;
use marketlab_core::rng::stream_rng;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// `(path, sha256)` of a referenced data file: the key of the per-run file caches.
type FileKey = (String, String);

/// Diagnostics handle of one agent, registered by [`build_agent`] (observation only).
pub(crate) enum AgentDiag {
    /// Counters of the metaorder mechanism of one agent.
    Meta(common::MetaDiagHandle),
    /// Counters of the position-target mechanism of one Fundamentalist.
    Target {
        /// Whether the dead-band variant is active (adds counters and the gap series).
        dead_band: bool,
        /// Shared counters handle.
        diag: common::TargetDiagHandle,
    },
}

/// Run-level inputs of the agent builders.
pub struct AgentEnv {
    /// Global seed of the run.
    pub seed: u64,
    /// Start price of the run in ticks.
    pub start_price_ticks: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Base asset of the symbol (the asset fees may be paid in).
    pub base_asset: Arc<str>,
    /// `step_size * 10^base_asset_precision` (balance units per lot).
    pub base_units_per_lot: i64,
    /// `ceil(min_notional / (tick_size * step_size))` in price_ticks x lots (`min_notional_native`).
    pub min_notional_ticks: i64,
    /// `tick_size * step_size` as a float (quote units per tick per lot).
    pub lot_value: f64,
    /// Exact `tick_size * step_size` `(num, den)`; `None` (via [`AgentEnv::new`]) = f64 fallback.
    pub lot_ratio: Option<(u128, u128)>,
    /// The shared V(t); required only when a Fundamentalist group exists.
    pub fundamental: Option<Arc<Fundamental>>,
    intensity: Mutex<HashMap<FileKey, Arc<Intensity>>>,
    aggressor: Mutex<HashMap<FileKey, Arc<Vec<f64>>>>,
    pairing: Mutex<HashMap<String, Arc<Vec<i64>>>>,
    /// `(group name, handle)` of every agent with a metaorders / position_target mechanism.
    diags: Mutex<Vec<(String, AgentDiag)>>,
    /// Perception delay of V in ns per latency profile name (`default` / absent: 0).
    /// A Fundamentalist whose group runs on profile `p` reads `V(max(0, t - delay[p]))`.
    pub perception_delay_ns: HashMap<String, i64>,
    /// `min_notional_buffer` per group name (ZeroIntelligence / Noise groups).
    buffers: Mutex<HashMap<String, Arc<MinNotionalBuffer>>>,
}

impl AgentEnv {
    /// Builds an environment with the f64 lot-value fallback (no exact `lot_ratio`).
    ///
    /// The parameters are the constants documented on the fields of the same name.
    // Kept as a flat constructor: it mirrors the fields one to one and is called from many tests.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        seed: u64,
        start_price_ticks: i64,
        symbol: &str,
        base_asset: &str,
        base_units_per_lot: i64,
        min_notional_ticks: i64,
        lot_value: f64,
        fundamental: Option<Arc<Fundamental>>,
    ) -> Self {
        AgentEnv {
            seed,
            start_price_ticks,
            symbol: Arc::from(symbol),
            base_asset: Arc::from(base_asset),
            base_units_per_lot,
            min_notional_ticks,
            lot_value,
            lot_ratio: None,
            fundamental,
            intensity: Mutex::new(HashMap::new()),
            aggressor: Mutex::new(HashMap::new()),
            pairing: Mutex::new(HashMap::new()),
            diags: Mutex::new(Vec::new()),
            perception_delay_ns: HashMap::new(),
            buffers: Mutex::new(HashMap::new()),
        }
    }

    /// Fills [`AgentEnv::perception_delay_ns`] from the latency config: the named profile's
    /// INBOUND distribution: `constant` -> `value_ns`; `uniform` ->
    /// `(low + high) // 2`; else `median_ns`; the `default` profile -> 0). Deterministic, no draw.
    /// This is a modelling convention of the agent, not how the kernel delivers market data.
    pub fn with_perception_delays(mut self, latency: &marketlab_config::LatencyConfig) -> Self {
        for (name, p) in &latency.profiles {
            if name != "default" {
                self.perception_delay_ns
                    .insert(name.clone(), marketlab_config::perception_delay_ns(&p.inbound));
            }
        }
        self
    }

    /// Sets the `min_notional_buffer` the agents of `group` are built with (before building them).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn set_min_notional_buffer(&self, group: &str, buffer: Arc<MinNotionalBuffer>) {
        self.buffers.lock().unwrap().insert(group.to_string(), buffer);
    }

    fn buffer_of(&self, group: &str) -> Option<Arc<MinNotionalBuffer>> {
        self.buffers.lock().unwrap().get(group).cloned()
    }

    /// Builds the environment from the resolved config and the symbol filters (exact lot ratio).
    ///
    /// # Errors
    /// Returns an error if the tick or step size cannot be converted to an exact ratio.
    pub fn from_resolved(
        seed: u64,
        r: &Resolved,
        sym: &SymbolConfig,
        fundamental: Option<Arc<Fundamental>>,
    ) -> Result<Self> {
        let ratio = sym.tick_size.to_ratio()?.mul(sym.step_size.to_ratio()?);
        let mut env = Self::new(
            seed,
            r.start_price_ticks,
            &sym.symbol,
            &sym.base_asset,
            r.base_units_per_lot,
            r.min_notional_ticks,
            ratio.to_f64(),
            fundamental,
        );
        env.lot_ratio = Some((ratio.num as u128, ratio.den as u128));
        Ok(env)
    }

    fn consts(&self, agent_id: i64) -> Consts {
        Consts {
            agent_id,
            symbol: self.symbol.clone(),
            base_asset: self.base_asset.clone(),
            upl: self.base_units_per_lot,
            min_notional_ticks: self.min_notional_ticks,
            start_price_ticks: self.start_price_ticks,
            lot_value: self.lot_value,
            lot_ratio: self.lot_ratio,
        }
    }

    fn register_meta(&self, group: &str, meta: &Option<MetaFlow>) {
        if let Some(m) = meta {
            self.diags
                .lock()
                .unwrap()
                .push((group.to_string(), AgentDiag::Meta(m.diag.clone())));
        }
    }

    /// The diagnostics records of the basic agents (written by the host into the agent
    /// diagnostics file `m5_agents.json`): `metaorders`
    /// (counters summed per group), `position_target` (counters summed per group, plus the
    /// `sum_abs_target_lots_end_of_10min_blocks` of every agent), `position_target_blocks` and
    /// (only with `dead_band_bps`) `position_target_blocks_gap` (series summed element-wise per
    /// group). A key is absent when no group has the mechanism.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn mechanism_diagnostics(&self) -> serde_json::Map<String, serde_json::Value> {
        use serde_json::{json, Map};
        use std::collections::BTreeMap;
        let diags = self.diags.lock().unwrap();
        let mut meta: BTreeMap<String, BTreeMap<&'static str, i64>> = BTreeMap::new();
        let mut target: BTreeMap<String, BTreeMap<&'static str, i64>> = BTreeMap::new();
        let mut blocks: BTreeMap<String, Vec<i64>> = BTreeMap::new();
        let mut gaps: BTreeMap<String, Vec<i64>> = BTreeMap::new();
        fn add_series(dst: &mut Vec<i64>, src: &[i64]) {
            if src.len() > dst.len() {
                dst.resize(src.len(), 0);
            }
            for (i, v) in src.iter().enumerate() {
                dst[i] += v;
            }
        }
        for (group, d) in diags.iter() {
            match d {
                AgentDiag::Meta(h) => {
                    let t = meta.entry(group.clone()).or_default();
                    for (k, v) in h.lock().unwrap().pairs() {
                        *t.entry(k).or_insert(0) += v;
                    }
                }
                AgentDiag::Target { dead_band, diag } => {
                    let d = diag.lock().unwrap();
                    let t = target.entry(group.clone()).or_default();
                    let mut pairs = vec![
                        ("wakeups", d.wakeups),
                        ("at_target", d.at_target),
                        ("blocked_threshold", d.blocked_threshold),
                        ("orders_open", d.orders_open),
                        ("orders_reduce", d.orders_reduce),
                        ("lots_open", d.lots_open),
                        ("lots_reduce", d.lots_reduce),
                        ("sum_abs_target_lots_end_of_10min_blocks", d.blocks.iter().sum()),
                    ];
                    if *dead_band {
                        pairs.extend([
                            ("in_band", d.in_band),
                            ("rebalance_starts", d.rebalance_starts),
                            ("filled_lots_gross", d.filled_lots_gross),
                        ]);
                    }
                    for (k, v) in pairs {
                        *t.entry(k).or_insert(0) += v;
                    }
                    add_series(blocks.entry(group.clone()).or_default(), &d.blocks);
                    if *dead_band {
                        add_series(gaps.entry(group.clone()).or_default(), &d.gap_blocks);
                    }
                }
            }
        }
        let mut out = Map::new();
        if !meta.is_empty() {
            out.insert("metaorders".into(), json!(meta));
        }
        if !target.is_empty() {
            out.insert("position_target".into(), json!(target));
            out.insert("position_target_blocks".into(), json!(blocks));
            if !gaps.is_empty() {
                out.insert("position_target_blocks_gap".into(), json!(gaps));
            }
        }
        out
    }

    /// The (cached) intensity-coupling series referenced by a group, if any.
    ///
    /// # Errors
    /// Returns an error if the file cannot be read, fails its SHA-256 check or is malformed.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn intensity(&self, f: &Option<FileRef>) -> Result<Option<Arc<Intensity>>> {
        let Some(f) = f else { return Ok(None) };
        let key = (f.path.clone(), f.sha256.clone());
        let mut m = self.intensity.lock().unwrap();
        if let Some(i) = m.get(&key) {
            return Ok(Some(i.clone()));
        }
        let i = Arc::new(Intensity::load(f)?);
        m.insert(key, i.clone());
        Ok(Some(i))
    }

    /// The metaorder flow state of a new agent for a group's `metaorders` option, if any.
    ///
    /// # Errors
    /// Returns an error if the aggressor-size file cannot be read or is invalid.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn meta(&self, m: &Option<MetaordersConfig>) -> Result<Option<MetaFlow>> {
        let Some(cfg) = m else { return Ok(None) };
        let f = &cfg.aggressor_sizes;
        let key = (f.path.clone(), f.sha256.clone());
        let grid = {
            let mut cache = self.aggressor.lock().unwrap();
            match cache.get(&key) {
                Some(g) => g.clone(),
                None => {
                    let g = Arc::new(common::load_aggressor_grid(f)?);
                    cache.insert(key, g.clone());
                    g
                }
            }
        };
        Ok(Some(MetaFlow::new(Arc::new(MetaParams::new(cfg, grid)))))
    }

    fn pairing(&self, g: &ResolvedGroup, p: &marketlab_config::resolve::ResolvedFundamentalist) -> Arc<Vec<i64>> {
        let mut m = self.pairing.lock().unwrap();
        m.entry(g.name.clone())
            .or_insert_with(|| Arc::new(pairing_biases(self.seed, &g.name, g.count as usize, p)))
            .clone()
    }
}

/// Build the agent of replica `replica` (0-based inside its group) with account handle `agent_id`.
/// Returns `Ok(None)` for groups this crate does not implement (MarketMaker, RestingPopulation,
/// EventTaker). Construction draws come from the agent's `"strategy"` stream, in a fixed order.
///
/// # Errors
/// Returns an error if a required input is missing (e.g. the fundamental of a Fundamentalist) or an input file cannot be read or validated.
pub fn build_agent(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
) -> Result<Option<Box<dyn DynAgent>>> {
    build_agent_with(
        group,
        replica,
        agent_id,
        env,
        AgentRng::Real(stream_rng(env.seed, &group.name, replica, "strategy")),
        None,
    )
}

/// [`build_agent`] with an explicit generator (a scripted one in exact verification
/// against a recording) and, for a Fundamentalist, an explicit perception bias in
/// ticks (`None`: the group's antithetic pairing of `env`).
///
/// # Errors
/// As [`build_agent`].
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn build_agent_with(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    rng: AgentRng,
    paired_bias: Option<i64>,
) -> Result<Option<Box<dyn DynAgent>>> {
    let c = env.consts(agent_id);
    Ok(match &group.params {
        ResolvedParams::ZeroIntelligence(p) => {
            let coupling = env.intensity(&p.intensity_coupling)?;
            let meta = env.meta(&p.metaorders)?;
            env.register_meta(&group.name, &meta);
            Some(Box::new(
                ZeroIntelligenceAgent::new(c, Arc::new(p.clone()), rng, coupling, meta)
                    .with_min_notional_buffer(env.buffer_of(&group.name)),
            ))
        }
        ResolvedParams::Noise(p) => {
            let coupling = env.intensity(&p.intensity_coupling)?;
            let meta = env.meta(&p.metaorders)?;
            env.register_meta(&group.name, &meta);
            Some(Box::new(
                NoiseTrader::new(c, Arc::new(p.clone()), rng, coupling, meta)
                    .with_min_notional_buffer(env.buffer_of(&group.name)),
            ))
        }
        ResolvedParams::Chartist(p) => {
            let coupling = env.intensity(&p.intensity_coupling)?;
            Some(Box::new(Chartist::new(c, Arc::new(p.clone()), rng, coupling)))
        }
        ResolvedParams::Fundamentalist(p) => {
            let fund = env.fundamental.clone().ok_or_else(|| {
                anyhow!(
                    "group {:?}: a Fundamentalist needs the run's fundamental (AgentEnv.fundamental)",
                    group.name
                )
            })?;
            if replica as i64 >= group.count {
                bail!(
                    "group {:?}: replica {replica} out of range (count {})",
                    group.name,
                    group.count
                );
            }
            let bias = match paired_bias {
                Some(b) => b,
                None => env.pairing(group, p)[replica as usize],
            };
            let mut a = Fundamentalist::new(c, Arc::new(p.clone()), rng, fund, Some(bias));
            if group.latency != "default" {
                if let Some(d) = env.perception_delay_ns.get(&group.latency) {
                    a = a.with_perception_delay(*d);
                }
            }
            if p.position_target_full_ticks.is_some() {
                let diag: common::TargetDiagHandle = Default::default();
                env.diags.lock().unwrap().push((
                    group.name.clone(),
                    AgentDiag::Target {
                        dead_band: p.position_target_band_lots.is_some(),
                        diag: diag.clone(),
                    },
                ));
                a = a.with_diag(diag);
            }
            Some(Box::new(a))
        }
        ResolvedParams::MarketMaker(_)
        | ResolvedParams::RestingPopulation(_)
        | ResolvedParams::EventTaker(_)
        | ResolvedParams::Custom(_) => None,
    })
}

#[cfg(test)]
mod tests;
