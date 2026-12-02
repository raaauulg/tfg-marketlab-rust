//! Seats, injected actions, forks and the control channel of the probes.

mod common;

use common::*;
use marketlab_core::kernel::LogKind;
use marketlab_core::types::{OrderStatus, Side};
use marketlab_live::reference::{self, Reference};
use marketlab_live::{BuildDeps, LogMode, SeatOrder, SeatSpec, TapMode, World, WorldAction, WorldSpec};

fn reference_run() -> Reference {
    reference::synthetic_2s(&repo_root())
}

/// The reference world with one seat (1 ms to the exchange, 2 ms back).
fn seated(run: &Reference) -> WorldSpec {
    let mut spec = run.spec.clone();
    spec.seats = vec![SeatSpec::wide(MS, 2 * MS)];
    spec
}

/// Test 7: an idle seat does not change what the market does, only the numbering of the log.
#[test]
fn an_idle_seat_keeps_the_trajectory_and_renumbers_the_log() {
    let run = reference_run();
    let memory = BuildDeps {
        tap: TapMode::Hashes,
        log: LogMode::Memory,
        ..BuildDeps::default()
    };
    let pure = run_whole(&run.spec, &memory);
    let with_seat = run_whole(&seated(&run), &memory);
    assert_reference(&pure, &run.expected);

    let seat = with_seat.meta().seat_ids[0];
    assert_eq!(seat, 365, "the seat takes the id after the last agent");
    assert_eq!(
        with_seat.trajectory_digest().unwrap(),
        pure.trajectory_digest().unwrap()
    );
    assert_eq!(with_seat.economic_hash().unwrap(), run.expected.economic_hash);
    assert_ne!(
        with_seat.economic_hash_with_seats().unwrap(),
        run.expected.economic_hash
    );
    assert_eq!(with_seat.event_count(), run.expected.event_count + 1);
    assert_eq!(with_seat.event_count(), 127_755);
    assert_ne!(with_seat.log_hash(), run.expected.log_hash);
    let b = with_seat.balances(seat);
    let wide = SeatSpec::WIDE_BALANCE_UNITS;
    assert_eq!(
        (b.quote_free, b.quote_locked, b.base_free, b.base_locked),
        (wide, 0, wide, 0)
    );

    // record by record: the log with the seat is the pure log plus the seat's start, with every later
    // sequence number moved by one
    let start_seq = seat; // agents 0..365 took the sequence numbers 0..365 for their own starts
    let mut seat_starts = 0;
    let mut renumbered = Vec::with_capacity(pure.log_records().len());
    for r in with_seat.log_records() {
        if r.kind == LogKind::AgentStart && r.recipient_id == seat {
            assert_eq!((r.time_ns, r.seq), (0, start_seq));
            seat_starts += 1;
            continue;
        }
        let mut r = r.clone();
        if r.seq > start_seq {
            r.seq -= 1;
        }
        renumbered.push(r);
    }
    assert_eq!(seat_starts, 1);
    assert_eq!(renumbered.len(), pure.log_records().len());
    assert!(
        renumbered == pure.log_records(),
        "the renumbered log equals the pure log"
    );
}

/// Test 8, first half: without an injection, a fork and its original both end as the pinned run.
#[test]
fn a_fork_without_injection_ends_as_the_reference() {
    let run = reference_run();
    for spec in [run.spec.clone(), with_probes(run.spec.clone())] {
        let mut a = World::build(&spec, &BuildDeps::default()).unwrap();
        run_in_steps(&mut a, SECOND, 100 * MS);
        let (hash_at_fork, events_at_fork) = (a.log_hash(), a.event_count());
        let mut b = a.fork().unwrap();
        assert_eq!(
            (b.now(), b.log_hash(), b.event_count()),
            (SECOND, hash_at_fork.clone(), events_at_fork)
        );

        // the fork runs to the end first: the original must not notice
        run_in_steps(&mut b, 2 * SECOND, 37 * MS);
        assert_reference(&b, &run.expected);
        assert_eq!(
            (a.now(), a.log_hash(), a.event_count()),
            (SECOND, hash_at_fork, events_at_fork)
        );
        assert!(
            a.drain().is_empty(),
            "the fork's events did not reach the original's observer"
        );
        run_in_steps(&mut a, 2 * SECOND, 250 * MS);
        assert_reference(&a, &run.expected);
        assert_eq!(a.trajectory_digest().unwrap(), b.trajectory_digest().unwrap());

        // probe statistics are per world: both saw the whole run, each on its own
        for id in [0, 200, 364] {
            assert_eq!(a.probe_stats(id), b.probe_stats(id));
            if spec.probe == marketlab_live::ProbeMode::On {
                assert!(a.probe_stats(id).unwrap().callbacks > 0);
            }
        }
    }
}

