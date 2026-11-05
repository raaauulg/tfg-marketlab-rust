//! Typed reader of the MarketLab simulation configs (YAML), with strict validation and exact
//! decimal conversions.
//!
//! Unknown keys, retired keys and forbidden combinations are rejected with a path-qualified
//! message, numbers are read as exact decimals, and the physical parameters written in
//! notionals, basis points and durations are converted exactly to lots, ticks, balance units and
//! nanoseconds by [`resolve()`](fn@resolve). The reader reproduces the validation and the manifest dump of the
//! reference Python prototype.
//!
//! Main entry points: [`Config::from_yaml`], [`Config::load_symbol`], [`start_price`],
//! [`resolve()`](fn@resolve) and [`dump_manifest_config`].
//!
//! # Where it sits
//! This crate depends on no other MarketLab crate. The host crate loads a configuration with
//! [`Config::from_yaml`], builds the [`SymbolConfig`] of the traded symbol, turns the start price
//! into ticks with [`start_price`] and converts every parameter with [`resolve()`](fn@resolve); the agent crates
//! then receive the [`Resolved`] values (lots, ticks, balance units, nanoseconds) and never see a
//! decimal. Custom agent types plug in through [`CustomAgentTypes`].
//!
//! # Example
//! Exact decimals and durations:
//!
//! ```
//! use marketlab_config::{parse_duration_ns, Decimal};
//!
//! assert_eq!(parse_duration_ns("1.5s").unwrap(), 1_500_000_000);
//! let tick = Decimal::parse("0.01").unwrap();
//! assert_eq!(tick.to_canonical_string(), "0.01");
//! ```
//!
//! Loading and resolving a configuration (needs the files of the repository, hence `no_run`):
//!
//! ```no_run
//! use marketlab_config::{resolve, start_price, Config};
//! use std::path::Path;
//!
//! let cfg = Config::from_yaml(Path::new("configs/sim/default.yaml"))?;
//! let symbol = cfg.load_symbol()?;
//! let start = start_price(&cfg, &symbol)?;
//! let resolved = resolve(&cfg, &symbol, start.ticks)?;
//! println!("{} groups, start price {} ticks", resolved.groups.len(), start.ticks);
//! # Ok::<(), anyhow::Error>(())
//! ```

#![warn(missing_docs)]

pub mod clock;
pub mod config;
pub mod custom;
pub mod decimal;
pub mod group;
pub mod model;
pub mod reference;
pub mod resolve;
pub mod symbol;
pub mod yamlx;

pub use clock::parse_duration_ns;
pub use config::{dump_manifest_config, Config};
pub use custom::{CustomAgentTypes, CustomGroupInfo, CustomParams};
pub use decimal::{Decimal, Ratio};
pub use group::*;
pub use model::*;
pub use resolve::{
    load_quantile_grid, resolve, start_price, Dist, Resolved, ResolvedGroup, ResolvedParams, StartPrice,
};
pub use symbol::SymbolConfig;
