//! Deterministic matching engine, exchange and discrete-event kernel of MarketLab, a market
//! microstructure laboratory.
//!
//! The crate simulates a Binance-spot-like exchange for a single symbol and hosts trading agents
//! on top of it. It contains no agent models, configuration parsing or command-line code: those
//! live in the other crates of the workspace and use this one as their foundation.
//!
//! # Architecture
//! The layers depend only on the ones before them:
//!
//! 1. [`types`]: orders, trades, execution reports, L1/L2 market-data values.
//! 2. [`engine`]: the price-time order book and the matching engine (limit, market, stop and
//!    stop-limit orders, IOC/FOK, post-only, self-trade prevention, amend, stop cascades).
//! 3. [`exchange`]: the simulated exchange around one engine: per-agent accounts and locks,
//!    maker/taker fees, order validation and balance checks.
//! 4. [`kernel`]: the discrete-event kernel: an event queue ordered by `(time, seq)`, per-agent
//!    network latency, market-data subscriptions with L1 conflation and L2 windows, fan-out of
//!    market data and reports, and the event log with its SHA-256 hash.
//! 5. [`rng`]: independent, order-insensitive random streams per entity, derived from a global
//!    seed.
//!
//! [`replay`] re-executes recorded exchange traces to check the engine against the reference
//! prototype, [`fxhash`] is the fast hasher used for integer-keyed maps and [`prof`] holds the
//! optional profiling counters (`prof` feature).
//!
//! # Units and determinism
//! Prices are integer ticks, quantities are integer lots and times are integer nanoseconds: no
//! floating-point value is stored in the engine, the exchange, the kernel state, the event log or
//! the accounts. Random numbers are drawn only from the streams of [`rng`], and the kernel never
//! reads the wall clock, so the same configuration and seed give the same event-log hash, bit for
//! bit, on the same platform and dependency versions.
//!
//! # Hosting agents and driving the simulation
//! Agents implement [`kernel::AgentLogic`] and are hosted with [`kernel::Kernel::host`]. The
//! kernel can be advanced in slices with [`kernel::Kernel::run`] and fed with external orders
//! with [`kernel::Kernel::schedule_external`]; this is how an interactive front end drives it.
//! The [`kernel`] module docs contain a complete runnable example.
//!
//! # Example
//! Submitting two crossing orders directly to the matching engine:
//!
//! ```
//! use marketlab_core::engine::MatchingEngine;
//! use marketlab_core::types::*;
//!
//! let spec = SymbolSpec { symbol: "BTCUSDT".into(), price_tick: 1, lot_step: 1, min_notional: 0 };
//! let mut engine = MatchingEngine::new(spec);
//! let order = |id: i64, side: Side, price: i64| Order {
//!     order_id: id,
//!     client_order_id: format!("c{id}").into(),
//!     agent_id: id,
//!     symbol: "BTCUSDT".into(),
//!     side,
//!     otype: OrderType::Limit,
//!     quantity: 10,
//!     created_ns: 0,
//!     price: Some(price),
//!     stop_price: None,
//!     time_in_force: Some(TimeInForce::Gtc),
//!     post_only: false,
//!     stp_mode: StpMode::None,
//!     accepted_ns: None,
//!     replaces_order_id: None,
//! };
//! let rest = engine.submit_plain(order(1, Side::Sell, 100), None, None);
//! assert!(rest.trades.is_empty());
//! let hit = engine.submit_plain(order(2, Side::Buy, 100), None, None);
//! assert_eq!(hit.trades.len(), 1);
//! assert_eq!(hit.trades[0].price, 100);
//! ```
#![warn(missing_docs)]

pub mod engine;
pub mod exchange;
#[doc(hidden)]
pub mod fxhash;
pub mod kernel;
#[doc(hidden)]
pub mod prof;
pub mod replay;
pub mod rng;
pub mod types;

/// Version of this crate.
pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
