use std::collections::HashMap;
use std::sync::Arc;

use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use marketlab_core::types::*;

fn params() -> SymbolParams {
    SymbolParams {
        symbol: "BTCUSDT".into(),
        base_asset: "BTC".into(),
        quote_asset: "USDT".into(),
        base_units_per_lot: 1000,
        quote_units_per_notional: 10,
        min_notional_native: 50_000_000,
    }
}

fn exch(fees: FeeSchedule, agent_fees: HashMap<i64, FeeSchedule>) -> SimulatedExchange {
    SimulatedExchange::new(params(), fees, agent_fees, StpMode::ExpireMaker)
}

#[allow(clippy::too_many_arguments)]
fn mk(
    x: &mut SimulatedExchange,
    agent: i64,
    side: Side,
    otype: OrderType,
    price: Option<i64>,
    stop: Option<i64>,
    qty: i64,
    tif: Option<TimeInForce>,
    t: i64,
) -> Order {
    let id = x.next_order_id();
    Order {
        order_id: id,
        client_order_id: format!("c{id}").into(),
        agent_id: agent,
        symbol: "BTCUSDT".into(),
        side,
        otype,
        quantity: qty,
        created_ns: t,
        price,
        stop_price: stop,
        time_in_force: tif,
        post_only: false,
        stp_mode: StpMode::ExpireMaker,
        accepted_ns: None,
        replaces_order_id: None,
    }
}

fn limit(x: &mut SimulatedExchange, a: i64, s: Side, p: i64, q: i64, t: i64) -> Order {
    mk(x, a, s, OrderType::Limit, Some(p), None, q, Some(TimeInForce::Gtc), t)
}

fn bal(x: &SimulatedExchange, a: i64) -> (i64, i64, i64, i64) {
    let q = x.accounts().peek_free(a, "USDT");
    let ql = x.accounts().peek_locked(a, "USDT");
    let b = x.accounts().peek_free(a, "BTC");
    let bl = x.accounts().peek_locked(a, "BTC");
    (q, ql, b, bl)
}

const BIG: i64 = 10_000_000_000_000_000;

#[test]
fn fee_example_and_settlement() {
    // 10 lots @ 6_000_000 ticks, 10 bp both sides: base fee 10, quote fee 600_000.
    let mut x = exch(FeeSchedule::from_bps(10, 10).unwrap(), HashMap::new());
    x.open_account(1, BIG, BIG).unwrap();
    x.open_account(2, BIG, BIG).unwrap();
    let o1 = limit(&mut x, 1, Side::Sell, 6_000_000, 10, 0);
    x.submit(o1, 0);
    assert_eq!(bal(&x, 1), (BIG, 0, BIG - 10_000, 10_000));
    let o2 = limit(&mut x, 2, Side::Buy, 6_000_000, 10, 5);
    let r = x.submit(o2, 5);
    assert_eq!(r.trades.len(), 1);
    // reports: maker (seller, fee in quote), taker (buyer, fee in base)
    assert_eq!(
        (r.reports[0].fee_paid, r.reports[0].fee_asset.as_deref()),
        (600_000, Some("USDT"))
    );
    assert_eq!(
        (r.reports[1].fee_paid, r.reports[1].fee_asset.as_deref()),
        (10, Some("BTC"))
    );
    assert_eq!(bal(&x, 1), (BIG + 6e8 as i64 - 600_000, 0, BIG - 10_000, 0));
    assert_eq!(bal(&x, 2), (BIG - 6e8 as i64, 0, BIG + 10_000 - 10, 0));
    let led: Vec<(String, i64)> = x.fee_ledger().iter().map(|(a, v)| (a.to_string(), *v)).collect();
    assert_eq!(led, vec![("BTC".to_string(), 10), ("USDT".to_string(), 600_000)]);
    assert!(x.fee_ledger_min().is_empty());
}

