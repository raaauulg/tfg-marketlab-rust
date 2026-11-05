//! Single-symbol price-time matching engine: limit, market, stop and stop-limit orders, IOC/FOK,
//! post-only, self-trade prevention and amend.

pub mod book;
#[allow(clippy::module_inception)] // the type-bearing module keeps the name of its layer
pub mod engine;

pub use book::OrderBook;
pub use engine::{MatchingEngine, NoHook, TriggerHook};
