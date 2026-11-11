//! Regression of the MarketLab 1.1 agent types (EXPERIMENTAL, not validated).
//!
//! 1. With the agent types of this crate registered, the v1.0 reference model on the bundled synthetic perpetual
//!    gives exactly the v1.0 hashes of `crates/marketlab-cli/tests/regression.rs`: registering the v1.1 types changes
//!    nothing unless a configuration uses them.
//! 2. The v1.1 configuration (`experimental/v11/v11.yaml` = v1.0 + 10 `V11HftArb` agents) on the same data gives pinned
//!    hashes. 90 simulated seconds, so that the arbitrageurs are past their 60 s warm-up and trade.

use marketlab_host::ext::{load_ext, ExtFactory, ExtRegistry};
use marketlab_host::{factory_with, run_simulation, AgentFactory, AgentRegistry, EventLogMode, RunOptions};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static CWD_LOCK: Mutex<()> = Mutex::new(());

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .expect("repo root")
}

fn run(config: &str, secs: i64, seed: u64, name: &str) -> Value {
    let _g = CWD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::env::set_current_dir(repo_root()).unwrap();
    let out = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&out);
    std::fs::create_dir_all(&out).unwrap();
    let opts = RunOptions {
        config: PathBuf::from(config),
        mode: marketlab_config::RunMode::Fast,
        duration_ns: secs * 1_000_000_000,
        seed,
        out_dir: out,
        speed: 1.0,
        l1_change_log: false,
        depth_samples: false,
        depth_samples_max_ticks: 500,
        replay_dir: Some(PathBuf::from("data/synthetic-perp")),
        event_log: EventLogMode::HashOnly,
    };
    let mut registry = AgentRegistry::new();
    marketlab_v11::register(&mut registry).unwrap();
    let mut behaviours = ExtRegistry::new();
    marketlab_c99h1::register(&mut behaviours).unwrap();
    let ext = load_ext(Path::new(&format!("{config}.ext.yaml"))).unwrap();
    let mut factory: Box<dyn AgentFactory> =
        Box::new(ExtFactory::new(factory_with(registry), ext, behaviours).unwrap());
    let dir = run_simulation(&opts, factory.as_mut()).expect("simulation run");
    serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap()
}

fn check(m: &Value, log_hash: &str, economic_hash: &str, event_count: u64) {
    assert_eq!(m["log_hash"], log_hash, "log_hash");
    assert_eq!(m["economic_hash"], economic_hash, "economic_hash");
    assert_eq!(m["event_count"], event_count, "event_count");
}

#[test]
fn v10_reference_model_unchanged_with_v11_types_registered() {
    let m = run("configs/c99h1/c99h1.yaml", 2, 1, "v11-regression-v10");
    check(
        &m,
        "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7",
        "31ca2f2a3b5e40b5536099fc8743a7987d4d106adad432a4847cdb7d1220a5ec",
        127754,
    );
}

#[test]
fn v11_synthetic_perp_90s_seed_1() {
    let m = run("experimental/v11/v11.yaml", 90, 1, "v11-regression-v11");
    check(
        &m,
        "0aec0f0cb5773f941cc847748466d3764bd1fc2df26470ce41e295137c19dcc9",
        "1079a81f46e80234b6f8b31ad921d616ec2a06efb188185061153b51b87c920f",
        8520607,
    );
}
