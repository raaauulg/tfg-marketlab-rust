//! Market maker agent of MarketLab: Avellaneda-Stoikov quoting with an optional flow-based fair
//! value.
//!
//! The crate plugs into the host like the other agent crates: [`build_market_maker`] returns a
//! `Box<dyn DynAgent>` for a `MarketMaker` group (the generic builders of `marketlab-agents`
//! return `None` for that type), and [`MarketMaker`] implements `AgentLogic`. The behaviour
//! reproduces the Python prototype of the project; every decision uses integer ticks, lots and
//! nanoseconds, and floats appear only in the quoting formulas.
//!
//! # Features
//! * Avellaneda-Stoikov quoting: reservation price and spread from `gamma`, `kappa`, the
//!   volatility and the remaining horizon, a distance clamp with a throttled reference, and
//!   mid-move and interval requotes.
//! * `maker_only`: post-only orders bounded by the adopted view, with correction of post-only
//!   rejections under time guards.
//! * `event_requote`: fallback and deferred timers; amend vs in-place reduction vs cancel; refill
//!   rule after a rejection that left a side empty.
//! * `inventory_skew`: price skew and size taper with inventory.
//! * `flow_fair`: fair value moved by the public tape or the agent's own fills (impact shape,
//!   relaxation, bound).
//! * `reference_tape`: pass-through of a reference feed, with a `level_anchor` or a `reaction_ppm`
//!   filter.
//! * `quoting_layer`: thresholds drawn from the `"ql_theta"` stream and the rules J (join), S
//!   (jump), R / R_RETURN (withdraw / return), G (gap), F (replace after a fill) and L (inventory
//!   limit); see [`ql`].
//!
//! Per-group fees act only through the reports' `fee_paid` / `fee_asset` (base fees debit
//! `base_units`).
//!
//! Observation-only state (never read by a decision) lives in [`obs`] and [`checker`]: the
//! flow-fair counters, the quoting-layer counters and an independent coherence checker of the
//! quoting layer, shared with the host through [`MmHandle`]. Anomalies that a log would report
//! are counted in [`MarketMaker::warnings`].
//!
//! # Public API
//! * [`build_market_maker`] builds the agent for `(group, replica, agent_id, env, mm_env)`;
//!   [`MmEnv`] carries what [`AgentEnv`] lacks: the float `tick_size` and `step_size` (the
//!   quoting formulas multiply by them separately, so the product `lot_value` is not enough).
//!   Build it with [`MmEnv::from_symbol`].
//! * [`MarketMaker`] (`Clone`, `AgentLogic`) with pure `start_actions` / `handle_*` methods that
//!   return the actions, and [`MmParams`] (the parameters in resolved units).
//!
//! # Random streams
//! The `"strategy"` stream draws `gamma` once at construction (no draw if constant) and then one
//! `quote_size_lots` sample per size draw (v1: per quoted side with room >= 1; `event_requote`:
//! per empty side with room >= the minimum sendable size; quoting layer: per `place` operation).
//! The `"ql_theta"` stream draws one standard normal (only with the quoting layer).
//!
//! # Example
//!
//! ```
//! use marketlab_agents_mm::mm::{inventory_skew_ticks, quote_spread_ticks};
//! use marketlab_agents_mm::ql::ql_thetas_from_z;
//!
//! // Avellaneda-Stoikov spread in ticks: it grows with volatility and remaining horizon.
//! let narrow = quote_spread_ticks(1e-9, 2.5, 100.0, 10.0);
//! let wide = quote_spread_ticks(1e-9, 2.5, 400.0, 60.0);
//! assert!(wide > narrow);
//!
//! // Long inventory skews the quotes down, bounded by `max_skew_ticks`.
//! assert_eq!(inventory_skew_ticks(40.0, 40.0, 3.0, 2), 2);
//!
//! // Quoting-layer thresholds from one standard-normal draw `z = 0`.
//! assert_eq!(ql_thetas_from_z(8, 0.5, 0.0), (8, 4, 2));
//! ```

