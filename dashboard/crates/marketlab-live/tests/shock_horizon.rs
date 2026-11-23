//! The perpetual shock and the dependence on the horizon.

mod common;

use common::*;
use marketlab_live::{reference, BuildDeps, RefPrint, TapeTransform, World};

fn prints_until(world: &mut World, until_ns: i64) -> Vec<RefPrint> {
    world.step_until(until_ns);
    world.drain().prints
}

/// Test 9: a world whose tape is shocked from T on is identical to the base world of the same horizon
/// up to T, and differs afterwards.
#[test]
fn a_shock_leaves_the_prefix_identical() {
    let run = reference::synthetic_2s(&repo_root());
    let deps = BuildDeps::default();
    let shocks = [
        (
            SECOND,
            TapeTransform::Shock {
                at_ns: SECOND,
                bp: 30.0,
                duration_ns: None,
            },
        ),
        (
            700 * MS,
            TapeTransform::Shock {
                at_ns: 700 * MS,
                bp: -20.0,
                duration_ns: Some(600 * MS),
            },
        ),
    ];
    for (at_ns, shock) in shocks {
        let mut base = World::build(&run.spec, &deps).unwrap();
        let mut spec = run.spec.clone();
        spec.tape = shock;
        let mut shocked = World::build(&spec, &deps).unwrap();

        // up to the shock: the same prints, the same log
        let (p0, p1) = (prints_until(&mut base, at_ns), prints_until(&mut shocked, at_ns));
        assert!(!p0.is_empty() && p0 == p1, "prints before the shock");
        assert_eq!(shocked.log_hash(), base.log_hash(), "log_hash at the shock");
        assert_eq!(shocked.event_count(), base.event_count());
        assert_eq!(shocked.trajectory_digest().unwrap(), base.trajectory_digest().unwrap());
        assert_eq!(shocked.economic_hash().unwrap(), base.economic_hash().unwrap());

        // after it: the same instants at shifted prices while the shock lasts, and another log
        let (p0, p1) = (
            prints_until(&mut base, 2 * SECOND),
            prints_until(&mut shocked, 2 * SECOND),
        );
        assert_eq!(p0.len(), p1.len());
        let TapeTransform::Shock { bp, duration_ns, .. } = shock else {
            unreachable!()
        };
        let end = duration_ns.map_or(i64::MAX, |d| at_ns + d);
        let mut shifted = 0;
        for (a, b) in p0.iter().zip(&p1) {
            assert_eq!((a.time_ns, a.index, a.sign), (b.time_ns, b.index, b.sign));
            if a.time_ns < end {
                let want = a.price + (a.price as f64 * bp / 10_000.0).round_ties_even() as i64;
                assert_eq!(b.price, want, "print at {} ns", a.time_ns);
                shifted += 1;
            } else {
                assert_eq!(b.price, a.price, "print at {} ns, after the shock ended", a.time_ns);
            }
        }
        assert!(shifted > 0);
        assert_reference(&base, &run.expected);
        assert_ne!(shocked.log_hash(), base.log_hash(), "log_hash at the horizon");
        assert_ne!(shocked.trajectory_digest().unwrap(), base.trajectory_digest().unwrap());
    }
}

/// A shock needs a replayed perpetual.
#[test]
fn a_shock_without_a_replayed_perpetual_is_rejected() {
    let mut spec = reference::default_5s(&repo_root()).spec;
    spec.tape = TapeTransform::Shock {
        at_ns: SECOND,
        bp: 10.0,
        duration_ns: None,
    };
    let err = World::build(&spec, &BuildDeps::default()).err().expect("must fail");
    assert!(format!("{err:#}").contains("replay"), "{err:#}");
}

/// Test 10: the horizon is part of the identity. At t = 2 s a world of horizon 3 s has traded exactly
/// what the world of horizon 2 s traded, with the same balances, but its event log is another one.
#[test]
fn the_log_hash_depends_on_the_horizon_and_the_trajectory_does_not() {
    let run = reference::synthetic_2s(&repo_root());
    let short = run_whole(&run.spec, &hashes_only());
    let mut spec = run.spec.clone();
    spec.duration_ns = 3 * SECOND;
    let mut long = World::build(&spec, &hashes_only()).unwrap();
    long.step_until(2 * SECOND);
    assert!(!long.finished());

    assert_eq!(long.trajectory_digest().unwrap(), short.trajectory_digest().unwrap());
    assert_eq!(long.economic_hash().unwrap(), run.expected.economic_hash);
    assert_ne!(long.log_hash(), run.expected.log_hash);

    // the world never goes past its own horizon
    assert_eq!(long.step_until(10 * SECOND), 3 * SECOND);
    assert!(long.finished());
}