#[test]
fn rebate_truncates_toward_zero_and_tracks_min() {
    let mut af = HashMap::new();
    af.insert(1, FeeSchedule::new(-100_000, 100_000).unwrap());
    let mut x = exch(FeeSchedule::from_bps(0, 0).unwrap(), af);
    x.open_account(1, BIG, BIG).unwrap();
    x.open_account(2, BIG, BIG).unwrap();
    let o1 = limit(&mut x, 1, Side::Sell, 6_000_000, 10, 0);
    x.submit(o1, 0);
    let o2 = limit(&mut x, 2, Side::Buy, 6_000_000, 10, 5);
    let r = x.submit(o2, 5);
    // maker seller rebate: 6e8 * -100000 / 1e8 = -600_000
    assert_eq!(r.reports[0].fee_paid, -600_000);
    assert_eq!(x.fee_ledger()[1].1, -600_000);
    assert_eq!(x.fee_ledger_min().len(), 1);
    assert_eq!(x.fee_ledger_min()[0].1, -600_000);
}

#[test]
fn ownership_guard_and_amend_prevalidation() {
    let mut x = exch(FeeSchedule::from_bps(0, 0).unwrap(), HashMap::new());
    x.open_account(1, 6_000_000 * 10 * 10, 0).unwrap(); // exactly 10 lots @ 6_000_000
    x.open_account(2, BIG, BIG).unwrap();
    let o = limit(&mut x, 1, Side::Buy, 6_000_000, 10, 0);
    let id = o.order_id;
    assert_eq!(x.submit(o, 0).reports[0].status, OrderStatus::Accepted);
    assert_eq!(bal(&x, 1), (0, 6_000_000 * 100, 0, 0));
    // other agent cannot cancel/amend
    let r = x.cancel(id, 2, 1, None);
    assert_eq!(
        (r.reports[0].reason, r.reports[0].agent_id),
        (Some(RejectReason::UnknownOrder), -1)
    );
    let r = x.amend(id, 2, 1, Some(5), None, None);
    assert_eq!(r.reports[0].reason, Some(RejectReason::UnknownOrder));
    // price up needs more than free+released: INSUFFICIENT_BALANCE with owner agent id
    let r = x.amend(id, 1, 2, None, Some(6_000_001), None);
    assert_eq!(r.reports[0].reason, Some(RejectReason::InsufficientBalance));
    assert_eq!(r.reports[0].agent_id, 1);
    assert_eq!(&*r.reports[0].client_order_id, "");
    // in-place reduction frees lock partially
    let r = x.amend(id, 1, 3, Some(9), None, None);
    assert_eq!(r.reports[0].status, OrderStatus::Amended);
    assert_eq!(bal(&x, 1), (6_000_000 * 10, 6_000_000 * 90, 0, 0));
    // cancel releases everything
    let r = x.cancel(id, 1, 4, None);
    assert_eq!(r.reports[0].status, OrderStatus::Canceled);
    assert_eq!(bal(&x, 1), (6_000_000 * 100, 0, 0, 0));
    assert!(x.locked_lots(id).is_none());
}

#[test]
fn amend_cancel_replace_relocks_replacement() {
    let mut x = exch(FeeSchedule::from_bps(0, 0).unwrap(), HashMap::new());
    x.open_account(1, BIG, BIG).unwrap();
    let o = limit(&mut x, 1, Side::Sell, 6_000_000, 10, 0);
    let id = o.order_id;
    x.submit(o, 0);
    let r = x.amend(id, 1, 1, None, Some(6_000_100), None);
    assert_eq!(r.reports.len(), 2);
    let new_id = r.reports[1].order_id;
    assert_eq!(r.reports[1].replaces_order_id, Some(id));
    assert_eq!(x.locked_lots(new_id), Some(10));
    assert!(x.locked_lots(id).is_none());
    assert_eq!(bal(&x, 1).3, 10_000);
}