#![warn(missing_docs)]

pub mod checker;
pub mod mm;
pub mod obs;
pub mod params;
pub mod ql;
pub mod quote_side;

pub use mm::MarketMaker;
pub use obs::MmHandle;
pub use params::{MmParams, SymbolConsts};

use anyhow::{bail, Result};
use marketlab_agents::common::{sample, std_normal};
use marketlab_agents::AgentEnv;
use marketlab_config::{ResolvedGroup, ResolvedParams, SymbolConfig};
use marketlab_core::kernel::DynAgent;
use marketlab_core::rng::stream_rng;

/// Extra symbol constants the market maker needs beyond [`AgentEnv`].
#[derive(Clone, Copy, Debug)]
pub struct MmEnv {
    /// `float(symbol.tick_size)`.
    pub tick_size: f64,
    /// `float(symbol.step_size)`.
    pub step_size: f64,
}

impl MmEnv {
    /// Reads the tick and step sizes of a symbol as floats.
    pub fn from_symbol(sym: &SymbolConfig) -> Self {
        MmEnv {
            tick_size: sym.tick_size.to_f64(),
            step_size: sym.step_size.to_f64(),
        }
    }
}

/// The quoting-layer thresholds `(theta_j, theta_w, theta_r)` of one agent: one standard normal
/// from the `(group, replica, "ql_theta")` stream.
pub fn ql_thetas(seed: u64, group: &str, replica: u64, median: i64, sigma: f64) -> (i64, i64, i64) {
    let mut rng = stream_rng(seed, group, replica, "ql_theta");
    ql::ql_thetas_from_z(median, sigma, std_normal(&mut rng))
}

/// Concrete builder (also used by tests): the `MarketMaker` of replica `replica`.
///
/// # Errors
/// Returns an error if the group is not a `MarketMaker` group or the parameters are invalid.
pub fn build_market_maker_concrete(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    mm_env: &MmEnv,
) -> Result<MarketMaker> {
    let ResolvedParams::MarketMaker(m) = &group.params else {
        bail!("group {:?} is not a MarketMaker group", group.name);
    };
    let mut rng = stream_rng(env.seed, &group.name, replica, "strategy");
    let gamma = sample(&m.gamma, &mut rng);
    let thetas = m
        .quoting_layer
        .as_ref()
        .map(|q| ql_thetas(env.seed, &group.name, replica, q.theta_j_median_ticks, q.theta_j_sigma));
    let params = MmParams::from_resolved(
        m,
        gamma,
        SymbolConsts {
            tick_size: mm_env.tick_size,
            step_size: mm_env.step_size,
            base_asset: env.base_asset.clone(),
            base_units_per_lot: env.base_units_per_lot,
            min_notional_ticks: env.min_notional_ticks,
        },
        thetas,
    );
    MarketMaker::new(agent_id, env.symbol.clone(), rng, params)
}

/// The market maker boxed for the kernel, plus the handle for its diagnostics.
///
/// # Errors
/// As [`build_market_maker_concrete`].
pub fn build_market_maker_with_handle(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    mm_env: &MmEnv,
) -> Result<(Box<dyn DynAgent>, MmHandle)> {
    let a = build_market_maker_concrete(group, replica, agent_id, env, mm_env)?;
    let h = a.handle();
    Ok((Box::new(a), h))
}

/// Builds the market maker of replica `replica` (0-based) of a `MarketMaker` group.
///
/// # Errors
/// As [`build_market_maker_concrete`].
pub fn build_market_maker(
    group: &ResolvedGroup,
    replica: u64,
    agent_id: i64,
    env: &AgentEnv,
    mm_env: &MmEnv,
) -> Result<Box<dyn DynAgent>> {
    Ok(Box::new(build_market_maker_concrete(
        group, replica, agent_id, env, mm_env,
    )?))
}
