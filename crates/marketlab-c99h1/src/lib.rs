#![warn(missing_docs)]
//! Behaviours of the C99H1 reference model, plugged into the host's behaviour sidecar.
//!
//! C99H1 is a population of heterogeneous agents calibrated to reproduce the microstructure of a
//! perpetual-futures-driven spot market. Its building blocks are the built-in agent types of the
//! `marketlab-agents*` crates plus four *behaviours* defined here. A behaviour does not add an agent
//! type: it replaces or wraps the strategy of the agents of an existing population group, which keeps
//! its hosting (agent ids, latency profile, balances, fees, reference feed) from the main
//! configuration.
//!
//! | behaviour | module | what it does |
//! |---|---|---|
//! | `relocating_mm` | [`relocating_mm`] | a market maker that keeps a one-tick-wide bid/ask pair and relocates it when its fair value moves far enough |
//! | `stale_cancel` | [`stale_cancel`] | wraps a strategy and cancels or re-pegs its resting orders that have become stale |
//! | `reactive_splitter` | [`reactive_splitter`] | a taker that reacts to the reference feed and splits a parent order into children spaced by tape events |
//! | `tape_follower` | [`tape_follower`] | a taker that reacts to the public trade tape with a same-side market order |
//!
//! # Assigning behaviours to groups
//!
//! Behaviours are assigned in a *sidecar* file next to the configuration (`<config>.ext.yaml`, or the
//! file named by `$MARKETLAB_EXT`) with `schema: marketlab-behaviours/1`. Each key under `groups` is
//! the name of a population group of the main configuration; its value names the behaviour and its
//! parameters:
//!
//! ```yaml
//! schema: marketlab-behaviours/1
//! groups:
//!   mm:  {behaviour: relocating_mm, D_ticks_median: 300, D_sigma: 0.3, quote_notional: 20000,
//!         anchor_mode: midema, gain_fast: 0.77, gain_long: 0.93, gain_half_life_ms: 1200,
//!         gain_long2: 0.97, gain2_half_life_ms: 300000, mid_half_life_ms: 300000}
//!   zi:  {behaviour: stale_cancel, cancel_band_ticks: [3, 10], left_behind_ticks: 3}
//!   rs:  {behaviour: reactive_splitter, theta_bps: 0.1, abort_bps: 0.5, child_spacing: events}
//! ```
//!
//! The full reference sidecar is `configs/c99h1/c99h1.yaml.ext.yaml` in the repository. The sidecar is
//! recorded in the run manifest (`extensions`), together with the per-group counters
//! (`extension_diagnostics`).
//!
//! # Registration
//!
//! [`register`](fn@register) adds the four behaviours to an [`marketlab_host::ExtRegistry`], which the command line
//! of `marketlab-cli` does at start-up:
//!
//! ```
//! let mut behaviours = marketlab_host::ExtRegistry::new();
//! marketlab_c99h1::register(&mut behaviours).unwrap();
//! assert_eq!(
//!     behaviours.names(),
//!     ["relocating_mm", "stale_cancel", "reactive_splitter", "tape_follower"]
//! );
//! ```
//!
//! Each behaviour is an `AgentLogic + Clone` that draws only through [`marketlab_agents::Draws`] and
//! exposes a [`DiagHandle`] (or a handle of its own) with the counters it reports to the manifest.

pub mod diag;
mod num;
pub mod reactive_splitter;
pub mod register;
pub mod relocating_mm;
pub mod stale_cancel;
pub mod tape_follower;

pub use diag::{sum_group, DiagHandle};
pub use reactive_splitter::{GroupInputs, ReactiveSplitter, RsParams};
pub use register::register;
pub use relocating_mm::{RelocatingMm, RelocatingMmHandle, RelocatingMmParams};
pub use stale_cancel::{DynInner, StaleCancel, StaleParams};
pub use tape_follower::{TapeFollower, TfParams};
