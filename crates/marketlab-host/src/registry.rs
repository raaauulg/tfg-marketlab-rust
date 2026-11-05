//! The public path for adding **new agent types**: a registry from the `type:` name used in the
//! YAML to an [`AgentBuilder`].
//!
//! [`AgentRegistry::new`] registers the seven built-in types by name (`ZeroIntelligenceAgent`,
//! `NoiseTrader`, `MarketMaker`, `Fundamentalist`, `Chartist`, `RestingPopulation`,
//! `event_taker`); they keep their strict config validation and are built by the existing agent
//! crates. Any other type is added from outside the core, in the binary or library that starts the
//! run:
//!
//! ```no_run
//! use marketlab_host::{AgentBuilder, AgentRegistry, BuildContext};
//! use marketlab_core::kernel::DynAgent;
//!
//! struct MyBuilder;
//! impl AgentBuilder for MyBuilder {
//!     fn build(&mut self, _ctx: &BuildContext) -> anyhow::Result<Box<dyn DynAgent>> {
//!         anyhow::bail!("construct your agent here")
//!     }
//! }
//!
//! # fn main() -> anyhow::Result<()> {
//! let mut registry = AgentRegistry::new();
//! registry.register("MyAgent", Box::new(MyBuilder))?;
//! marketlab_host::cli::main_with(registry)
//! # }
//! ```
//!
//! A group of a registered custom type is read with its `params` mapping raw
//! ([`marketlab_config::CustomParams`]), validated at config load by
//! [`AgentBuilder::validate_params`], and built by [`AgentBuilder::build`] with a
//! [`BuildContext`] (per-entity RNG streams, symbol and filters, unit conversions, shared
//! fundamental / replay tape, latency profile). Unregistered types are rejected at load time
//! with `unknown agent type "X"; valid types: [...]` (built-ins plus registered names).
//!
//! To change the behaviour of the agents of an *existing* group instead of adding a type, use the
//! behaviour sidecar ([`crate::ext`]).

use crate::aggtrades::ReplayTape;
use crate::factory::{AgentFactory, AgentsFactory, BuildEnv};
use anyhow::{anyhow, bail, Result};
use marketlab_agents::Fundamental;
use marketlab_config::{
    AgentKind, Config, CustomAgentTypes, CustomGroupInfo, ResolvedGroup, ResolvedParams, SymbolConfig,
};
use marketlab_core::kernel::{DynAgent, Kernel, ReferenceFeed};
use rand_xoshiro::Xoshiro256PlusPlus;
use serde_json::{Map, Value};
use std::any::Any;
use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

/// Builds the agents of one registered type. Implement it and pass the value to
/// [`AgentRegistry::register`].
pub trait AgentBuilder {
    /// Validates the raw `params` mapping of a group (config load time; return a clear error for
    /// missing, unknown or out-of-range keys). Also declares the perpetual feed the group consumes,
    /// if any (`CustomGroupInfo::reference_feed_symbol`). Not called for the built-ins.
    ///
    /// # Errors
    /// Returns an error describing the offending key.
    fn validate_params(&self, _group_name: &str, _params: &Value) -> Result<CustomGroupInfo> {
        Ok(CustomGroupInfo::default())
    }
    /// Whether the agents need the shared fundamental V(t) ([`BuildContext::fundamental`]).
    fn needs_fundamental(&self) -> bool {
        false
    }
    /// Builds the agent `(ctx.group, ctx.replica)`. Called in agent-id order.
    ///
    /// # Errors
    /// Fails if the agent cannot be built from the group parameters.
    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>>;
    /// Extra top-level manifest keys, after the run (registration order, after the built-ins).
    ///
    /// # Errors
    /// Fails if a diagnostic cannot be produced.
    fn manifest_extra(&mut self, _kernel: &Kernel, _out: &mut Map<String, Value>) -> Result<()> {
        Ok(())
    }
    /// Extra files in the run directory, after the run (registration order, after the built-ins).
    ///
    /// # Errors
    /// Fails on an I/O error.
    fn write_extra_outputs(&mut self, _run_dir: &Path, _kernel: &Kernel) -> Result<()> {
        Ok(())
    }
}