/// Test 8, second half: with an order injected into A after the fork, A equals a world rebuilt from the
/// same specification and action log (sliced differently), and the untouched fork equals the world
/// that never received the order.
#[test]
fn a_world_with_an_injection_equals_its_replay() {
    let run = reference_run();
    let spec = seated(&run);
    let deps = BuildDeps::default();
    let idle = run_whole(&spec, &deps);

    let mut a = World::build(&spec, &deps).unwrap();
    run_in_steps(&mut a, SECOND, 100 * MS);
    let mut b = a.fork().unwrap();
    let seat = a.meta().seat_ids[0];

    // rules of the injection
    let buy = |cid: &str| WorldAction::SeatOrder {
        seat: 0,
        order: SeatOrder::market(cid, Side::Buy, 50_000),
    };
    assert!(a.inject(SECOND - 1, buy("early")).is_err(), "before the boundary");
    assert!(a.inject(2 * SECOND, buy("late")).is_err(), "at the horizon");
    let no_seat = WorldAction::SeatOrder {
        seat: 1,
        order: SeatOrder::market("x", Side::Buy, 1),
    };
    assert!(a.inject(SECOND, no_seat).is_err(), "unknown seat");
    let control = WorldAction::ProbeControl {
        agent_id: 0,
        command: "ping".into(),
    };
    assert!(a.inject(SECOND, control).is_err(), "no probes in this world");
    assert!(a.action_log().is_empty(), "rejected actions are not logged");

    // a market buy of 0.5 BTC leaves the seat at 1.05 s and reaches the exchange 1 ms later
    let ack = a.inject(SECOND + 50 * MS, buy("big-1")).unwrap();
    assert_eq!((ack.boundary_ns, ack.at_ns), (SECOND, SECOND + 50 * MS));
    assert_eq!(a.action_log().len(), 1);
    assert!(b.action_log().is_empty());

    let (mut own_trades, mut own_qty, mut reports) = (0, 0, 0);
    while !a.finished() {
        a.step_until(a.now() + 100 * MS);
        let batch = a.drain();
        for t in batch.trades.iter().filter(|t| t.taker_agent == seat) {
            assert_eq!(
                t.time_ns,
                SECOND + 51 * MS,
                "the order arrives one inbound latency later"
            );
            assert_eq!(t.aggressor, Side::Buy);
            assert!(t.pre.ask.is_some_and(|ask| t.price >= ask), "it lifts the ask it found");
            own_trades += 1;
            own_qty += t.qty;
        }
        reports += batch.seat_reports.len();
    }
    assert!(
        own_trades > 0 && reports >= own_trades,
        "the seat traded and got its reports"
    );
    assert_eq!(own_qty, 50_000, "the whole order was filled");
    let bal = a.balances(seat);
    assert!(bal.base_free > SeatSpec::WIDE_BALANCE_UNITS && bal.quote_free < SeatSpec::WIDE_BALANCE_UNITS);

    // A equals its replay from (specification, action log), with another slicing
    let mut c = World::build(&spec, &deps).unwrap();
    run_in_steps(&mut c, SECOND, 333 * MS);
    c.apply(&a.action_log()[0]).unwrap();
    run_in_steps(&mut c, 2 * SECOND, 7 * MS);
    for replayed in [
        &c,
        &World::replay(&spec, &hashes_only(), a.action_log(), 2 * SECOND).unwrap(),
    ] {
        assert_eq!(replayed.log_hash(), a.log_hash());
        assert_eq!(replayed.event_count(), a.event_count());
        assert_eq!(
            replayed.economic_hash_with_seats().unwrap(),
            a.economic_hash_with_seats().unwrap()
        );
        assert_eq!(replayed.trajectory_digest().unwrap(), a.trajectory_digest().unwrap());
    }
    // a record cannot be applied once the world is past its boundary
    assert!(c.apply(&a.action_log()[0]).is_err());

    // the untouched fork is the world that never received the order
    run_in_steps(&mut b, 2 * SECOND, 100 * MS);
    assert_eq!(b.log_hash(), idle.log_hash());
    assert_eq!(b.event_count(), idle.event_count());
    assert_eq!(b.economic_hash().unwrap(), run.expected.economic_hash);

    // and the order did change the market
    assert_ne!(a.log_hash(), b.log_hash());
    assert_ne!(a.trajectory_digest().unwrap(), b.trajectory_digest().unwrap());
}