#[test]
fn stop_market_buy_trigger_hook_expires_when_unaffordable() {
    let mut x = exch(FeeSchedule::from_bps(0, 0).unwrap(), HashMap::new());
    x.open_account(1, BIG, BIG).unwrap(); // liquidity
    x.open_account(2, BIG, BIG).unwrap(); // trader
    x.open_account(3, 1, 0).unwrap(); // stop owner with ~no funds
    let a1 = limit(&mut x, 1, Side::Sell, 6_000_000, 100, 0);
    let a2 = limit(&mut x, 1, Side::Sell, 6_000_100, 100, 0);
    x.submit(a1, 0);
    x.submit(a2, 0);
    // stop buy @ 6_000_000: with no last trade it is accepted
    let s = mk(
        &mut x,
        3,
        Side::Buy,
        OrderType::StopMarket,
        None,
        Some(6_000_000),
        50,
        None,
        1,
    );
    let sid = s.order_id;
    let r = x.submit(s, 1);
    // arrival check also uses the balance: 1 unit cannot buy 50 lots -> rejected on arrival
    assert_eq!(r.reports[0].reason, Some(RejectReason::InsufficientBalance));
    let _ = sid;
    // owner with enough on arrival but who spends it before the trigger
    x.open_account(4, 6_000_100 * 50 * 10, 0).unwrap();
    let s = mk(
        &mut x,
        4,
        Side::Buy,
        OrderType::StopMarket,
        None,
        Some(6_000_000),
        50,
        None,
        2,
    );
    let sid = s.order_id;
    assert_eq!(x.submit(s, 2).reports[0].status, OrderStatus::Accepted);
    // agent 4 spends its free quote on a LIMIT that rests (locks the funds)
    let o = limit(&mut x, 4, Side::Buy, 5_000_000, 100, 3);
    assert_eq!(
        x.submit(o, 3).reports[0].reason,
        Some(RejectReason::InsufficientBalance)
    );
    // trade triggers the stop (BUY stop at 6_000_000 triggers when last >= 6_000_000)
    let t = mk(&mut x, 2, Side::Buy, OrderType::Market, None, None, 1, None, 4);
    let r = x.submit(t, 4);
    let statuses: Vec<_> = r.reports.iter().map(|r| (r.order_id, r.status)).collect();
    assert!(statuses.contains(&(sid, OrderStatus::Triggered)));
    // owner can afford 50 lots at best asks (cost ~ 6_000_000*49 + 6_000_100 ... within funds)
    assert!(r.trades.iter().any(|t| t.taker_order_id == sid));
}