/// Unit conversions of the run (all at the run's start price unless a price is given).
#[derive(Clone, Copy, Debug)]
pub struct Units {
    /// Start price of the run, in integer ticks.
    pub start_price_ticks: i64,
    /// Balance units of the base asset per lot.
    pub base_units_per_lot: i64,
    /// Balance units of the quote asset per 1 unit of notional (USDT).
    pub quote_units_per_notional: i64,
    /// `ceil(min_notional / (tick * step))`, in price_ticks x lots.
    pub min_notional_ticks: i64,
    /// Exact `tick_size * step_size` as `(num, den)`.
    pub lot_ratio: (u128, u128),
}

impl Units {
    /// `round_half_even(price_ticks * bps / 10_000)` (transient float, quantised in place).
    pub fn bps_to_ticks_at(&self, price_ticks: i64, bps: f64) -> i64 {
        (price_ticks as f64 * bps / 10_000.0).round_ties_even() as i64
    }
    /// [`Units::bps_to_ticks_at`] at the start price.
    pub fn bps_to_ticks(&self, bps: f64) -> i64 {
        self.bps_to_ticks_at(self.start_price_ticks, bps)
    }
    /// Distance between two prices in bps of `reference_ticks` (diagnostic float).
    pub fn ticks_to_bps(&self, ticks: i64, reference_ticks: i64) -> f64 {
        ticks as f64 * 10_000.0 / reference_ticks as f64
    }
    /// `floor(notional / (price * tick * step))` lots, exact like the built-in agents.
    pub fn lots_for_notional(&self, notional: f64, price_ticks: i64) -> i64 {
        let lv = self.lot_ratio.0 as f64 / self.lot_ratio.1 as f64;
        marketlab_agents::common::lots_for(notional, price_ticks, lv, Some(self.lot_ratio))
    }
    /// The smallest lot count that clears the exchange's min-notional filter at `price_ticks`.
    pub fn min_sendable_lots(&self, price_ticks: i64) -> i64 {
        marketlab_agents::common::min_sendable_lots(self.min_notional_ticks, price_ticks)
    }
}

/// Everything a builder may use to construct one agent.
pub struct BuildContext<'a> {
    /// Run-level inputs: seed, start price, symbol, configuration, resolved population, replay tape.
    pub env: &'a BuildEnv<'a>,
    /// The resolved group the agent belongs to (name, count, hosting, balances, raw params).
    pub group: &'a ResolvedGroup,
    /// Index of the agent inside its group.
    pub replica: u64,
    /// Global agent id (also the kernel host id).
    pub agent_id: i64,
    /// Unit conversions of the run.
    pub units: Units,
    fundamental: Option<Arc<Fundamental>>,
}

impl<'a> BuildContext<'a> {
    /// The `type:` name of the group.
    pub fn type_name(&self) -> &str {
        &self.group.type_name
    }
    /// The raw `params` mapping of a custom group (`Value::Null` for the built-ins).
    pub fn params(&self) -> &Value {
        match &self.group.params {
            ResolvedParams::Custom(c) => &c.params,
            _ => &Value::Null,
        }
    }
    /// The global seed of the run.
    pub fn seed(&self) -> u64 {
        self.env.seed
    }
    /// The entity stream derived from `(seed, group name, replica, stream)`; use
    /// `"strategy"` for the agent's decisions. `"latency"` and `"reference_feed"` are taken by the
    /// kernel.
    pub fn rng(&self, stream: &str) -> Xoshiro256PlusPlus {
        marketlab_core::rng::stream_rng(self.env.seed, &self.group.name, self.replica, stream)
    }
    /// The `"strategy"` entity stream: [`BuildContext::rng`] with that name.
    pub fn strategy_rng(&self) -> Xoshiro256PlusPlus {
        self.rng("strategy")
    }
    /// The exchange's symbol (the one of every L1 quote and every order).
    pub fn symbol(&self) -> Arc<str> {
        self.env.symbol_name.clone()
    }
    /// Exchange filters (tick/step size, min notional, precisions, order types...).
    pub fn symbol_config(&self) -> &SymbolConfig {
        self.env.symbol
    }
    /// Start price of the run, in integer ticks.
    pub fn start_price_ticks(&self) -> i64 {
        self.env.start_price_ticks
    }
    /// Simulated duration of the run, in nanoseconds.
    pub fn duration_ns(&self) -> i64 {
        self.env.duration_ns
    }
    /// The whole configuration (after command-line overrides).
    pub fn config(&self) -> &Config {
        self.env.config
    }
    /// The group's latency profile as configured (the kernel samples it; agents can also read
    /// it at run time through `Ctx::latency`).
    pub fn latency_profile(&self) -> Option<&marketlab_config::LatencyProfile> {
        self.env.config.latency.resolve(&self.group.latency)
    }
    /// The shared fundamental V(t) (only if some built-in Fundamentalist or a builder with
    /// `needs_fundamental` exists).
    pub fn fundamental(&self) -> Option<Arc<Fundamental>> {
        self.fundamental.clone()
    }
    /// The verified aggTrades tape of `fundamental.process: replay`.
    pub fn replay(&self) -> Option<&Arc<ReplayTape>> {
        self.env.replay.as_ref()
    }
}

