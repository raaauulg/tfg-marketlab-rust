//! End-to-end regression: short in-process runs must reproduce exact `log_hash`, `economic_hash` and
//! `event_count` constants. The constants were produced by an independently validated build of the
//! simulator; any change in them means the simulation behaviour changed.
//!
//! The runs execute from the repository root (config paths are relative to the working directory).
//! The tests run in one process, so each of them takes the same lock and sets the working directory itself.

use marketlab_host::ext::{load_ext, ExtFactory, ExtRegistry};
use marketlab_host::{factory_with, run_simulation, AgentFactory, AgentRegistry, EventLogMode, RunOptions};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static CWD_LOCK: Mutex<()> = Mutex::new(());

struct Expected {
    log_hash: &'static str,
    economic_hash: &'static str,
    event_count: u64,
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}

fn options(config: &str, secs: i64, seed: u64, out: &Path, replay_dir: Option<&str>) -> RunOptions {
    RunOptions {
        config: PathBuf::from(config),
        mode: marketlab_config::RunMode::Fast,
        duration_ns: secs * 1_000_000_000,
        seed,
        out_dir: out.to_path_buf(),
        speed: 1.0,
        l1_change_log: false,
        depth_samples: false,
        depth_samples_max_ticks: 500,
        replay_dir: replay_dir.map(PathBuf::from),
        event_log: EventLogMode::HashOnly,
    }
}

fn out_dir(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn check(dir: &Path, want: &Expected) {
    let m: Value = serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(m["log_hash"], want.log_hash, "log_hash");
    assert_eq!(m["economic_hash"], want.economic_hash, "economic_hash");
    assert_eq!(m["event_count"], want.event_count, "event_count");
}

/// Runs `config` from the repository root with the given factory.
fn run(opts: &RunOptions, factory: &mut dyn AgentFactory) -> PathBuf {
    run_simulation(opts, factory).expect("simulation run")
}

#[test]
fn default_config_5s_seed_1() {
    let _g = CWD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::env::set_current_dir(repo_root()).unwrap();
    let out = out_dir("regression-default");
    let mut factory = factory_with(AgentRegistry::new());
    let dir = run(&options("configs/sim/default.yaml", 5, 1, &out, None), factory.as_mut());
    check(
        &dir,
        &Expected {
            log_hash: "8ad92ae9b1b09cea91b4587c6d5615a3fead644c47cb647c866fd03b4225a407",
            economic_hash: "f52b345120a82f39fbb86a9c907c0a9a1933c4ead0bc2c820c40e909bc79caca",
            event_count: 25121,
        },
    );
}

#[test]
fn reference_model_with_synthetic_perp_2s_seed_1() {
    let _g = CWD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::env::set_current_dir(repo_root()).unwrap();
    let out = out_dir("regression-c99h1");
    let config = "configs/c99h1/c99h1.yaml";
    let mut behaviours = ExtRegistry::new();
    marketlab_c99h1::register(&mut behaviours).unwrap();
    let ext = load_ext(Path::new("configs/c99h1/c99h1.yaml.ext.yaml")).unwrap();
    let mut factory: Box<dyn AgentFactory> =
        Box::new(ExtFactory::new(factory_with(AgentRegistry::new()), ext, behaviours).unwrap());
    let dir = run(
        &options(config, 2, 1, &out, Some("data/synthetic-perp")),
        factory.as_mut(),
    );
    check(
        &dir,
        &Expected {
            log_hash: "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7",
            economic_hash: "31ca2f2a3b5e40b5536099fc8743a7987d4d106adad432a4847cdb7d1220a5ec",
            event_count: 127754,
        },
    );
}
