//! The reference runs a build of this crate is checked against: worlds whose event-log hash, economic
//! hash and event count at the horizon are pinned by the simulator.
//!
//! Two of them only need files of the simulator repository. The third is a 600 s window of real
//! perpetual data that is not part of the repository; it is checked only where its inputs exist.

use crate::spec::WorldSpec;
use std::path::{Path, PathBuf};

/// The pinned outcome of a reference run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Expected {
    /// Lower-case hex SHA-256 of the event log.
    pub log_hash: &'static str,
    /// Lower-case hex economic hash.
    pub economic_hash: &'static str,
    /// Number of events logged.
    pub event_count: u64,
}

/// A reference run: a pure world and its pinned outcome.
#[derive(Clone, Debug)]
pub struct Reference {
    /// Short name of the run.
    pub name: &'static str,
    /// The pure world (no seats, no probes, the tape as loaded).
    pub spec: WorldSpec,
    /// What the simulator produces for it.
    pub expected: Expected,
}

const SECOND_NS: i64 = 1_000_000_000;

/// The reference model on the bundled synthetic perpetual, 2 s, seed 1
/// (`crates/marketlab-cli/tests/regression.rs:81-104` of the simulator).
pub fn synthetic_2s(repo_root: &Path) -> Reference {
    let mut spec = WorldSpec::new("configs/c99h1/c99h1.yaml", 1, 2 * SECOND_NS);
    spec.base_sidecar = Some("configs/c99h1/c99h1.yaml.ext.yaml".into());
    spec.base_dir = Some(repo_root.to_path_buf());
    spec.replay_dir = Some("data/synthetic-perp".into());
    Reference {
        name: "c99h1-synthetic-2s-seed1",
        spec,
        expected: Expected {
            log_hash: "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7",
            economic_hash: "31ca2f2a3b5e40b5536099fc8743a7987d4d106adad432a4847cdb7d1220a5ec",
            event_count: 127_754,
        },
    }
}

/// The default configuration, 5 s, seed 1 (`crates/marketlab-cli/tests/regression.rs:64-79` of the
/// simulator): no sidecar and no replayed perpetual.
pub fn default_5s(repo_root: &Path) -> Reference {
    let mut spec = WorldSpec::new("configs/sim/default.yaml", 1, 5 * SECOND_NS);
    spec.base_dir = Some(repo_root.to_path_buf());
    Reference {
        name: "default-5s-seed1",
        spec,
        expected: Expected {
            log_hash: "8ad92ae9b1b09cea91b4587c6d5615a3fead644c47cb647c866fd03b4225a407",
            economic_hash: "f52b345120a82f39fbb86a9c907c0a9a1933c4ead0bc2c820c40e909bc79caca",
            event_count: 25_121,
        },
    }
}

/// The experimental model 1.1 (`experimental/v11/v11.yaml`: the reference model plus ten latency-arbitrage
/// takers) on the bundled synthetic perpetual, 90 s, seed 1 (`crates/marketlab-v11/tests/regression.rs:71-79`
/// of the simulator).
pub fn v11_synthetic_90s(repo_root: &Path) -> Reference {
    let mut spec = WorldSpec::new("experimental/v11/v11.yaml", 1, 90 * SECOND_NS);
    spec.model = "v11";
    spec.base_sidecar = Some("experimental/v11/v11.yaml.ext.yaml".into());
    spec.base_dir = Some(repo_root.to_path_buf());
    spec.replay_dir = Some("data/synthetic-perp".into());
    Reference {
        name: "v11-synthetic-90s-seed1",
        spec,
        expected: Expected {
            log_hash: "0aec0f0cb5773f941cc847748466d3764bd1fc2df26470ce41e295137c19dcc9",
            economic_hash: "1079a81f46e80234b6f8b31ad921d616ec2a06efb188185061153b51b87c920f",
            event_count: 8_520_607,
        },
    }
}