/// Adapter: a built-in type, built by the shared built-in factory.
struct Builtin {
    state: Rc<RefCell<AgentsFactory>>,
}

impl AgentBuilder for Builtin {
    fn build(&mut self, ctx: &BuildContext) -> Result<Box<dyn DynAgent>> {
        self.state
            .borrow_mut()
            .build(ctx.group, ctx.replica, ctx.agent_id, ctx.env)
    }
}

/// Name -> builder. Built-ins first (in [`AgentKind::ALL`] order), then registrations.
pub struct AgentRegistry {
    entries: Vec<(String, Box<dyn AgentBuilder>)>,
    builtin: Rc<RefCell<AgentsFactory>>,
}

impl Default for AgentRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentRegistry {
    /// A registry with the seven built-in types.
    pub fn new() -> Self {
        let builtin = Rc::new(RefCell::new(AgentsFactory::default()));
        let entries = AgentKind::ALL
            .iter()
            .map(|k| {
                (
                    k.name().to_string(),
                    Box::new(Builtin { state: builtin.clone() }) as Box<dyn AgentBuilder>,
                )
            })
            .collect();
        AgentRegistry { entries, builtin }
    }

    /// Registers a new type.
    ///
    /// # Errors
    /// Fails if the name is empty, already registered, or a built-in.
    pub fn register(&mut self, type_name: &str, builder: Box<dyn AgentBuilder>) -> Result<()> {
        if type_name.is_empty() {
            bail!("agent type name must not be empty");
        }
        if AgentKind::from_name(type_name).is_some() {
            bail!("agent type {type_name:?} is built in and cannot be re-registered");
        }
        if self.is_registered(type_name) {
            bail!("agent type {type_name:?} is already registered");
        }
        self.entries.push((type_name.to_string(), builder));
        Ok(())
    }

    /// Whether `type_name` (built-in or custom) is registered.
    pub fn is_registered(&self, type_name: &str) -> bool {
        self.entries.iter().any(|(n, _)| n == type_name)
    }

    /// Every registered name (built-ins first, then in registration order).
    pub fn names(&self) -> Vec<&str> {
        self.entries.iter().map(|(n, _)| n.as_str()).collect()
    }

    fn get_mut(&mut self, type_name: &str) -> Option<&mut Box<dyn AgentBuilder>> {
        self.entries.iter_mut().find(|(n, _)| n == type_name).map(|(_, b)| b)
    }

    fn customs(&mut self) -> impl Iterator<Item = &mut Box<dyn AgentBuilder>> {
        self.entries
            .iter_mut()
            .filter(|(n, _)| AgentKind::from_name(n).is_none())
            .map(|(_, b)| b)
    }

    /// The [`AgentFactory`] the runner uses. See also [`crate::factory_with`].
    pub fn into_factory(self) -> RegistryFactory {
        RegistryFactory {
            registry: self,
            units: None,
            fundamental: None,
        }
    }
}