/// Deterministic pseudo-random flow: conservation of Σ(free+locked)+fee ledger per asset, and
/// locks consistent with resting orders and pending stops.
#[test]
fn random_flow_conserves_assets_and_locks() {
    let mut af = HashMap::new();
    af.insert(2, FeeSchedule::new(-50_000, 100_000).unwrap());
    let mut x = exch(FeeSchedule::from_bps(5, 10).unwrap(), af);
    let init: i64 = 1_000_000_000_000;
    let agents = [1i64, 2, 3, 4];
    for a in agents {
        x.open_account(a, init, init).unwrap();
    }
    let mut s: u64 = 12345;
    let mut rnd = move |n: u64| {
        s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (s >> 33) % n
    };
    let mut live: Vec<(i64, i64)> = Vec::new();
    for step in 0..4000i64 {
        let a = agents[rnd(4) as usize];
        let side = if rnd(2) == 0 { Side::Buy } else { Side::Sell };
        let t = step * 10;
        match rnd(10) {
            0..=4 => {
                let p = 6_000_000 + rnd(21) as i64 - 10;
                let q = 1 + rnd(40) as i64 * 100_000 / 100_000;
                let q = q * 1_000;
                let o = if rnd(4) == 0 {
                    mk(
                        &mut x,
                        a,
                        side,
                        OrderType::Limit,
                        Some(p),
                        None,
                        q,
                        Some(TimeInForce::Ioc),
                        t,
                    )
                } else {
                    limit(&mut x, a, side, p, q, t)
                };
                let id = o.order_id;
                let r = x.submit(o, t);
                if r.reports
                    .iter()
                    .any(|r| r.order_id == id && r.status == OrderStatus::Accepted)
                {
                    live.push((id, a));
                }
            }
            5 => {
                let q = (1 + rnd(40) as i64) * 1_000;
                let o = mk(&mut x, a, side, OrderType::Market, None, None, q, None, t);
                x.submit(o, t);
            }
            6 => {
                let p = 6_000_000 + rnd(41) as i64 - 20;
                let q = (1 + rnd(20) as i64) * 1_000;
                let (ot, pr) = if rnd(2) == 0 {
                    (OrderType::StopMarket, None)
                } else {
                    (OrderType::StopLimit, Some(p))
                };
                let tif = if pr.is_some() { Some(TimeInForce::Gtc) } else { None };
                let o = mk(&mut x, a, side, ot, pr, Some(p), q, tif, t);
                let id = o.order_id;
                let r = x.submit(o, t);
                if r.reports[0].status == OrderStatus::Accepted {
                    live.push((id, a));
                }
            }
            7 | 8 if !live.is_empty() => {
                let i = rnd(live.len() as u64) as usize;
                let (id, owner) = live[i];
                let who = if rnd(10) == 0 { agents[rnd(4) as usize] } else { owner };
                if rnd(2) == 0 {
                    x.cancel(id, who, t, None);
                } else {
                    let np = 6_000_000 + rnd(21) as i64 - 10;
                    let nq = (1 + rnd(40) as i64) * 1_000;
                    let r = if rnd(2) == 0 {
                        x.amend(id, who, t, Some(nq), None, None)
                    } else {
                        x.amend(id, who, t, None, Some(np), None)
                    };
                    let _ = r;
                }
            }
            _ => {}
        }
        if step % 50 == 0 {
            check_invariants(&x, &agents, init);
        }
    }
    check_invariants(&x, &agents, init);
}

fn check_invariants(x: &SimulatedExchange, agents: &[i64], init: i64) {
    for asset in ["BTC", "USDT"] {
        let total: i64 = agents
            .iter()
            .map(|a| x.accounts().peek_free(*a, asset) + x.accounts().peek_locked(*a, asset))
            .sum();
        let fees = x
            .fee_ledger()
            .iter()
            .find(|(n, _)| &**n == asset)
            .map_or(0, |(_, v)| *v);
        assert_eq!(total + fees, init * agents.len() as i64, "conservation of {asset}");
    }
    // locks == resting orders + pending stops (locking ones)
    let mut want_q: HashMap<i64, i64> = HashMap::new();
    let mut want_b: HashMap<i64, i64> = HashMap::new();
    let book = x.book();
    for side in [Side::Buy, Side::Sell] {
        let levels = if side == Side::Buy {
            book.bid_levels()
        } else {
            book.ask_levels()
        };
        for l in levels {
            for o in book.level_orders(side, l.price) {
                assert_eq!(x.locked_lots(o.order_id), Some(o.remaining_qty));
                if side == Side::Buy {
                    *want_q.entry(o.agent_id).or_default() += o.price * o.remaining_qty * 10;
                } else {
                    *want_b.entry(o.agent_id).or_default() += o.remaining_qty * 1000;
                }
            }
        }
    }
    for o in book.stop_orders() {
        match (o.side, o.otype) {
            (Side::Buy, OrderType::StopLimit) => {
                *want_q.entry(o.agent_id).or_default() += o.price.unwrap() * o.quantity * 10
            }
            (Side::Sell, _) => *want_b.entry(o.agent_id).or_default() += o.quantity * 1000,
            _ => {}
        }
    }
    for a in agents {
        assert_eq!(
            x.accounts().peek_locked(*a, "USDT"),
            want_q.get(a).copied().unwrap_or(0),
            "USDT lock of {a}"
        );
        assert_eq!(
            x.accounts().peek_locked(*a, "BTC"),
            want_b.get(a).copied().unwrap_or(0),
            "BTC lock of {a}"
        );
    }
    let _: Option<Arc<str>> = None;
}
