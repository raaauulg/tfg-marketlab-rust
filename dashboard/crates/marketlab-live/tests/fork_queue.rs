//! The queue of the observer across a fork and a replay: events are delivered once.

mod common;

use common::*;
use marketlab_live::reference;
use marketlab_live::{BuildDeps, World};

#[test]
fn a_fork_starts_with_an_empty_queue_and_keeps_the_totals() {
    let run = reference::synthetic_2s(&repo_root());
    let mut world = World::build(&run.spec, &BuildDeps::default()).unwrap();
    world.step_until(1_500 * MS); // not drained
    let mut twin = world.fork().unwrap();
    assert!(twin.drain().is_empty(), "the undrained queue stays with the original");
    let queued = world.drain();
    assert!(
        !queued.deltas.is_empty(),
        "{} level changes queued",
        queued.deltas.len()
    );
    let (a, b) = (world.tap_totals().unwrap(), twin.tap_totals().unwrap());
    assert_eq!((a.trades, a.deltas, a.prints), (b.trades, b.deltas, b.prints));
    assert_eq!(twin.trajectory_digest().unwrap(), world.trajectory_digest().unwrap());
    twin.step_until(2 * SECOND);
    assert_reference(&twin, &run.expected);
}

#[test]
fn a_replay_leaves_the_queue_empty() {
    let run = reference::synthetic_2s(&repo_root());
    let mut replayed = World::replay(&run.spec, &BuildDeps::default(), &[], 2 * SECOND).unwrap();
    assert!(replayed.drain().is_empty());
    assert!(replayed.tap_totals().unwrap().deltas > 0, "the totals are kept");
    assert_reference(&replayed, &run.expected);
}