/// Where the inputs of the 600 s real window live: none of them is part of the simulator repository.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RealWindowPaths {
    /// The research 1.0 configuration of the window (its sidecar is `<config>.ext.yaml`).
    pub config: PathBuf,
    /// Directory the relative paths of that configuration refer to.
    pub base_dir: PathBuf,
    /// Directory with the perpetual zips of that configuration.
    pub replay_dir: PathBuf,
}

/// Environment variable naming [`RealWindowPaths::config`].
pub const REAL_CONFIG_ENV: &str = "MARKETLAB_LIVE_REF_CONFIG";
/// Environment variable naming [`RealWindowPaths::base_dir`].
pub const REAL_BASE_DIR_ENV: &str = "MARKETLAB_LIVE_REF_BASE_DIR";
/// Environment variable naming [`RealWindowPaths::replay_dir`].
pub const REAL_REPLAY_DIR_ENV: &str = "MARKETLAB_LIVE_REF_REPLAY_DIR";

impl RealWindowPaths {
    /// The locations named by the three environment variables [`REAL_CONFIG_ENV`],
    /// [`REAL_BASE_DIR_ENV`] and [`REAL_REPLAY_DIR_ENV`]. There are no defaults: a variable that is
    /// unset or empty leaves its path empty, and [`RealWindowPaths::missing`] then names the variable,
    /// so whoever needs the window (a test, `verify`) skips it with that message. A server builds the
    /// paths from its own configuration instead.
    pub fn from_env() -> Self {
        let pick = |var: &str| {
            std::env::var_os(var)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_default()
        };
        RealWindowPaths {
            config: pick(REAL_CONFIG_ENV),
            base_dir: pick(REAL_BASE_DIR_ENV),
            replay_dir: pick(REAL_REPLAY_DIR_ENV),
        }
    }

    /// The sidecar of the configuration.
    pub fn sidecar(&self) -> PathBuf {
        let mut s = self.config.as_os_str().to_owned();
        s.push(".ext.yaml");
        PathBuf::from(s)
    }

    /// What is missing, if anything: the configuration, its sidecar, the base directory or the replay
    /// directory. `None` means the reference can be run.
    pub fn missing(&self) -> Option<String> {
        let unset = [
            (REAL_CONFIG_ENV, &self.config),
            (REAL_BASE_DIR_ENV, &self.base_dir),
            (REAL_REPLAY_DIR_ENV, &self.replay_dir),
        ];
        let unset: Vec<&str> = unset
            .iter()
            .filter(|(_, p)| p.as_os_str().is_empty())
            .map(|(var, _)| *var)
            .collect();
        if !unset.is_empty() {
            return Some(format!(
                "the location of the real window is not configured (set {})",
                unset.join(", ")
            ));
        }
        let sidecar = self.sidecar();
        let files = [("configuration", &self.config), ("sidecar", &sidecar)];
        let dirs = [
            ("base directory", &self.base_dir),
            ("replay directory", &self.replay_dir),
        ];
        for (what, p) in files {
            if !p.is_file() {
                return Some(format!("{what} {} not found", p.display()));
            }
        }
        for (what, p) in dirs {
            if !p.is_dir() {
                return Some(format!("{what} {} not found", p.display()));
            }
        }
        None
    }
}

/// The research 1.0 configuration of the window of 26 September 2026, 00 UTC, seed 101, 600 s (the 1.0
/// regression recorded in `release/v1.1/BUILD.txt` of the simulator, lines 31-34).
pub fn real_600s(paths: &RealWindowPaths) -> Reference {
    let mut spec = WorldSpec::new(paths.config.clone(), 101, 600 * SECOND_NS);
    spec.base_sidecar = Some(paths.sidecar());
    spec.base_dir = Some(paths.base_dir.clone());
    spec.replay_dir = Some(paths.replay_dir.clone());
    Reference {
        name: "c99h1-20260926T00Z-600s-seed101",
        spec,
        expected: Expected {
            log_hash: "083b9541d0be8007f24f7f70bca745b876ce1699e7c9dca8553dd8f5cc4ac3ae",
            economic_hash: "d3204e8b6f2f6dbbae6fe4aec024ef22d1184698021439b22db4d891136bc736",
            event_count: 26_289_402,
        },
    }
}
