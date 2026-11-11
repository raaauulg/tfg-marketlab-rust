//! Agent types of MarketLab 1.1 (EXPERIMENTAL, not validated; see docs/MODEL-CARD-v1.1.md), registered outside the
//! core (no engine change):
//!
//! * `V11HftArb`: the latency-arbitrage takers that make up the v1.1 model (v1.0 population + 10 of them);
//! * `V11Control` (control strategies) and `V11Probe` (own-order probes): measurement agents used to evaluate it;
//! * `V11InfTaker` and `V11FarLp`: mechanisms of rejected v1.1 candidates, kept for reproducibility, unused by the
//!   v1.1 configurations.
//!
//! Without any of these groups in the configuration, the binary reproduces MarketLab 1.0 bit for bit.

// The agent code is kept as it was frozen for v1.1 (only formatting, comments and imports changed); these lints are
// allowed rather than fixed so that the logic stays the evaluated one.
#![allow(clippy::clone_on_copy, clippy::needless_late_init, clippy::collapsible_match)]

pub mod control;
pub mod farlp;
pub mod hftarb;
pub mod inftaker;
pub mod probe;

use anyhow::Result;
use marketlab_host::AgentRegistry;

/// Registers the five agent types of this crate in `registry`.
pub fn register(registry: &mut AgentRegistry) -> Result<()> {
    registry.register(control::TYPE_NAME, Box::new(control::ControlBuilder::default()))?;
    registry.register(probe::TYPE_NAME, Box::new(probe::ProbeBuilder::default()))?;
    registry.register(hftarb::TYPE_NAME, Box::new(hftarb::HftArbBuilder::default()))?;
    registry.register(inftaker::TYPE_NAME, Box::new(inftaker::InfTakerBuilder::default()))?;
    registry.register(farlp::TYPE_NAME, Box::new(farlp::FarLpBuilder::default()))?;
    Ok(())
}
