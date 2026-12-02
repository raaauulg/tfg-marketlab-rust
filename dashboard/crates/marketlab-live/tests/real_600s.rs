//! Test 11: the 600 s window of real perpetual data (research 1.0 configuration of 26 September 2026,
//! 00 UTC, seed 101), with probes on and stepped in quanta of 100 ms.
//!
//! It takes tens of seconds and needs inputs that are not part of the repository, so it is ignored by
//! default. Their locations come from three environment variables (see
//! `marketlab_live::reference::RealWindowPaths::from_env`). Run it with:
//!
//! ```text
//! MARKETLAB_LIVE_REF_CONFIG=<dir>/cfg_20260926T00Z.yaml MARKETLAB_LIVE_REF_BASE_DIR=<dir> \
//! MARKETLAB_LIVE_REF_REPLAY_DIR=<dir> \
//! cargo test --release -p marketlab-live --test real_600s -- --ignored --nocapture
//! ```
//!
//! When a variable is unset or an input is missing the test prints what is missing and passes without
//! checking anything.

mod common;

use common::*;
use marketlab_live::reference::{self, RealWindowPaths};
use marketlab_live::{BuildDeps, World};

#[test]
#[ignore = "takes tens of seconds and needs the real 600 s inputs; run with --ignored"]
fn replica_with_probes_reproduces_the_real_window_600s() {
    let paths = RealWindowPaths::from_env();
    if let Some(missing) = paths.missing() {
        eprintln!("SKIPPED: the 600 s reference needs inputs that are not here: {missing}");
        return;
    }
    let run = reference::real_600s(&paths);
    let began = std::time::Instant::now();
    let mut world = World::build(&with_probes(run.spec.clone()), &BuildDeps::default()).expect("build");
    let built_s = began.elapsed().as_secs_f64();
    let (mut steps, mut trades, mut deltas) = (0u64, 0u64, 0u64);
    while !world.finished() {
        world.step_until(world.now() + 100 * MS);
        let batch = world.drain();
        trades += batch.trades.len() as u64;
        deltas += batch.deltas.len() as u64;
        steps += 1;
    }
    let wall_s = began.elapsed().as_secs_f64();
    eprintln!(
        "600 s window: built in {built_s:.2} s, {steps} steps, {} events, {trades} trades, {deltas} level changes, \
         {wall_s:.1} s of wall time ({:.1}x real time)",
        world.event_count(),
        600.0 / (wall_s - built_s)
    );
    eprintln!("log_hash      {}", world.log_hash());
    eprintln!("economic_hash {}", world.economic_hash().unwrap());
    assert_eq!(steps, 6_000);
    assert_reference(&world, &run.expected);
}
