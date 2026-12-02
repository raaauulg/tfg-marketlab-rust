//! R3 bridge for the ranking-crossover study.
//!
//! A custom agent type, `XoverBridge`, registered from outside the v1.0/v1.1 crates (no change to
//! the engine, the kernel or any built-in agent). It has two modes:
//!
//! * `relay`: on a fixed timer grid it sends an observation (book without own orders, public
//!   trades, perp prints, own order reports, position) to an external controller over a Unix
//!   socket and **blocks** until the controller answers with actions. The kernel is single
//!   threaded, so the whole simulation advances in lock-step with the controller (see
//!   `docs/fase2/PROTOCOL.md`). Any process that speaks the protocol can drive it: the Python
//!   environment of this repo, a test script or a dashboard server.
//! * `observe`: same timers and subscriptions, no socket, no orders. With `record: full` it
//!   writes the market tape (book diffs on a 100 ms grid, trades, perp prints) that the replay
//!   environments read: this is the R3-shadow run.
//!
//! Both modes record a light tape (best bid/ask and quantities every 100 ms) and write
//! `xover_bridge.json` (own fills, counters, protocol statistics).
pub mod bridge;
pub mod protocol;
pub mod tape;

use anyhow::Result;
use marketlab_host::AgentRegistry;

pub fn register(registry: &mut AgentRegistry) -> Result<()> {
    registry.register(bridge::TYPE_NAME, Box::new(bridge::BridgeBuilder::default()))?;
    Ok(())
}
