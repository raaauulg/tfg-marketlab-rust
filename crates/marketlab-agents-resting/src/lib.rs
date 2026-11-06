//! Resting-liquidity population and event-taker agents of MarketLab.
//!
//! This crate sits next to `marketlab-agents` and `marketlab-agents-mm`: it implements the two
//! agent types that need measured input files, and returns them to the host as
//! `Box<dyn DynAgent>` plus a handle used to write their outputs after the run.
//!
//! * `RestingPopulation` ([`RestingPopulation`], YAML type `RestingPopulation`) keeps resting
//!   limit orders around the best prices so that the book has depth that follows measured
//!   statistics: queue changes at the touch, renewal of an exhausted level, gap closing and
//!   small "dust" orders behind the touch, optionally conditioned on the moves of a reference
//!   perpetual feed. Its options are `v_conditioning` (+ `v_feed_symbol`), `deposit_scale`,
//!   `event_response`, `trade_conditioning`, `renewal_source` (`new_level`, `observed`,
//!   `observed_by_move` with `renewal_by_move`), `v_anchor`, `queue_granularity`
//!   (`largest_reduce`, `largest_fit`) and `gap_conditioning`.
//! * `EventTaker` ([`EventTaker`], YAML type `event_taker`) sends IOC orders at the threatened
//!   touch after an isolated move of the reference perpetual, in modes `children`, `block` and
//!   `conditional`.
//!
//! # Public API
//! * [`RestingEnv::from_symbol`]: the one symbol constant [`AgentEnv`] lacks, the inverse of the
//!   lot value `1 / (tick_size * step_size)` (an exact rational rounded once).
//! * [`build_resting_population`] and [`build_event_taker`] return
//!   `(Box<dyn DynAgent>, handle)`; the `_concrete` variants return the agent structs
//!   ([`RestingPopulation`], [`EventTaker`]: `Clone`, `AgentLogic`, with pure `start_actions` /
//!   `handle_*` methods). Construction draws nothing; the first draw of the
//!   `(group, replica, "strategy")` stream is the phase of the periodic step at `on_start`.
//! * The handles ([`RestingHandle`], [`EtHandle`]) share the agent's diagnostics
//!   (`Rc<RefCell<_>>`): the kernel only keeps a `Box<dyn DynAgent>`, so the host keeps the
//!   handle and writes the outputs after the run with [`outputs`]:
//!   [`outputs::resting_population_diagnostics`] and [`outputs::event_taker_diagnostics`] (keys
//!   `resting_population` / `event_taker` of `m5_agents.json`, written with
//!   [`outputs::write_agent_diagnostics`]), [`outputs::write_touch_cancels`] (always with a resting
//!   population), [`outputs::write_event_response`] (only with `event_response` on),
//!   [`outputs::write_event_taker_events`] and [`outputs::resting_inputs_manifest`] (manifest key
//!   `i5_inputs`). A clone of the agent (kernel checkpoint) shares the same diagnostics.
//! * Initial-liquidity withdrawal is a kernel event
//!   (`Kernel::schedule_initial_liquidity_withdrawal`); [`resting_agent_id`] gives the agent id of
//!   the resting-population group from the resolved groups (agent ids are assigned in group
//!   then replica order).
//!
//! # Random numbers
//! One [`Draws`] per agent over the `"strategy"` stream (`marketlab_core::rng::stream_rng`):
//! `integers(0, 1e8)` for the phase, then `random()` uniforms, with a fixed number and order of
//! draws per decision. Tests drive the agents with [`Draws::scripted`] values.
//!
//! # Example
//!
//! ```
//! use marketlab_agents_resting::common::{bucket_of, Draws, U_LOTS};
//! use marketlab_core::rng::stream_rng;
//!
//! // Queue sizes are bucketed in multiples of the queue unit `u` (184 lots), by powers of four.
//! assert_eq!(bucket_of(U_LOTS - 1), 0);
//! assert_eq!(bucket_of(U_LOTS), 1);
//! assert_eq!(bucket_of(4 * U_LOTS), 2);
//!
//! // The agents draw from their own deterministic stream; the first draw is the step phase.
//! let mut draws = Draws::from_rng(stream_rng(7, "resting", 0, "strategy"));
//! let phase = draws.integers(0, 100_000_000);
//! assert!((0..100_000_000).contains(&phase));
//! assert_eq!(draws.n, 1);
//! ```

