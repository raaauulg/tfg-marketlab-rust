//! Run-level agent plumbing between the runner and the agent crates.
//!
//! The runner ([`crate::run_simulation`]) talks to one [`AgentFactory`]: it asks for the shared
//! fundamental process, builds one boxed agent per `(group, replica)` in agent-id order and, after
//! the run, collects the extra manifest keys and output files the agents want to add.
//!
//! This is the *internal* seam of the host. To add an agent type, implement
//! [`crate::AgentBuilder`] and register it in an [`crate::AgentRegistry`]; to overlay new behaviour
//! on a group of an existing type, implement [`crate::ExtBehaviour`]. Both end up wrapped in an
//! [`AgentFactory`] ([`factory_with`], [`crate::ExtFactory`]) that is handed to the runner.
//! Implementing [`AgentFactory`] directly is only needed to drive [`crate::run_simulation`] with a
//! fully custom population builder.

use crate::aggtrades::ReplayTape;
use anyhow::{bail, Result};
use marketlab_agents::build_fundamental;
use marketlab_config::{Config, Resolved, ResolvedGroup, ResolvedParams, SymbolConfig};
use marketlab_core::kernel::{DynAgent, Kernel, ReferenceFeed};
use serde_json::{Map, Value};
use std::any::Any;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

/// Everything an agent builder may need besides its own [`ResolvedGroup`].
pub struct BuildEnv<'a> {
    /// Global seed. Entity streams are derived from it with
    /// `marketlab_core::rng::stream_rng(seed, group.name, replica, stream_name)`; the shared ones
    /// are `fundamental_rng` and `pairing_rng`.
    pub seed: u64,
    /// Start price of the run, in integer ticks.
    pub start_price_ticks: i64,
    /// Simulated duration of the run, in nanoseconds.
    pub duration_ns: i64,
    /// Exchange filters of the traded symbol.
    pub symbol: &'a SymbolConfig,
    /// The symbol name, shared cheaply with every order and quote.
    pub symbol_name: Arc<str>,
    /// The whole configuration (after command-line overrides).
    pub config: &'a Config,
    /// The population and unit conversions resolved from the configuration.
    pub resolved: &'a Resolved,
    /// Shared fundamental process, filled by [`AgentFactory::shared_process`] (one instance for
    /// every agent that consults it); downcast to the concrete type in `build`.
    pub fundamental: Option<Rc<dyn Any>>,
    /// The verified, cropped aggTrades tape when `fundamental.process` is `replay` (loaded by the
    /// runner before the population exists; the same arrays feed the reference feeds).
    pub replay: Option<Arc<ReplayTape>>,
}

/// Builds the population of a run and contributes to its outputs. See the module documentation.
pub trait AgentFactory {
    /// Agent types beyond the built-ins this factory can build (passed to the config reader);
    /// `None` = built-ins only, with strict validation.
    fn custom_agent_types(&self) -> Option<&dyn marketlab_config::CustomAgentTypes> {
        None
    }

    /// Called once, before any agent is built. Returns the shared fundamental process (if the
    /// population needs one), which the runner stores in `env.fundamental`. It is built only when
    /// some group needs it.
    ///
    /// # Errors
    /// Fails if the shared process cannot be built from the configuration.
    fn shared_process(&mut self, _env: &BuildEnv) -> Result<Option<Rc<dyn Any>>> {
        Ok(None)
    }

    /// Builds the agent of `(group, replica)`; `agent_id` is its global id (0, 1, 2, ... in group
    /// then replica order). Called in agent-id order.
    ///
    /// # Errors
    /// Fails if the group cannot be built (unknown type, invalid parameters, ...).
    fn build(
        &mut self,
        group: &ResolvedGroup,
        replica: u64,
        agent_id: i64,
        env: &BuildEnv,
    ) -> Result<Box<dyn DynAgent>>;

    /// The built-in agents' run-level environment (available after [`AgentFactory::shared_process`]);
    /// `None` for factories that have none. Used by the sidecar layer ([`crate::ext`]).
    fn agent_env(&self) -> Option<Rc<marketlab_agents::AgentEnv>> {
        None
    }

    /// A perpetual reference feed the group consumes although its config has no `reference_tape`
    /// (a sidecar behaviour may need one): the runner then gives the group a reference sampler.
    /// Returns the feed symbol. Default `None`.
    fn extra_reference_feed(&self, _group: &ResolvedGroup) -> Option<String> {
        None
    }

    /// Exogenous reference feeds for processes the runner cannot derive itself (`sv_jumps`: the
    /// synthetic V path); one per distinct `reference_feed_symbol` in group order, computed
    /// before the run directory exists. With `replay` the runner builds them from `env.replay`
    /// and never calls this.
    ///
    /// # Errors
    /// Fails if the feed cannot be generated.
    fn reference_feeds(&mut self, _env: &BuildEnv) -> Result<Vec<ReferenceFeed>> {
        Ok(Vec::new())
    }

