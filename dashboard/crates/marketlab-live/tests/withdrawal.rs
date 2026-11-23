//! Test 12 of the design: the liquidity withdrawal of the market makers through the control channel of
//! the probes.

mod common;

use common::*;
use marketlab_core::types::Side;
use marketlab_live::reference::{self, Reference};
use marketlab_live::{BuildDeps, HoldState, Withdrawal, World, WorldAction, WorldSpec};

fn reference_run() -> Reference {
    reference::synthetic_2s(&repo_root())
}

/// The reference model on the synthetic perpetual with probes and a longer horizon.
fn probed(seconds: i64) -> WorldSpec {
    let mut spec = with_probes(reference_run().spec);
    spec.duration_ns = seconds * SECOND;
    spec
}

/// Orders of `agent` resting in the book, per side.
fn resting(world: &World, agent: i64) -> (usize, usize) {
    let book = world.book();
    let count = |side: Side, levels: Vec<marketlab_core::types::BookLevel>| {
        levels
            .iter()
            .map(|l| {
                book.level_orders(side, l.price)
                    .iter()
                    .filter(|o| o.agent_id == agent)
                    .count()
            })
            .sum::<usize>()
    };
    (
        count(Side::Buy, book.bid_levels()),
        count(Side::Sell, book.ask_levels()),
    )
}

/// Test 14, the identity part: a withdrawal that selects nobody leaves the world as the pinned run.
#[test]
fn a_withdrawal_of_nobody_keeps_the_reference() {
    let run = reference_run();
    let spec = with_probes(run.spec.clone());
    let mut world = World::build(&spec, &BuildDeps::default()).unwrap();
    run_in_steps(&mut world, 700 * MS, 100 * MS);
    let nobody = Withdrawal::market_makers(0.0, Some(SECOND));
    assert!(world.withdrawal_targets(&nobody).unwrap().is_empty());
    let ack = world.inject(700 * MS, WorldAction::Withdrawal(nobody)).unwrap();
    assert_eq!(ack.seq, -1, "nothing reached the kernel");
    assert_eq!(world.action_log().len(), 1, "but the action is logged");
    run_in_steps(&mut world, 2 * SECOND, 100 * MS);
    assert_reference(&world, &run.expected);
    let replayed = World::replay(&spec, &BuildDeps::default(), world.action_log(), 2 * SECOND).unwrap();
    assert_reference(&replayed, &run.expected);
}

#[test]
fn malformed_withdrawals_are_rejected() {
    let run = reference_run();
    let mut world = World::build(&run.spec, &hashes_only()).unwrap();
    world.step_until(100 * MS);
    let all = Withdrawal::market_makers(1.0, Some(SECOND));
    assert!(
        world.inject(100 * MS, WorldAction::Withdrawal(all.clone())).is_err(),
        "no probes"
    );
    let mut world = World::build(&with_probes(run.spec.clone()), &hashes_only()).unwrap();
    let mut bad = all.clone();
    bad.groups.push("nope".into());
    assert!(world.inject(0, WorldAction::Withdrawal(bad)).is_err(), "unknown group");
    let mut bad = all.clone();
    bad.groups.push("mm".into());
    assert!(
        world.inject(0, WorldAction::Withdrawal(bad)).is_err(),
        "group named twice"
    );
    let mut bad = all.clone();
    bad.fraction_ppm = 1_000_001;
    assert!(
        world.inject(0, WorldAction::Withdrawal(bad)).is_err(),
        "fraction above one"
    );
    let mut bad = all.clone();
    bad.duration_ns = Some(0);
    assert!(world.inject(0, WorldAction::Withdrawal(bad)).is_err(), "empty duration");
    assert!(world.action_log().is_empty());
}

#[test]
fn the_selection_is_deterministic_and_per_group() {
    let world = World::build(&with_probes(reference_run().spec), &hashes_only()).unwrap();
    let groups = &world.meta().groups;
    let (mm, mmq) = (
        groups.iter().find(|g| g.name == "mm").unwrap().clone(),
        groups.iter().find(|g| g.name == "mmq").unwrap().clone(),
    );
    let all = world.withdrawal_targets(&Withdrawal::market_makers(1.0, None)).unwrap();
    let want: Vec<i64> = (mm.first_agent..mm.first_agent + mm.count)
        .chain(mmq.first_agent..mmq.first_agent + mmq.count)
        .collect();
    assert_eq!(all, want);
    let half = Withdrawal::market_makers(0.5, None);
    let a = world.withdrawal_targets(&half).unwrap();
    assert_eq!(a, world.withdrawal_targets(&half).unwrap());
    let in_mm = a.iter().filter(|&&id| id < mm.first_agent + mm.count).count();
    assert_eq!((in_mm, a.len() - in_mm), (8, 5), "round(0.5 x 15) and round(0.5 x 9)");
    let mut salted = half.clone();
    salted.salt = 7;
    assert_ne!(world.withdrawal_targets(&salted).unwrap(), a);
}

