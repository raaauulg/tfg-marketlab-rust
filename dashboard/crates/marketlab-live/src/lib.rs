//! Host-level stepping API of MarketLab.
//!
//! The simulator's host runs a configuration from start to finish and writes a run directory; the
//! pieces that turn a configuration into a ready kernel are private to its runner. This crate repeats
//! those pieces outside the host, with the same public calls in the same order, and wraps the result in
//! a [`World`] that a front end can drive:
//!
//! * build a world from a [`WorldSpec`] (configuration, sidecar, seed, horizon, tape, seats, probes);
//! * advance it to an instant with [`World::step_until`], in slices of any size;
//! * observe it from outside the kernel: the order book and the accounts at every step boundary, and a
//!   queue of trades, level changes, reference prints, order flow and rejections ([`tap`]);
//! * read its identity while it runs: event-log hash, event count, economic hash and a digest of the
//!   trade tape;
//! * measure and control the agents through transparent probes ([`probe`]);
//! * inject orders on behalf of a seat ([`seat`]) and fork the world for a counterfactual;
//! * change the parameters of the model before the world is built ([`params`]);
//! * withdraw the liquidity of a fraction of the market makers for a while ([`withdrawal`]);
//! * name the model of a world: its agent types, behaviours, parameters, presets and reference runs
//!   ([`model`]).
//!
//! Nothing in the simulator crates is modified. A pure world (no seats, no injected action) reproduces
//! the simulator's run of the same configuration, seed and duration bit for bit: same `log_hash`, same
//! `economic_hash`, same number of events, with or without probes. The [`mod@reference`] module names the
//! runs this is checked against.
//!
//! ```no_run
//! use marketlab_live::{reference, BuildDeps, World};
//! use std::path::Path;
//!
//! # fn main() -> anyhow::Result<()> {
//! let run = reference::synthetic_2s(Path::new("/path/to/the/simulator/repository"));
//! let mut world = World::build(&run.spec, &BuildDeps::default())?;
//! while !world.finished() {
//!     world.step_until(world.now() + 100_000_000);
//!     let batch = world.drain();
//!     println!("t = {} ns: {} trades, {} level changes", world.now(), batch.trades.len(), batch.deltas.len());
//! }
//! assert_eq!(world.log_hash(), run.expected.log_hash);
//! assert_eq!(world.economic_hash()?, run.expected.economic_hash);
//! # Ok(())
//! # }
//! ```

#![warn(missing_docs)]

pub mod build;
pub mod config;
pub mod econ;
pub mod model;
pub mod params;
pub mod probe;
pub mod reference;
pub mod seat;
pub mod spec;
pub mod tap;
pub mod tape;
pub mod withdrawal;
pub mod world;

pub use build::{BuildDeps, GroupInfo, LogMode, WorldMeta};
pub use model::{Model, PresetDef, PresetInputs, ReferenceRoots, DEFAULT_MODEL};
pub use probe::{
    HoldState, LatencyHist, Probe, ProbeFactory, ProbeStats, WithdrawalStats, CMD_FREEZE, CMD_RESUME, CMD_RETIRE,
    CONTROL_PREFIX,
};
pub use seat::{ActionRecord, InjectAck, SeatOrder, SeatOrderKind, WorldAction};
pub use spec::{Overrides, PerpShock, ProbeMode, SeatSpec, TapeTransform, WorldSpec};
pub use tap::{merge_deltas, FlowCounts, LevelDelta, RefPrint, RejectEv, TapBatch, TapMode, TapTotals, Touch, TradeEv};
pub use tape::{TapeCache, DEFAULT_CACHE_BYTES};
pub use withdrawal::Withdrawal;
pub use world::{AgentBalances, World};
