//! Identity with the simulator: a pure world reproduces the pinned `log_hash`, `economic_hash` and
//! event count of the simulator's regression runs, with and without probes and however it is sliced.

mod common;

use common::*;
use marketlab_live::{reference, BuildDeps, TapMode, TapeCache, World};
use std::sync::Arc;

/// Test 1: the replica of the runner, without probes, on the reference model with the synthetic
/// perpetual (2 s, seed 1).
#[test]
fn replica_reproduces_the_reference_model_2s() {
    let run = reference::synthetic_2s(&repo_root());
    let world = run_whole(&run.spec, &hashes_only());
    assert_reference(&world, &run.expected);
    assert_eq!(world.meta().n_agents, 365);
    assert_eq!(world.meta().seeded_orders, 120);
    assert!(world.meta().seat_ids.is_empty());
}

/// A world built from a cached base tape is the same world: the second build hits the cache.
#[test]
fn a_cached_tape_builds_the_same_world() {
    let run = reference::synthetic_2s(&repo_root());
    let cache = Arc::new(TapeCache::new());
    let deps = BuildDeps {
        tap: TapMode::Hashes,
        tape_cache: Some(cache.clone()),
        ..BuildDeps::default()
    };
    assert!(cache.is_empty());
    assert_reference(&run_whole(&run.spec, &deps), &run.expected);
    assert_eq!(cache.len(), 1, "the first build loaded the tape");
    assert_reference(&run_whole(&run.spec, &deps), &run.expected);
    assert_eq!(cache.len(), 1, "the second build reused it");
    // another horizon is another tape
    let mut longer = run.spec.clone();
    longer.duration_ns = 3 * SECOND;
    World::build(&longer, &deps).unwrap();
    assert_eq!(cache.len(), 2);
}

/// Test 3: the same world with every agent wrapped in a probe.
#[test]
fn replica_with_probes_reproduces_the_reference_model_2s() {
    let run = reference::synthetic_2s(&repo_root());
    let world = run_whole(&with_probes(run.spec.clone()), &hashes_only());
    assert_reference(&world, &run.expected);

    // the probes did measure: every agent was called, and the inbound latency of a fast group is
    // around its configured median of 200 us
    let n = world.meta().n_agents as i64;
    assert!((0..n).all(|id| world.probe_stats(id).is_some_and(|s| s.callbacks > 0)));
    assert!(world.probe_stats(n).is_none());
    let mm = world.meta().groups.iter().find(|g| g.name == "mm").expect("group mm");
    let mut inbound = marketlab_live::LatencyHist::default();
    for id in mm.first_agent..mm.first_agent + mm.count {
        inbound.merge(&world.probe_stats(id).unwrap().inbound);
    }
    assert!(inbound.n > 0, "the market makers submitted orders");
    let median = inbound.quantile_ns(0.5).unwrap();
    assert!(
        (100_000.0..400_000.0).contains(&median),
        "median inbound latency {median} ns"
    );
}

/// Test 4: the default configuration (no sidecar, no replayed perpetual), 5 s, seed 1.
#[test]
fn replica_reproduces_the_default_config_5s() {
    let run = reference::default_5s(&repo_root());
    let world = run_whole(&run.spec, &hashes_only());
    assert_reference(&world, &run.expected);
    let world = run_whole(&with_probes(run.spec.clone()), &BuildDeps::default());
    assert_reference(&world, &run.expected);
}

/// Test 5: irregular slicing gives the same world as a single step, and the full observer does not
/// change it either.
#[test]
fn irregular_slicing_equals_a_single_step() {
    let run = reference::synthetic_2s(&repo_root());
    let whole = run_whole(&run.spec, &hashes_only());

    let mut sliced = World::build(&run.spec, &BuildDeps::default()).unwrap();
    let steps = [7 * MS, 100 * MS, 333 * MS, 1, 0, 49 * MS, 1_000 * MS, 3, 250 * MS];
    let (mut i, mut trades, mut deltas, mut prints) = (0, 0u64, 0u64, 0u64);
    while !sliced.finished() {
        let before = sliced.now();
        let now = sliced.step_until(before + steps[i % steps.len()]);
        assert!(now >= before && now <= sliced.horizon());
        let batch = sliced.drain();
        assert!(batch.trades.iter().all(|t| t.time_ns >= before && t.time_ns < now));
        assert!(batch.deltas.iter().all(|d| d.time_ns >= before && d.time_ns < now));
        assert!(batch.prints.iter().all(|p| p.time_ns >= before && p.time_ns < now));
        trades += batch.trades.len() as u64;
        deltas += batch.deltas.len() as u64;
        prints += batch.prints.len() as u64;
        i += 1;
    }
    assert!(i > 9, "the run was sliced");
    // stepping past the horizon is a no-op
    assert_eq!(sliced.step_until(i64::MAX), run.spec.duration_ns);
    assert!(sliced.drain().is_empty());

    assert_reference(&sliced, &run.expected);
    assert_eq!(sliced.trajectory_digest().unwrap(), whole.trajectory_digest().unwrap());
    let totals = sliced.tap_totals().unwrap();
    assert_eq!((totals.trades, totals.deltas, totals.prints), (trades, deltas, prints));
    assert!(trades > 0 && deltas > 0 && prints > 0);
}