/// Test 12: the withdrawn makers leave the book during the freeze, emit nothing, and quote both sides
/// again after the resume; the world equals its replay and its fork.
#[test]
fn frozen_makers_leave_the_book_and_come_back() {
    let spec = probed(4);
    let deps = BuildDeps::default();
    let mut world = World::build(&spec, &deps).unwrap();
    let (t0, d) = (1_500 * MS + 123_457, SECOND);
    run_in_steps(&mut world, t0, 100 * MS);
    let w = Withdrawal::market_makers(1.0, Some(d));
    let targets = world.withdrawal_targets(&w).unwrap();
    assert_eq!(targets.len(), 24);
    let quoting_before = targets.iter().filter(|&&id| resting(&world, id) != (0, 0)).count();
    assert!(
        quoting_before >= 20,
        "{quoting_before} makers quote before the withdrawal"
    );
    world.inject(t0, WorldAction::Withdrawal(w)).unwrap();
    let mut twin = world.fork().unwrap();

    // 50 ms later every cancel has landed: no order of a withdrawn maker rests, nothing is locked
    world.step_until(t0 + 50 * MS);
    let emitted: Vec<u64> = targets
        .iter()
        .map(|&id| {
            let s = world.probe_stats(id).unwrap();
            s.submits + s.amends + s.cancels
        })
        .collect();
    for &id in &targets {
        assert_eq!(resting(&world, id), (0, 0), "agent {id} still rests");
        let b = world.balances(id);
        assert_eq!((b.quote_locked, b.base_locked), (0, 0), "agent {id} still locks funds");
        let ws = world.withdrawal_stats(id).unwrap();
        assert_eq!((ws.state, ws.freezes), (HoldState::Frozen, 1));
    }
    // until the resume the agents emit nothing (the probe's own cancels are not counted as theirs)
    world.step_until(t0 + d);
    for (i, &id) in targets.iter().enumerate() {
        let s = world.probe_stats(id).unwrap();
        assert_eq!(
            s.submits + s.amends + s.cancels,
            emitted[i],
            "agent {id} emitted while frozen"
        );
        assert_eq!(resting(&world, id), (0, 0));
        assert!(world.withdrawal_stats(id).unwrap().held > 0);
    }
    // after the resume every maker quotes both sides again within 100 ms
    let mut back = vec![None; targets.len()];
    let mut t = t0 + d;
    while t < t0 + d + 100 * MS {
        t += MS;
        world.step_until(t);
        world.drain();
        for (i, &id) in targets.iter().enumerate() {
            if back[i].is_none() {
                let b = world.balances(id);
                if b.quote_locked > 0 && b.base_locked > 0 {
                    back[i] = Some(t - t0 - d);
                }
            }
        }
    }
    for (i, &id) in targets.iter().enumerate() {
        assert!(back[i].is_some(), "agent {id} did not quote both sides again");
        let (bids, asks) = resting(&world, id);
        assert!(bids > 0 && asks > 0, "agent {id}: {bids} bids, {asks} asks");
        let ws = world.withdrawal_stats(id).unwrap();
        assert_eq!((ws.state, ws.resumes, ws.outstanding), (HoldState::Active, 1, 0));
    }
    eprintln!("time back on both sides (ns): {back:?}");

    // the world is a function of its specification and action log; the fork carried the control
    // messages with it
    world.step_until(spec.duration_ns);
    twin.step_until(spec.duration_ns);
    let replayed = World::replay(&spec, &hashes_only(), world.action_log(), spec.duration_ns).unwrap();
    for other in [&twin, &replayed] {
        assert_eq!(other.log_hash(), world.log_hash());
        assert_eq!(other.event_count(), world.event_count());
        assert_eq!(other.economic_hash().unwrap(), world.economic_hash().unwrap());
    }
    // and the withdrawal changed the market
    let pure = run_whole(&spec, &hashes_only());
    assert_ne!(pure.trajectory_digest().unwrap(), world.trajectory_digest().unwrap());
}

/// Plan B: a withdrawal without end retires the makers: they never rest again.
#[test]
fn retired_makers_never_come_back() {
    let spec = probed(3);
    let mut world = World::build(&spec, &BuildDeps::default()).unwrap();
    run_in_steps(&mut world, SECOND, 100 * MS);
    let w = Withdrawal::market_makers(0.5, None);
    let targets = world.withdrawal_targets(&w).unwrap();
    world.inject(SECOND, WorldAction::Withdrawal(w)).unwrap();
    run_in_steps(&mut world, 3 * SECOND, 10 * MS);
    for &id in &targets {
        assert_eq!(resting(&world, id), (0, 0), "agent {id} rests again");
        let ws = world.withdrawal_stats(id).unwrap();
        assert_eq!(
            (ws.state, ws.retires, ws.held, ws.outstanding),
            (HoldState::Retired, 1, 0, 0)
        );
        assert!(ws.dropped_callbacks > 0);
    }
}