#![warn(missing_docs)]

pub mod common;
pub mod event_taker;
pub mod inputs;
mod omap;
pub mod outputs;
pub mod resting;

pub use common::Draws;
pub use event_taker::{EtDiag, EtHandle, EtParams, EventTaker};
pub use resting::{RestingDiag, RestingHandle, RestingParams, RestingPopulation};

use anyhow::{anyhow, bail, Result};
use marketlab_agents::AgentEnv;
use marketlab_config::{AgentKind, Ratio, ResolvedGroup, ResolvedParams, SymbolConfig};
use marketlab_core::kernel::DynAgent;
use marketlab_core::rng::stream_rng;
use std::sync::Arc;

/// Symbol constants the resting population and the event taker need beyond [`AgentEnv`].
#[derive(Clone, Copy, Debug)]
pub struct RestingEnv {
    /// `1 / (tick_size * step_size)` as a float (lots x ticks per USDT).
    pub inverse: f64,
}

impl RestingEnv {
    /// Computes the constant from a symbol's tick and step sizes.
    ///
    /// # Errors
    /// Returns an error if a size cannot be converted to an exact ratio.
    pub fn from_symbol(sym: &SymbolConfig) -> Result<Self> {
        let unit = sym.tick_size.to_ratio()?.mul(sym.step_size.to_ratio()?);
        Ok(RestingEnv {
            inverse: Ratio::from_int(1).div(unit).to_f64(),
        })
    }
}

/// The agent id of the (single) RestingPopulation group: agent ids are assigned in group then
/// replica order starting at 0. `None` without the group.
pub fn resting_agent_id(groups: &[ResolvedGroup]) -> Option<i64> {
    let mut id = 0i64;
    for g in groups {
        if g.kind == AgentKind::RestingPopulation {
            return Some(id);
        }
        id += g.count;
    }
    None
}

/// Resolves the parameters of a RestingPopulation group: reads and checks every file of the group.
///
/// # Errors
/// Returns an error if the group is not a RestingPopulation group or an input file cannot be read or fails validation.
pub fn resting_params(group: &ResolvedGroup, env: &AgentEnv, resting_env: &RestingEnv) -> Result<RestingParams> {
    let ResolvedParams::RestingPopulation(p) = &group.params else {
        bail!("group {:?} is not a RestingPopulation group", group.name);
    };
    use marketlab_config::RenewalSource;
    let ev_on = p.event_response_enabled();
    let dep_on = p.trade_conditioning == Some(true);
    let gap = match &p.gap_conditioning {
        None => None,
        Some(g) => Some(Arc::new(inputs::load_gap_grids(
            &g.file.path,
            &g.file.sha256,
            g.base_ticks,
            env.start_price_ticks,
        )?)),
    };
    let by_move = match &p.renewal_by_move {
        None => None,
        Some(f) => Some(Arc::new(inputs::load_renewal_by_move(&f.path, &f.sha256)?)),
    };
    let blocks = inputs::InputBlocks {
        event_blocks: ev_on,
        net_change_tr: dep_on && !ev_on,
        net_change_ex_event_tr: dep_on && ev_on,
        renewal_observed: matches!(
            p.renewal_source,
            RenewalSource::Observed | RenewalSource::ObservedByMove
        ),
    };
    Ok(RestingParams {
        inputs: Arc::new(inputs::load_resting_inputs(&p.inputs.path, &p.inputs.sha256, blocks)?),
        v_conditioning: p.v_conditioning,
        v_feed_symbol: p.v_feed_symbol.as_deref().map(Arc::from),
        deposit_scale: p.deposit_scale,
        inverse: resting_env.inverse,
        min_notional_ticks: env.min_notional_ticks,
        event_response: ev_on,
        trade_conditioning: dep_on,
        renewal_source: p.renewal_source,
        queue_granularity: p.queue_granularity,
        v_anchor_bound_ppm: p.v_anchor.as_ref().map(|v| v.bound_ppm),
        v_anchor_base_ticks: p.v_anchor.as_ref().map_or(0, |v| v.base_ticks),
        gap_conditioning: gap,
        renewal_by_move: by_move,
    })
}