    /// Extra top-level manifest keys (replay provenance, `sv_jumps`, `flow_fair_diagnostics`,
    /// resting-population inputs, ...), merged after the common ones.
    ///
    /// # Errors
    /// Fails if a diagnostic cannot be produced.
    fn manifest_extra(&mut self, _kernel: &Kernel, _env: &BuildEnv) -> Result<Map<String, Value>> {
        Ok(Map::new())
    }

    /// Extra files of the run directory (agent diagnostics, resting-population tables, ...),
    /// written after `final_balances.parquet` and before the manifest.
    ///
    /// # Errors
    /// Fails on an I/O error.
    fn write_extra_outputs(&mut self, _run_dir: &Path, _kernel: &Kernel, _env: &BuildEnv) -> Result<()> {
        Ok(())
    }
}

/// Factory over the built-in agent crates (zero-intelligence, noise, fundamentalist, chartist,
/// market maker, resting population, event taker). Custom types are layered on top by
/// [`crate::registry::RegistryFactory`].
#[derive(Default)]
pub(crate) struct AgentsFactory {
    agent_env: Option<Rc<marketlab_agents::AgentEnv>>,
    /// Diagnostic handles of the resting-population / event-taker agents, kept for the outputs
    /// (only the first of each is reported).
    resting_handles: Vec<marketlab_agents_resting::RestingHandle>,
    et_handles: Vec<marketlab_agents_resting::EtHandle>,
    /// Diagnostic handles of the market makers (every one, in build order).
    mm_handles: Vec<marketlab_agents_mm::MmHandle>,
    /// Build the shared fundamental even without a Fundamentalist group (set by the registry
    /// when a custom builder `needs_fundamental`).
    pub(crate) force_fundamental: bool,
}

impl AgentFactory for AgentsFactory {
    fn shared_process(&mut self, env: &BuildEnv) -> Result<Option<Rc<dyn Any>>> {
        let needs = self.force_fundamental
            || env
                .resolved
                .groups
                .iter()
                .any(|g| matches!(g.params, ResolvedParams::Fundamentalist(_)));
        let fund = if needs {
            let replay = env.replay.as_ref().map(|t| marketlab_agents::ReplayTape {
                t_ns: t.t_ns.clone(),
                price_ticks: t.price_ticks.clone(),
                value_end_ns: t.value_end_ns(),
            });
            Some(Arc::new(build_fundamental(
                &env.config.fundamental,
                env.seed,
                env.start_price_ticks,
                env.duration_ns,
                replay,
            )?))
        } else {
            None
        };
        self.agent_env = Some(Rc::new(
            marketlab_agents::AgentEnv::from_resolved(env.seed, env.resolved, env.symbol, fund.clone())?
                .with_perception_delays(&env.config.latency),
        ));
        Ok(fund.map(|f| Rc::new(f) as Rc<dyn Any>))
    }