impl CustomAgentTypes for AgentRegistry {
    fn is_custom_type(&self, type_name: &str) -> bool {
        AgentKind::from_name(type_name).is_none() && self.is_registered(type_name)
    }
    fn custom_type_names(&self) -> Vec<String> {
        self.entries
            .iter()
            .map(|(n, _)| n)
            .filter(|n| AgentKind::from_name(n).is_none())
            .cloned()
            .collect()
    }
    fn validate_custom_params(&self, type_name: &str, group_name: &str, params: &Value) -> Result<CustomGroupInfo> {
        let b = self
            .entries
            .iter()
            .find(|(n, _)| n == type_name)
            .map(|(_, b)| b)
            .ok_or_else(|| anyhow!("agent type {type_name:?} is not registered"))?;
        b.validate_params(group_name, params)
    }
}

/// [`AgentFactory`] over an [`AgentRegistry`]: the built-in run-level hooks (shared fundamental,
/// `sv_jumps` feeds, diagnostics) run first; custom builders' hooks run after them.
pub struct RegistryFactory {
    registry: AgentRegistry,
    units: Option<Units>,
    fundamental: Option<Arc<Fundamental>>,
}

impl RegistryFactory {
    /// The registry this factory builds from.
    pub fn registry(&self) -> &AgentRegistry {
        &self.registry
    }
}

impl AgentFactory for RegistryFactory {
    fn custom_agent_types(&self) -> Option<&dyn CustomAgentTypes> {
        Some(&self.registry)
    }

    fn shared_process(&mut self, env: &BuildEnv) -> Result<Option<Rc<dyn Any>>> {
        let mut custom_needs = false;
        for g in &env.resolved.groups {
            if let ResolvedParams::Custom(c) = &g.params {
                let b = self
                    .registry
                    .get_mut(&c.type_name)
                    .ok_or_else(|| anyhow!("agent type {:?} is not registered", c.type_name))?;
                custom_needs |= b.needs_fundamental();
            }
        }
        let fund = {
            let mut st = self.registry.builtin.borrow_mut();
            st.force_fundamental = custom_needs;
            st.shared_process(env)?
        };
        self.fundamental = fund
            .as_ref()
            .and_then(|f| f.downcast_ref::<Arc<Fundamental>>())
            .cloned();
        let ratio = env.symbol.tick_size.to_ratio()?.mul(env.symbol.step_size.to_ratio()?);
        self.units = Some(Units {
            start_price_ticks: env.start_price_ticks,
            base_units_per_lot: env.resolved.base_units_per_lot,
            quote_units_per_notional: env.resolved.quote_units_per_notional,
            min_notional_ticks: env.resolved.min_notional_ticks,
            lot_ratio: (ratio.num as u128, ratio.den as u128),
        });
        Ok(fund)
    }

    fn build(
        &mut self,
        group: &ResolvedGroup,
        replica: u64,
        agent_id: i64,
        env: &BuildEnv,
    ) -> Result<Box<dyn DynAgent>> {
        let units = self
            .units
            .ok_or_else(|| anyhow!("shared_process must run before build"))?;
        let ctx = BuildContext {
            env,
            group,
            replica,
            agent_id,
            units,
            fundamental: self.fundamental.clone(),
        };
        let names = self.registry.names().join(", ");
        let b = self.registry.get_mut(&group.type_name).ok_or_else(|| {
            anyhow!(
                "unknown agent type {:?} (group {:?}); registered: [{names}]",
                group.type_name,
                group.name
            )
        })?;
        b.build(&ctx)
    }

    fn agent_env(&self) -> Option<Rc<marketlab_agents::AgentEnv>> {
        self.registry.builtin.borrow().agent_env()
    }

    fn reference_feeds(&mut self, env: &BuildEnv) -> Result<Vec<ReferenceFeed>> {
        self.registry.builtin.borrow_mut().reference_feeds(env)
    }

    fn manifest_extra(&mut self, kernel: &Kernel, env: &BuildEnv) -> Result<Map<String, Value>> {
        let mut m = self.registry.builtin.borrow_mut().manifest_extra(kernel, env)?;
        for b in self.registry.customs() {
            b.manifest_extra(kernel, &mut m)?;
        }
        Ok(m)
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, kernel: &Kernel, env: &BuildEnv) -> Result<()> {
        self.registry
            .builtin
            .borrow_mut()
            .write_extra_outputs(run_dir, kernel, env)?;
        for b in self.registry.customs() {
            b.write_extra_outputs(run_dir, kernel)?;
        }
        Ok(())
    }
}
