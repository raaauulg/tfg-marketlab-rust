//! Checks against the simulator's own runner (`run_simulation`), run in process:
//!
//! * the probes are neutral independently of this crate's replica of the runner: the official runner
//!   with [`ProbeFactory`] as the outermost decorator reproduces the pinned values;
//! * the economic hash computed in memory, the event-log hash and the event count of a world equal the
//!   values the official runner writes in its manifest for the same configuration, seed and duration.
//!
//! The official runner reads the paths of a configuration relative to the working directory, so these
//! tests run from the repository root. They share one process: each takes the same lock.

mod common;

use common::*;
use marketlab_host::ext::{load_ext, ExtFactory, ExtRegistry};
use marketlab_host::{factory_with, run_simulation, AgentFactory, AgentRegistry, EventLogMode, RunOptions};
use marketlab_live::reference::{self, Expected};
use marketlab_live::{ProbeFactory, World};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static CWD_LOCK: Mutex<()> = Mutex::new(());

const C99H1: &str = "configs/c99h1/c99h1.yaml";
const C99H1_SIDECAR: &str = "configs/c99h1/c99h1.yaml.ext.yaml";
const DEFAULT: &str = "configs/sim/default.yaml";
const SYNTHETIC_PERP: &str = "data/synthetic-perp";

/// A fresh output directory under the target directory, removed when dropped.
struct OutDir(PathBuf);

impl OutDir {
    fn new(name: &str) -> Self {
        let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        OutDir(d)
    }
}

impl Drop for OutDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn options(config: &str, duration_ns: i64, seed: u64, out: &Path, replay_dir: Option<&str>) -> RunOptions {
    RunOptions {
        config: PathBuf::from(config),
        mode: marketlab_config::RunMode::Fast,
        duration_ns,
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

/// The factory the `marketlab` binary uses for the reference model.
fn c99h1_factory() -> Box<dyn AgentFactory> {
    let mut behaviours = ExtRegistry::new();
    marketlab_c99h1::register(&mut behaviours).unwrap();
    let ext = load_ext(Path::new(C99H1_SIDECAR)).unwrap();
    Box::new(ExtFactory::new(factory_with(AgentRegistry::new()), ext, behaviours).unwrap())
}

fn manifest(run_dir: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(run_dir.join("manifest.json")).unwrap()).unwrap()
}

fn check_manifest(m: &Value, want: &Expected) {
    assert_eq!(m["log_hash"], want.log_hash, "log_hash");
    assert_eq!(m["economic_hash"], want.economic_hash, "economic_hash");
    assert_eq!(m["event_count"], want.event_count, "event_count");
}

/// Test 2: `run_simulation` with `ProbeFactory(ExtFactory(RegistryFactory))` on the reference model.
#[test]
fn official_runner_with_probes_reproduces_the_reference_model_2s() {
    let _g = CWD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::env::set_current_dir(repo_root()).unwrap();
    let out = OutDir::new("official-probes-c99h1");
    let run = reference::synthetic_2s(&repo_root());

    let probes = ProbeFactory::new(c99h1_factory());
    let board = probes.board();
    let mut factory: Box<dyn AgentFactory> = Box::new(probes);
    let opts = options(C99H1, run.spec.duration_ns, run.spec.seed, &out.0, Some(SYNTHETIC_PERP));
    let dir = run_simulation(&opts, factory.as_mut()).expect("simulation run");
    check_manifest(&manifest(&dir), &run.expected);

    let cells = board.handles();
    assert_eq!(cells.len(), 365, "one probe per agent");
    assert!(
        cells.iter().all(|c| c.stats().callbacks > 0),
        "every probe forwarded callbacks"
    );
    let submits: u64 = cells.iter().map(|c| c.stats().submits).sum();
    let measured: u64 = cells.iter().map(|c| c.stats().inbound.n).sum();
    assert!(submits > 0 && measured > 0 && measured <= submits);
}

/// Test 2, second configuration: the default configuration has no sidecar, so the probes decorate the
/// registry factory directly.
#[test]
fn official_runner_with_probes_reproduces_the_default_config_5s() {
    let _g = CWD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::env::set_current_dir(repo_root()).unwrap();
    let out = OutDir::new("official-probes-default");
    let run = reference::default_5s(&repo_root());

    let probes = ProbeFactory::new(factory_with(AgentRegistry::new()));
    let board = probes.board();
    let mut factory: Box<dyn AgentFactory> = Box::new(probes);
    let opts = options(DEFAULT, run.spec.duration_ns, run.spec.seed, &out.0, None);
    let dir = run_simulation(&opts, factory.as_mut()).expect("simulation run");
    check_manifest(&manifest(&dir), &run.expected);
    assert!(!board.is_empty());
}

/// Test 6: for a seed and a duration that are pinned nowhere, the world's in-memory economic hash, its
/// log hash and its event count equal the manifest of the official run.
#[test]
fn in_memory_hashes_equal_the_official_manifest() {
    let _g = CWD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::env::set_current_dir(repo_root()).unwrap();

    // the reference model on the synthetic perpetual, seed 7, 3 s
    let out = OutDir::new("official-econ-c99h1");
    let mut spec = reference::synthetic_2s(&repo_root()).spec;
    (spec.seed, spec.duration_ns) = (7, 3 * SECOND);
    let opts = options(C99H1, spec.duration_ns, spec.seed, &out.0, Some(SYNTHETIC_PERP));
    let m = manifest(&run_simulation(&opts, c99h1_factory().as_mut()).expect("simulation run"));
    let mut world = World::build(&with_probes(spec.clone()), &hashes_only()).unwrap();
    run_in_steps(&mut world, spec.duration_ns, 100 * MS);
    assert_eq!(m["economic_hash"], world.economic_hash().unwrap(), "economic_hash");
    assert_eq!(m["log_hash"], world.log_hash(), "log_hash");
    assert_eq!(m["event_count"], world.event_count(), "event_count");
    assert_ne!(
        m["economic_hash"],
        reference::synthetic_2s(&repo_root()).expected.economic_hash
    );
    assert!(world.tap_totals().unwrap().trades > 0, "the run traded");

    // the default configuration, seed 5, 4 s
    let out = OutDir::new("official-econ-default");
    let mut spec = reference::default_5s(&repo_root()).spec;
    (spec.seed, spec.duration_ns) = (5, 4 * SECOND);
    let opts = options(DEFAULT, spec.duration_ns, spec.seed, &out.0, None);
    let m = manifest(&run_simulation(&opts, factory_with(AgentRegistry::new()).as_mut()).expect("simulation run"));
    let world = run_whole(&spec, &hashes_only());
    assert_eq!(m["economic_hash"], world.economic_hash().unwrap(), "economic_hash");
    assert_eq!(m["log_hash"], world.log_hash(), "log_hash");
    assert_eq!(m["event_count"], world.event_count(), "event_count");
}