/// The resting-population agent of replica `replica` of a RestingPopulation group (concrete type).
///
/// # Errors
/// Returns an error if the group is not a RestingPopulation group, an input file is invalid, or the options are inconsistent.
pub fn build_resting_population_concrete(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    resting_env: &RestingEnv,
) -> Result<RestingPopulation> {
    let params = Arc::new(resting_params(group, env, resting_env)?);
    let draws = Draws::from_rng(stream_rng(env.seed, &group.name, replica, "strategy"));
    RestingPopulation::new(agent_id, env.symbol.clone(), draws, params)
}

/// The resting-population agent boxed for the kernel, plus the handle for its outputs.
///
/// # Errors
/// As [`build_resting_population_concrete`].
pub fn build_resting_population(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    resting_env: &RestingEnv,
) -> Result<(Box<dyn DynAgent>, RestingHandle)> {
    let a = build_resting_population_concrete(group, replica, agent_id, env, resting_env)?;
    let h = a.handle();
    Ok((Box::new(a), h))
}

/// Resolves the parameters of an event_taker group (feed = the group's `reference_feed_symbol`).
///
/// # Errors
/// Returns an error if the group is not an event_taker group, has no reference feed, or an input file cannot be read or fails validation.
pub fn event_taker_params(group: &ResolvedGroup, env: &AgentEnv, resting_env: &RestingEnv) -> Result<EtParams> {
    let ResolvedParams::EventTaker(p) = &group.params else {
        bail!("group {:?} is not an event_taker group", group.name);
    };
    let feed = group.reference_feed_symbol.as_deref().ok_or_else(|| {
        anyhow!("population group {:?}: an event_taker group needs the perpetual's public channel (the simulation configuration derives its feed symbol)", group.name)
    })?;
    let conditional = match &p.arb_conditional {
        None => None,
        Some(f) => Some(Arc::new(inputs::load_arb_conditional(&f.path, &f.sha256)?)),
    };
    let sizes = match &p.aggressor_sizes {
        None => None,
        Some(f) => Some(Arc::new(inputs::load_aggressor_sizes(&f.path, &f.sha256)?)),
    };
    Ok(EtParams {
        mode: p.mode,
        inputs: Arc::new(inputs::load_event_taker_inputs(&p.inputs.path, &p.inputs.sha256)?),
        sizes_usdt: sizes,
        feed_symbol: Arc::from(feed),
        inverse: resting_env.inverse,
        min_notional_ticks: env.min_notional_ticks,
        conditional,
    })
}

/// The event taker of replica `replica` of an event_taker group (concrete type).
///
/// # Errors
/// Returns an error if the group is not an event_taker group, an input file is invalid, or the options are inconsistent.
pub fn build_event_taker_concrete(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    resting_env: &RestingEnv,
) -> Result<EventTaker> {
    let params = Arc::new(event_taker_params(group, env, resting_env)?);
    let draws = Draws::from_rng(stream_rng(env.seed, &group.name, replica, "strategy"));
    EventTaker::new(agent_id, env.symbol.clone(), draws, params)
}

/// The event taker boxed for the kernel, plus the handle for its outputs.
///
/// # Errors
/// As [`build_event_taker_concrete`].
pub fn build_event_taker(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    resting_env: &RestingEnv,
) -> Result<(Box<dyn DynAgent>, EtHandle)> {
    let a = build_event_taker_concrete(group, replica, agent_id, env, resting_env)?;
    let h = a.handle();
    Ok((Box::new(a), h))
}
