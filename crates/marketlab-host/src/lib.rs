//! Simulation host of MarketLab: builds the agents of a configuration, runs the discrete-event
//! kernel and writes the run directory (event-log chunks, trade tape, market samples, final
//! balances, manifest).
//!
//! This is the crate an agent author depends on. It sits between the core (`marketlab-core`:
//! matching engine, exchange, kernel), the configuration reader (`marketlab-config`), the built-in
//! agent crates, and the binaries (`marketlab-cli`, or your own).
//!
//! # Adding an agent type
//!
//! Implement [`AgentBuilder`] for the new type and register it in an [`AgentRegistry`] under the
//! name used as `type:` in the YAML. The builder validates the raw `params` mapping at config
//! load time ([`AgentBuilder::validate_params`]) and builds one agent per replica from a
//! [`BuildContext`] (entity RNG streams, symbol and filters, unit conversions, shared fundamental,
//! latency profile). The core is never touched.
//!
//! ```
//! use marketlab_core::kernel::DynAgent;
//! use marketlab_host::{AgentBuilder, AgentRegistry, BuildContext};
//!
//! /// Builds the agents of a hypothetical `MyAgent` type.
//! struct MyBuilder;
//!
//! impl AgentBuilder for MyBuilder {
//!     fn build(&mut self, ctx: &BuildContext) -> anyhow::Result<Box<dyn DynAgent>> {
//!         // Read `ctx.params()`, draw from `ctx.strategy_rng()`, convert sizes with `ctx.units`...
//!         anyhow::bail!("agent {} of group {:?}: not implemented", ctx.agent_id, ctx.group.name)
//!     }
//! }
//!
//! let mut registry = AgentRegistry::new();
//! registry.register("MyAgent", Box::new(MyBuilder)).unwrap();
//! assert!(registry.is_registered("MyAgent"));
//! assert!(registry.is_registered("NoiseTrader")); // the built-in types are always present
//! ```
//!
//! A complete, runnable agent lives in `examples/custom-agent`. To run a configuration with the
//! registry, either start the command line with it ([`cli::main_with`]) or call
//! [`run_simulation`] yourself:
//!
//! ```no_run
//! use marketlab_host::{factory_with, run_simulation, AgentRegistry, EventLogMode, RunOptions};
//! use marketlab_config::{parse_duration_ns, RunMode};
//!
//! # fn main() -> anyhow::Result<()> {
//! let registry = AgentRegistry::new(); // + registry.register(...)
//! let mut factory = factory_with(registry);
//! let opts = RunOptions {
//!     config: "configs/sim/default.yaml".into(),
//!     mode: RunMode::Fast,
//!     duration_ns: parse_duration_ns("10s")?,
//!     seed: 42,
//!     out_dir: "runs".into(),
//!     speed: 1.0,
//!     l1_change_log: false,
//!     depth_samples: false,
//!     depth_samples_max_ticks: 500,
//!     replay_dir: None,
//!     event_log: EventLogMode::Parquet,
//! };
//! let run_dir = run_simulation(&opts, factory.as_mut())?;
//! println!("manifest: {}", run_dir.join("manifest.json").display());
//! # Ok(())
//! # }
//! ```
//!
//! # Overlaying behaviour on an existing group
//!
//! To change how the agents of a *built-in* group decide, without defining a new type, write a
//! behaviour sidecar (`<config>.ext.yaml`, schema `marketlab-behaviours/1`) and register the
//! implementations of its behaviours in an [`ExtRegistry`]. The sidecar keeps the group's hosting
//! (ids, latency, balances, fees) and only swaps or wraps the strategy. See [`ext`]; the
//! `marketlab-c99h1` crate provides the behaviours of the reference model this way.
//!
//! | You want to... | Implement | Register in |
//! |---|---|---|
//! | add a new `type:` | [`AgentBuilder`] | [`AgentRegistry`] |
//! | change the strategy of an existing group | [`ExtBehaviour`] | [`ExtRegistry`] (wrapped by [`ExtFactory`]) |
//!
//! [`AgentFactory`] is the lower-level trait the runner consumes; both mechanisms end up wrapped in
//! one ([`factory_with`], [`ExtFactory::new`]). Implement it directly only to take over population
//! building completely.
//!
//! # Driving the host from a program (for example a live dashboard)
//!
//! What the library exposes today:
//!
//! * [`run_simulation`] with [`RunOptions`] runs one whole simulation, start to finish, and
//!   returns its run directory. `RunMode::Realtime` paces the one-second sampling loop against the
//!   wall clock (`speed` is the pacing factor), so the call can be made on a worker thread. The
//!   event log can be reduced with [`EventLogMode`], and the optional `l1_change_log` /
//!   `depth_samples` files add book observations.
//! * [`economic_hash::compute_economic_hash`] recomputes the economic hash of any run directory.
//! * [`dump_agents::dump_agents`] resolves a configuration and prints the parameters of every
//!   agent without running anything.
//!
//! What it does not expose yet:
//!
//! * A host-level stepping API (build from a configuration, advance to an instant, inject, finish).
//!   The pieces that turn a configuration into a ready kernel (inputs, population, exchange,
//!   initial liquidity, reference feeds) are private to the runner, so a front end cannot obtain a
//!   configured `Kernel` from this crate.
//! * Live outputs. Files are finalised at the end of the run: `trades.parquet` gets its footer
//!   when it is closed, and `market_samples.parquet`, `final_balances.parquet` and the manifest are
//!   written after the last event. While a run is in progress only the completed
//!   `events-NNNNN.parquet` chunks can be read.
//!
//! One level down, the core kernel does provide the primitives:
//! `marketlab_core::kernel::Kernel::run(until_ns)` advances the simulation up to (excluding) an
//! instant and can be called again with a later bound, and `Kernel::schedule_external` queues
//! actions on behalf of a *hosted agent* (there is no separate external-trader account; the target
//! must be an existing agent id). The injection message itself is not written to the event log,
//! so a run with injections cannot be audited from its log alone. Using them for a configured
//! population today means re-implementing the population build of the runner; a host-level
//! stepping API is on the roadmap.
//!
//! # Run directory
//!
//! `events-NNNNN.parquet` (unless the event log is reduced), `trades.parquet`,
//! `market_samples.parquet`, `final_balances.parquet`, `balance_violations.jsonl`, optional
//! `l1_changes.parquet` and `depth_samples.parquet`, any file the agents add, and
//! `manifest.json` (written last; it carries the log hash, the economic hash, the resolved
//! configuration and provenance such as the git revision the binary was built from).

#![warn(missing_docs)]

pub mod aggtrades;
#[cfg(feature = "cli")]
pub mod cli;
pub mod dump_agents;
pub mod economic_hash;
pub mod ext;
pub mod factory;
mod json_compat;
mod outputs;
pub mod registry;
pub mod runner;
mod tap;

pub use ext::{find_ext_path, load_ext, Ext, ExtBehaviour, ExtBuildCtx, ExtBuilt, ExtDiag, ExtFactory, ExtRegistry};
pub use factory::{default_factory, factory_with, AgentFactory, BuildEnv};
/// Re-exported so that crates with custom agent types need no direct `marketlab-config` dependency.
pub use marketlab_config::{parse_duration_ns, CustomAgentTypes, CustomGroupInfo, ResolvedGroup, RunMode};
pub use registry::{AgentBuilder, AgentRegistry, BuildContext, RegistryFactory, Units};
pub use runner::{run_simulation, EventLogMode, RunOptions};