    fn build(
        &mut self,
        group: &ResolvedGroup,
        replica: u64,
        agent_id: i64,
        env: &BuildEnv,
    ) -> Result<Box<dyn DynAgent>> {
        let aenv: &marketlab_agents::AgentEnv = self
            .agent_env
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("shared_process must run before build"))?;
        if let Some(a) = marketlab_agents::build_agent(group, replica, agent_id, aenv)? {
            return Ok(a);
        }
        if matches!(group.params, ResolvedParams::MarketMaker(_)) {
            let mm_env = marketlab_agents_mm::MmEnv::from_symbol(env.symbol);
            let (a, h) = marketlab_agents_mm::build_market_maker_with_handle(group, replica, agent_id, aenv, &mm_env)?;
            self.mm_handles.push(h);
            return Ok(a);
        }
        match &group.params {
            ResolvedParams::RestingPopulation(_) => {
                let resting_env = marketlab_agents_resting::RestingEnv::from_symbol(env.symbol)?;
                let (a, h) =
                    marketlab_agents_resting::build_resting_population(group, replica, agent_id, aenv, &resting_env)?;
                self.resting_handles.push(h);
                return Ok(a);
            }
            ResolvedParams::EventTaker(_) => {
                let resting_env = marketlab_agents_resting::RestingEnv::from_symbol(env.symbol)?;
                let (a, h) = marketlab_agents_resting::build_event_taker(group, replica, agent_id, aenv, &resting_env)?;
                self.et_handles.push(h);
                return Ok(a);
            }
            _ => {}
        }
        bail!(
            "agent type {} has no builder (group {:?})",
            group.kind.name(),
            group.name
        )
    }

    fn agent_env(&self) -> Option<Rc<marketlab_agents::AgentEnv>> {
        self.agent_env.clone()
    }

    fn reference_feeds(&mut self, env: &BuildEnv) -> Result<Vec<ReferenceFeed>> {
        // With `process: sv_jumps` the synthetic V path is published on every feed symbol (the same
        // path the Fundamentalists see: same stream, same grid).
        let marketlab_config::FundamentalConfig::SvJumps(sv) = &env.config.fundamental else {
            return Ok(Vec::new());
        };
        let mut symbols: Vec<&String> = Vec::new();
        for g in &env.resolved.groups {
            if let Some(s) = &g.reference_feed_symbol {
                if !symbols.contains(&s) {
                    symbols.push(s);
                }
            }
        }
        if symbols.is_empty() {
            return Ok(Vec::new());
        }
        let step_ns = sv.step_ms * 1_000_000;
        let fund = marketlab_agents::fundamental::sv_path(sv, env.seed, env.start_price_ticks, env.duration_ns)?;
        let (_, ticks) = fund
            .grid()
            .ok_or_else(|| anyhow::anyhow!("sv_jumps path is not a grid"))?;
        let dur = env.duration_ns;
        // One event at k*step for each k >= 1 with k*step < duration and a change
        let n = if dur > 0 {
            ticks.len().min(((dur - 1) / step_ns + 1) as usize)
        } else {
            0
        };
        let (mut t, mut p, mut sg): (Vec<i64>, Vec<i64>, Vec<i8>) = (vec![], vec![], vec![]);
        for k in 1..n {
            if ticks[k] != ticks[k - 1] {
                t.push(k as i64 * step_ns);
                p.push(ticks[k]);
                sg.push(if ticks[k] > ticks[k - 1] { 1 } else { -1 });
            }
        }
        let t: Arc<[i64]> = t.into();
        let p: Arc<[i64]> = p.into();
        let sg: Arc<[i8]> = sg.into();
        Ok(symbols
            .iter()
            .map(|s| ReferenceFeed::new(Arc::from(s.as_str()), t.clone(), p.clone(), sg.clone()))
            .collect())
    }

    fn manifest_extra(&mut self, _kernel: &Kernel, _env: &BuildEnv) -> Result<Map<String, Value>> {
        let mut m = Map::new();
        // Only when some group enables flow_fair (the key is absent otherwise).
        let mut ff = Map::new();
        for h in self.mm_handles.iter().filter(|h| h.params.flow_fair) {
            ff.insert(h.agent_id.to_string(), h.flow_fair_json());
        }
        if !ff.is_empty() {
            m.insert("flow_fair_diagnostics".into(), Value::Object(ff));
        }
        if let Some(h) = self.resting_handles.first() {
            m.insert(
                "i5_inputs".into(),
                marketlab_agents_resting::outputs::resting_inputs_manifest(h),
            );
        }
        Ok(m)
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, _kernel: &Kernel, _env: &BuildEnv) -> Result<()> {
        use marketlab_agents_resting::outputs as o;
        let mut rec = Map::new();
        // The quoting layer's counters per market maker.
        let mut ql = Map::new();
        for h in self.mm_handles.iter().filter(|h| h.params.quoting_layer) {
            ql.insert(h.agent_id.to_string(), h.quoting_layer_json());
        }
        if !ql.is_empty() {
            rec.insert("quoting_layer".into(), Value::Object(ql));
        }
        if let Some(h) = self.resting_handles.first() {
            rec.insert("resting_population".into(), o::resting_population_diagnostics(h));
            o::write_touch_cancels(run_dir, h)?;
            if h.params.event_response {
                o::write_event_response(run_dir, h)?;
            }
        }
        if let Some(h) = self.et_handles.first() {
            rec.insert("event_taker".into(), o::event_taker_diagnostics(h));
            o::write_event_taker_events(run_dir, h)?;
        }
        if let Some(a) = &self.agent_env {
            for (k, v) in a.mechanism_diagnostics() {
                rec.insert(k, v);
            }
        }
        if !rec.is_empty() {
            o::write_agent_diagnostics(run_dir, &rec)?;
        }
        Ok(())
    }
}

/// The factory of the built-in agent types only (an empty [`crate::registry::AgentRegistry`]).
///
/// Pass it to [`crate::run_simulation`] to run a configuration that uses no custom agent type.
pub fn default_factory() -> Box<dyn AgentFactory> {
    factory_with(crate::registry::AgentRegistry::new())
}

/// The factory for a caller-supplied registry (built-ins plus custom types).
///
/// Pass it to [`crate::run_simulation`]; wrap it in an [`crate::ExtFactory`] first to apply a
/// behaviour sidecar.
pub fn factory_with(registry: crate::registry::AgentRegistry) -> Box<dyn AgentFactory> {
    Box::new(registry.into_factory())
}