/// A limit order of a seat rests in the book under the seat's name, locks its funds, and a cancel
/// injected later removes it; the world still equals its replay.
#[test]
fn a_limit_order_of_a_seat_rests_and_can_be_cancelled() {
    let run = reference_run();
    let spec = seated(&run);
    let deps = BuildDeps::default();
    let mut world = World::build(&spec, &deps).unwrap();
    let seat = world.meta().seat_ids[0];
    run_in_steps(&mut world, 500 * MS, 100 * MS);

    // a bid 500 ticks below the best bid: it cannot trade on arrival
    let best_bid = world.book().best_bid().expect("a bid at 0.5 s");
    let price = best_bid - 500;
    let order = SeatOrder::limit("rest-1", Side::Buy, 1_000, price);
    world
        .inject(500 * MS, WorldAction::SeatOrder { seat: 0, order })
        .unwrap();
    world.step_until(600 * MS);
    let reports = world.drain().seat_reports;
    assert_eq!(reports.len(), 1, "one acknowledgement");
    let ack = &reports[0];
    assert_eq!((ack.agent_id, &*ack.client_order_id), (seat, "rest-1"));
    assert_eq!(ack.status, OrderStatus::Accepted);
    assert_eq!(
        ack.time_ns,
        501 * MS,
        "it reached the exchange one inbound latency after the injection"
    );
    let resting = world.book().get_order(ack.order_id).expect("the order rests");
    assert_eq!(
        (resting.agent_id, resting.side, resting.price, resting.remaining_qty),
        (seat, Side::Buy, price, 1_000)
    );
    assert!(world.balances(seat).quote_locked > 0, "its funds are locked");

    let cancel = WorldAction::SeatCancel {
        seat: 0,
        order_id: ack.order_id,
    };
    world.inject(600 * MS, cancel).unwrap();
    world.step_until(700 * MS);
    let reports = world.drain().seat_reports;
    assert_eq!(reports.len(), 1, "one cancel confirmation");
    assert_eq!(
        (reports[0].order_id, reports[0].status),
        (ack.order_id, OrderStatus::Canceled)
    );
    assert!(world.book().get_order(ack.order_id).is_none());
    let b = world.balances(seat);
    let wide = SeatSpec::WIDE_BALANCE_UNITS;
    assert_eq!(
        (b.quote_free, b.quote_locked, b.base_free, b.base_locked),
        (wide, 0, wide, 0)
    );

    world.step_until(2 * SECOND);
    assert_eq!(world.action_log().len(), 2);
    let replayed = World::replay(&spec, &hashes_only(), world.action_log(), 2 * SECOND).unwrap();
    assert_eq!(replayed.log_hash(), world.log_hash());
    assert_eq!(replayed.event_count(), world.event_count());
    assert_eq!(
        replayed.economic_hash_with_seats().unwrap(),
        world.economic_hash_with_seats().unwrap()
    );
}

/// The control point of the probes: a reserved timer injected from outside reaches the probe, is
/// logged by the kernel, never reaches the agent and leaves the market untouched.
#[test]
fn a_control_timer_reaches_the_probe_and_nothing_else() {
    let run = reference_run();
    let spec = with_probes(run.spec.clone());
    let deps = hashes_only();
    let mut world = World::build(&spec, &deps).unwrap();
    world.step_until(500 * MS);
    let control = |agent_id: i64| WorldAction::ProbeControl {
        agent_id,
        command: "ping:1".into(),
    };
    assert!(world.inject(600 * MS, control(365)).is_err(), "not a population agent");
    world.inject(600 * MS, control(17)).unwrap();
    let mut twin = world.fork().unwrap();
    world.step_until(2 * SECOND);

    let stats = world.probe_stats(17).unwrap();
    assert_eq!(stats.controls, 1);
    assert_eq!(stats.last_control, Some((600 * MS, "ping:1".to_string())));
    assert_eq!(world.probe_stats(16).unwrap().controls, 0);

    // one more event (the timer firing is logged), another log, the same market
    let pure = run_whole(&run.spec, &deps);
    assert_eq!(world.event_count(), run.expected.event_count + 1);
    assert_ne!(world.log_hash(), run.expected.log_hash);
    assert_eq!(world.trajectory_digest().unwrap(), pure.trajectory_digest().unwrap());
    assert_eq!(world.economic_hash().unwrap(), run.expected.economic_hash);

    // the pending control message was cloned with the kernel and is replayed from the action log
    twin.step_until(2 * SECOND);
    assert_eq!(twin.log_hash(), world.log_hash());
    assert_eq!(twin.probe_stats(17).unwrap().controls, 1);
    let replayed = World::replay(&spec, &deps, world.action_log(), 2 * SECOND).unwrap();
    assert_eq!(replayed.log_hash(), world.log_hash());
}
