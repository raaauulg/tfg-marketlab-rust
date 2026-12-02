//! What the observer reports is what happened in the kernel: a book mirror fed with the merged level
//! changes equals the kernel's book at every step boundary, the order flow counts equal the exchange
//! arrivals of the event log, and every trade carries the touch it found.

mod common;

use common::*;
use marketlab_core::kernel::LogKind;
use marketlab_core::types::Side;
use marketlab_live::tap::{call_kind_index, CALL_KINDS};
use marketlab_live::{merge_deltas, reference, BuildDeps, LogMode, TapMode, World};
use std::collections::BTreeMap;

type Mirror = BTreeMap<(Side, i64), i64>;

fn book_of(world: &World) -> Mirror {
    let book = world.book();
    let bids = book
        .bid_levels()
        .into_iter()
        .map(|l| ((Side::Buy, l.price), l.quantity));
    let asks = book
        .ask_levels()
        .into_iter()
        .map(|l| ((Side::Sell, l.price), l.quantity));
    bids.chain(asks).collect()
}

/// The book at `t = 0` (the initial liquidity, which the observer does not see) plus the merged level
/// changes of every step is the kernel's book at every boundary.
#[test]
fn a_mirror_fed_with_merged_deltas_tracks_the_book() {
    let run = reference::synthetic_2s(&repo_root());
    let mut world = World::build(&run.spec, &BuildDeps::default()).unwrap();
    let mut mirror = book_of(&world);
    assert_eq!(
        mirror.len(),
        world.meta().seeded_orders,
        "one level per seeded order at t = 0"
    );
    let steps = [100 * MS, 20 * MS, 333 * MS, 7 * MS];
    let (mut i, mut raw, mut merged_total) = (0, 0usize, 0usize);
    while !world.finished() {
        world.step_until(world.now() + steps[i % steps.len()]);
        let batch = world.drain();
        let merged = merge_deltas(&batch.deltas);
        raw += batch.deltas.len();
        merged_total += merged.len();
        for d in &merged {
            if d.qty == 0 {
                mirror.remove(&(d.side, d.price));
            } else {
                mirror.insert((d.side, d.price), d.qty);
            }
        }
        assert!(
            mirror == book_of(&world),
            "mirror differs from the book at {} ns",
            world.now()
        );
        i += 1;
    }
    assert!(
        merged_total > 0 && merged_total < raw,
        "merging removed repeated levels ({merged_total} of {raw})"
    );
    assert_reference(&world, &run.expected);
}

/// The calls the observer counts per requester and kind are the exchange arrivals of the event log.
#[test]
fn flow_counts_equal_the_exchange_arrivals_of_the_log() {
    let run = reference::synthetic_2s(&repo_root());
    let deps = BuildDeps {
        tap: TapMode::Full,
        log: LogMode::Memory,
        ..BuildDeps::default()
    };
    let mut world = World::build(&run.spec, &deps).unwrap();
    let n = world.meta().n_agents;
    let mut drained = vec![[0u64; CALL_KINDS]; n];
    while !world.finished() {
        world.step_until(world.now() + 100 * MS);
        for (id, counts) in world.drain().flow.by_agent.iter().enumerate() {
            for k in 0..CALL_KINDS {
                drained[id][k] += counts[k];
            }
        }
    }
    let mut logged = vec![[0u64; CALL_KINDS]; n];
    for r in world.log_records() {
        let kind = match r.kind {
            LogKind::ExchangeSubmitOrder => marketlab_core::kernel::CallKind::Submit,
            LogKind::ExchangeCancelOrder => marketlab_core::kernel::CallKind::Cancel,
            LogKind::ExchangeAmendOrder => marketlab_core::kernel::CallKind::Amend,
            _ => continue,
        };
        logged[r.sender_id as usize][call_kind_index(kind)] += 1;
    }
    let arrivals = logged.iter().flatten().sum::<u64>();
    assert!(arrivals > 100, "the run sent orders ({arrivals} exchange arrivals)");
    assert!(drained == logged, "per-step counts add up to the log");
    let totals = world.tap_totals().unwrap();
    let mut running = totals.flow.by_agent.clone();
    running.resize(n, [0; CALL_KINDS]);
    assert!(running == logged, "running totals equal the log");
    assert_eq!(
        totals.flow.other, [0; CALL_KINDS],
        "no withdrawal in this configuration"
    );
}

/// Every trade is reported once, in order, with the touch the aggressor found.
#[test]
fn trades_carry_the_touch_before_the_call() {
    let run = reference::synthetic_2s(&repo_root());
    let mut world = World::build(&run.spec, &BuildDeps::default()).unwrap();
    let (mut last_id, mut count, mut at_touch) = (0i64, 0u64, 0u64);
    while !world.finished() {
        world.step_until(world.now() + 100 * MS);
        for t in world.drain().trades {
            assert!(t.trade_id > last_id, "trade ids increase");
            last_id = t.trade_id;
            count += 1;
            assert!(t.qty > 0 && t.maker_agent != t.taker_agent);
            // the aggressor trades at the touch it found or, having swept it, beyond
            match t.aggressor {
                Side::Buy => {
                    let ask = t.pre.ask.expect("a buy needs an ask");
                    assert!(t.price >= ask && t.pre.ask_qty > 0);
                    at_touch += u64::from(t.price == ask);
                }
                Side::Sell => {
                    let bid = t.pre.bid.expect("a sell needs a bid");
                    assert!(t.price <= bid && t.pre.bid_qty > 0);
                    at_touch += u64::from(t.price == bid);
                }
            }
        }
    }
    assert_eq!(count, world.tap_totals().unwrap().trades);
    assert!(
        count > 0 && at_touch * 2 > count,
        "most trades happen at the touch ({at_touch} of {count})"
    );
}
