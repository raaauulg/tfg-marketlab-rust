//! Shared building blocks of the built-in agents.
//!
//! The module is organised by responsibility; every public item is re-exported here so that
//! callers (including other agent crates) can use the flat `marketlab_agents::common::*` paths.
//!
//! | submodule | contents |
//! |---|---|
//! | `rng` | the [`Draws`] interface, the real stream ([`Rng`]), the scripted source ([`ScriptedRng`]) and [`AgentRng`] |
//! | `num` | floor / ceiling division, half-even rounding and the exactly rounded [`fsum`] |
//! | `sizing` | size distributions, inventory headroom, minimum notional and notional-to-lots conversion |
//! | `actions` | the per-agent [`Consts`] and the builders of kernel actions |
//! | `files` | SHA-256 checked reading of referenced data files |
//! | `intensity` | intensity-coupling files and the shared wake-up delay |
//! | `metaorder` | metaorder (parent order split into children) flow and the observation counters |
//! | `books` | the two own-order bookkeeping variants ([`OrderBookA`], [`InflightB`]) |
//!
//! Integer division follows floor semantics and roundings to an integer use
//! `f64::round_ties_even` (half to even), matching the reference implementation.

mod actions;
mod books;
mod files;
mod intensity;
mod metaorder;
mod num;
mod rng;
mod sizing;

pub use actions::{push, submit, timer, Consts};
pub use books::{InflightB, OrderBookA};
pub use intensity::{wakeup_delay, Intensity};
pub use metaorder::{
    load_aggressor_grid, MetaDiag, MetaDiagHandle, MetaFlow, MetaParams, TargetDiag, TargetDiagHandle,
};
pub use num::{ceil_div, floor_div, fsum, round_i64};
pub use rng::{draw_side, std_normal, u01, AgentRng, Draws, Rng, RngCall, ScriptedRng};
pub use sizing::{
    base_fee_units, clip_size, draw_base_size, draw_grid_value, exp_delay_ns, headroom_lots, lots_for,
    min_sendable_lots, sample,
};

#[cfg(test)]
mod tests;
