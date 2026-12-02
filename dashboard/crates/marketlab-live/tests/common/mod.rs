//! Helpers shared by the integration tests.
#![allow(dead_code)]

use marketlab_live::reference::Expected;
use marketlab_live::{BuildDeps, ProbeMode, TapMode, World, WorldSpec};
use std::path::{Path, PathBuf};

pub const MS: i64 = 1_000_000;
pub const SECOND: i64 = 1_000_000_000;

/// Root of the simulator repository (this crate lives in `<root>/dashboard/crates/marketlab-live`).
pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repository root")
}

/// Build options that only keep the hashes.
pub fn hashes_only() -> BuildDeps {
    BuildDeps {
        tap: TapMode::Hashes,
        ..BuildDeps::default()
    }
}

/// `spec` with probes on.
pub fn with_probes(mut spec: WorldSpec) -> WorldSpec {
    spec.probe = ProbeMode::On;
    spec
}

/// Builds the world of `spec` and runs it to its horizon in one step.
pub fn run_whole(spec: &WorldSpec, deps: &BuildDeps) -> World {
    let mut world = World::build(spec, deps).expect("build");
    world.step_until(spec.duration_ns);
    assert!(world.finished());
    world
}

/// Advances `world` to `until_ns` in steps of `step_ns`, draining the observer at every boundary.
pub fn run_in_steps(world: &mut World, until_ns: i64, step_ns: i64) {
    while world.now() < until_ns.min(world.horizon()) {
        let next = (world.now() + step_ns).min(until_ns);
        world.step_until(next);
        world.drain();
    }
}

/// Checks the three pinned values of a reference at the horizon.
pub fn assert_reference(world: &World, want: &Expected) {
    assert!(world.finished(), "the reference values hold at the horizon");
    assert_eq!(world.event_count(), want.event_count, "event_count");
    assert_eq!(world.log_hash(), want.log_hash, "log_hash");
    assert_eq!(
        world.economic_hash().expect("economic hash"),
        want.economic_hash,
        "economic_hash"
    );
}

pub fn hex(digest: [u8; 32]) -> String {
    digest.iter().map(|b| format!("{b:02x}")).collect()
}
