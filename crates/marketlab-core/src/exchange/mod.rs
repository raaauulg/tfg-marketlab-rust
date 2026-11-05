//! Simulated spot exchange: accounts, locks, fees and STP accounting on top of the engine.

pub mod accounts;
#[allow(clippy::module_inception)] // the type-bearing module keeps the name of its layer
pub mod exchange;
pub mod fees;

pub use accounts::{AccountBook, AccountError};
pub use exchange::{SimulatedExchange, SymbolParams};
pub use fees::{compute_fee, FeeSchedule};
