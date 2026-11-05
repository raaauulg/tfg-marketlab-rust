use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use marketlab_core::kernel::*;
use marketlab_core::types::*;
use std::collections::HashMap;
use std::sync::Arc;

const SYM: &str = "BTCUSDT";

fn exch() -> SimulatedExchange {
    let params = SymbolParams {
        symbol: SYM.into(),
        base_asset: "BTC".into(),
        quote_asset: "USDT".into(),
        base_units_per_lot: 1000,
        quote_units_per_notional: 10,
        min_notional_native: 50_000_000,
    };
    SimulatedExchange::new(
        params,
        FeeSchedule::from_bps(10, 10).unwrap(),
        HashMap::new(),
        StpMode::ExpireMaker,
    )
}

fn const_sampler(ns: i64) -> Sampler {
    Sampler::random(
        LatencyProfile {
            inbound: LatencyDist::Constant(ns),
            outbound: LatencyDist::Constant(ns),
        },
        marketlab_core::rng::stream_rng(1, "t", 0, "l"),
    )
}

fn cfg(sampler: Sampler) -> HostConfig {
    let mut c = HostConfig::new(sampler);
    c.quote = 1_000_000_000_000_000;
    c.base = 1_000_000_000_000;
    c
}

fn sub(kind: MarketDataKind, ms: Option<i64>) -> Action {
    Action::Subscribe(Subscribe::new(Arc::from(SYM), kind, ms))
}

fn limit(side: Side, price: i64, qty: i64) -> Action {
    Action::Submit(Box::new(SubmitOrder {
        client_order_id: "c".into(),
        symbol: SYM.into(),
        side,
        otype: OrderType::Limit,
        quantity: qty,
        price: Some(price),
        stop_price: None,
        time_in_force: Some(TimeInForce::Gtc),
        post_only: false,
        stp_mode: None,
    }))
}

fn market_buy(qty: i64) -> Action {
    Action::Submit(Box::new(SubmitOrder {
        client_order_id: "m".into(),
        symbol: SYM.into(),
        side: Side::Buy,
        otype: OrderType::Market,
        quantity: qty,
        price: None,
        stop_price: None,
        time_in_force: None,
        post_only: false,
        stp_mode: None,
    }))
}

const OBS: i64 = 1;
const MAKER: i64 = 2;
const TAKER: i64 = 3;

/// Observer (id 1) with `observer_script`, plus silent maker (2) and taker (3), constant 1000 ns
/// latencies, all log in memory.
fn world(observer_script: Vec<Vec<Action>>, obs_cfg: impl FnOnce(&mut HostConfig)) -> Kernel {
    world_lat(observer_script, obs_cfg, 1000)
}

fn world_lat(observer_script: Vec<Vec<Action>>, obs_cfg: impl FnOnce(&mut HostConfig), taker_lat: i64) -> Kernel {
    let mut k = Kernel::new(exch(), EventLog::new(LogSink::Memory));
    let mut c = cfg(const_sampler(1000));
    obs_cfg(&mut c);
    k.host(OBS, Agent::Scripted(ScriptedAgent::new(observer_script).recording()), c)
        .unwrap();
    k.host(
        MAKER,
        Agent::Scripted(ScriptedAgent::default()),
        cfg(const_sampler(1000)),
    )
    .unwrap();
    k.host(
        TAKER,
        Agent::Scripted(ScriptedAgent::default()),
        cfg(const_sampler(taker_lat)),
    )
    .unwrap();
    k
}

fn kinds(k: &Kernel, kind: LogKind) -> Vec<(i64, i64)> {
    k.log()
        .records()
        .iter()
        .filter(|r| r.kind == kind && r.recipient_id == OBS)
        .map(|r| (r.time_ns, r.seq))
        .collect()
}

fn seen_quotes(k: &Kernel) -> Vec<L1Quote> {
    let Some(Agent::Scripted(a)) = k.agent(OBS) else {
        panic!()
    };
    a.seen
        .iter()
        .filter_map(|s| match s {
            Seen::Market(MarketEvent::L1(q)) => Some(*q),
            _ => None,
        })
        .collect()
}

#[test]
fn l1_delivery_and_unchanged_quote_suppression() {
    let mut k = world(vec![vec![sub(MarketDataKind::L1, None)]], |_| {});
    k.schedule_external(10, MAKER, vec![limit(Side::Buy, 8_000_000, 100)])
        .unwrap();
    // deeper level: deltas but the best bid (price and quantity) is unchanged -> suppressed
    k.schedule_external(20, MAKER, vec![limit(Side::Buy, 7_999_000, 100)])
        .unwrap();
    k.run(1_000_000);
    let t: Vec<i64> = kinds(&k, LogKind::AgentL1Quote).iter().map(|x| x.0).collect();
    assert_eq!(t, vec![2010]);
    assert_eq!(seen_quotes(&k).len(), 1);
    let q = seen_quotes(&k)[0];
    assert_eq!(
        (q.bid_price, q.bid_qty, q.ask_price, q.time_ns),
        (Some(8_000_000), 100, None, 1010)
    );
}

#[test]
fn price_changes_only_filters_quantity_changes() {
    let mut k = world(vec![vec![sub(MarketDataKind::L1, None)]], |c| {
        c.l1_price_changes_only = true
    });
    k.schedule_external(10, MAKER, vec![limit(Side::Buy, 8_000_000, 100)])
        .unwrap();
    k.schedule_external(20, MAKER, vec![limit(Side::Buy, 8_000_000, 50)])
        .unwrap(); // qty only
    k.schedule_external(30, MAKER, vec![limit(Side::Buy, 8_000_010, 50)])
        .unwrap(); // price change
    k.run(1_000_000);
    let qs = seen_quotes(&k);
    assert_eq!(qs.len(), 2);
    assert_eq!(qs[1].bid_price, Some(8_000_010));
}

#[test]
fn l1_conflation_hold_replace_flush() {
    let ms = 1_000_000;
    let mut k = world(vec![vec![sub(MarketDataKind::L1, None)]], |c| {
        c.l1_min_interval_ns = 10 * ms
    });
    // arrivals at 1_000+1000*... : external at t -> arrival t+1000 (maker inbound)
    k.schedule_external(ms, MAKER, vec![limit(Side::Buy, 8_000_000, 100)])
        .unwrap(); // arrives 1_001_000: due
    k.schedule_external(2 * ms, MAKER, vec![limit(Side::Buy, 8_000_010, 100)])
        .unwrap(); // held, flush armed
    k.schedule_external(3 * ms, MAKER, vec![limit(Side::Buy, 8_000_020, 100)])
        .unwrap(); // replaces held
    k.run(100 * ms);
    let recs = k.log().records();
    let l1: Vec<i64> = recs
        .iter()
        .filter(|r| r.kind == LogKind::AgentL1Quote)
        .map(|r| r.time_ns)
        .collect();
    // immediate at arrival+1000; flush at last(=1_001_000)+10ms, delivered +1000
    assert_eq!(l1, vec![ms + 2000, ms + 1000 + 10 * ms + 1000]);
    let fl: Vec<_> = recs.iter().filter(|r| r.kind == LogKind::KernelL1Flush).collect();
    assert_eq!(fl.len(), 1);
    assert_eq!(fl[0].time_ns, ms + 1000 + 10 * ms);
    assert_eq!(fl[0].payload_json, r#"{"delivered":true,"symbol":"BTCUSDT"}"#);
    let qs = seen_quotes(&k);
    assert_eq!(qs.len(), 2);
    assert_eq!(qs[1].bid_price, Some(8_000_020)); // latest held value; keeps derivation time
    assert_eq!(qs[1].time_ns, 3 * ms + 1000);
}

#[test]
fn stale_flush_is_logged_not_delivered() {
    let ms = 1_000_000;
    let mut k = world(vec![vec![sub(MarketDataKind::L1, None)]], |c| {
        c.l1_min_interval_ns = 10 * ms
    });
    k.schedule_external(ms, MAKER, vec![limit(Side::Buy, 8_000_000, 100)])
        .unwrap(); // due
    k.schedule_external(2 * ms, MAKER, vec![limit(Side::Buy, 8_000_010, 100)])
        .unwrap(); // held; flush @ 11.001ms
    k.schedule_external(25 * ms, MAKER, vec![limit(Side::Buy, 8_000_020, 100)])
        .unwrap(); // after the flush
    k.run(100 * ms);
    let flushes: Vec<_> = k
        .log()
        .records()
        .iter()
        .filter(|r| r.kind == LogKind::KernelL1Flush)
        .collect();
    assert_eq!(flushes.len(), 1); // the 25 ms quote is due at once (>= interval since flush delivery at 11.001 ms)
    assert_eq!(seen_quotes(&k).len(), 3);
    // now a quote that is due immediately while a flush is armed makes that flush stale
    // The third quote arrives exactly at the flush instant but was enqueued earlier (slow agent), so
    // it pops first and, being due (>= interval), clears the hold.
    let mut k = world_lat(
        vec![vec![sub(MarketDataKind::L1, None)]],
        |c| c.l1_min_interval_ns = 10 * ms,
        9_501_000,
    );
    k.schedule_external(ms, MAKER, vec![limit(Side::Buy, 8_000_000, 100)])
        .unwrap(); // due, last=1.001ms
    k.schedule_external(2 * ms, MAKER, vec![limit(Side::Buy, 8_000_010, 100)])
        .unwrap(); // held, flush@11.001ms
    k.schedule_external(1_500_000, TAKER, vec![limit(Side::Buy, 8_000_020, 100)])
        .unwrap(); // arrives 11.001ms, seq < flush
    k.run(100 * ms);
    let fl: Vec<_> = k
        .log()
        .records()
        .iter()
        .filter(|r| r.kind == LogKind::KernelL1Flush)
        .map(|r| r.payload_json.clone())
        .collect();
    // the immediate quote (due, inclusive) cleared the hold; its flush is stale
    assert_eq!(fl, vec![r#"{"delivered":false,"symbol":"BTCUSDT"}"#.to_string()]);
    assert_eq!(seen_quotes(&k).len(), 2);
}

#[test]
fn l2_windows_through_kernel() {
    let ms = 1_000_000;
    let mut k = world(vec![vec![sub(MarketDataKind::L2, Some(10))]], |_| {});
    for (t, p) in [(ms, 8_000_000), (2 * ms, 7_999_000), (12 * ms, 7_998_000)] {
        k.schedule_external(t, MAKER, vec![limit(Side::Buy, p, 100)]).unwrap();
    }
    k.run(100 * ms);
    let l2: Vec<i64> = kinds(&k, LogKind::AgentL2Delta).iter().map(|x| x.0).collect();
    // 1st delivered alone at arrival(1.001ms)+1000; 2nd held; 3rd crosses the window: both, same instant
    assert_eq!(l2, vec![ms + 2000, 12 * ms + 2000, 12 * ms + 2000]);
}

#[test]
fn trade_floor_is_monotonic_per_recipient() {
    let ms = 1_000_000;
    let mut k = Kernel::new(exch(), EventLog::new(LogSink::Memory));
    // observer: trades only; outbound draws 5 ms then 1 ms (one per batch that reaches it)
    let lat = ScriptedLatency::new(vec![(Dir::Outbound, 5 * ms), (Dir::Outbound, ms)]);
    k.host(
        OBS,
        Agent::Scripted(ScriptedAgent::new(vec![vec![sub(MarketDataKind::Trades, None)]])),
        cfg(Sampler::Scripted(lat)),
    )
    .unwrap();
    k.host(
        MAKER,
        Agent::Scripted(ScriptedAgent::default()),
        cfg(const_sampler(1000)),
    )
    .unwrap();
    k.host(
        TAKER,
        Agent::Scripted(ScriptedAgent::default()),
        cfg(const_sampler(1000)),
    )
    .unwrap();
    k.schedule_external(10, MAKER, vec![limit(Side::Sell, 8_000_000, 100)])
        .unwrap();
    k.schedule_external(ms, TAKER, vec![market_buy(1)]).unwrap(); // arrives 1.001ms -> would deliver 6.001ms
    k.schedule_external(2 * ms, TAKER, vec![market_buy(1)]).unwrap(); // arrives 2.001ms -> 3.001ms, clamped
    k.run(100 * ms);
    let t: Vec<i64> = kinds(&k, LogKind::AgentTrade).iter().map(|x| x.0).collect();
    assert_eq!(t, vec![ms + 1000 + 5 * ms, ms + 1000 + 5 * ms]);
}

#[test]
fn external_resume_exclusive_bound_and_undeliverable() {
    let mut k = world(vec![], |_| {});
    // cancel of an unknown order: report goes to agent -1 (not hosted) -> undeliverable, no draw
    k.schedule_external(
        100,
        MAKER,
        vec![Action::Cancel {
            symbol: SYM.into(),
            order_id: 999,
        }],
    )
    .unwrap();
    k.run(1100); // arrival is at exactly 1100: exclusive bound leaves it queued
    assert!(k.log().records().iter().all(|r| r.kind != LogKind::ExchangeCancelOrder));
    k.run(1101);
    let recs = k.log().records();
    let r = recs[recs.len() - 2].clone();
    assert_eq!(
        (r.kind, r.time_ns, r.sender_id, r.recipient_id),
        (LogKind::ExchangeCancelOrder, 1100, MAKER, -2)
    );
    let r = k.log().records().last().unwrap();
    assert_eq!(
        (r.kind, r.time_ns, r.sender_id, r.recipient_id),
        (LogKind::Undeliverable, 1100, -2, -1)
    );
    assert_eq!(r.payload_json, r#"{"reason":"unknown_recipient"}"#);
    // time travel is rejected
    assert!(k.schedule_external(5, MAKER, vec![]).is_err());
    assert!(k
        .host(77, Agent::Scripted(ScriptedAgent::default()), cfg(const_sampler(1)))
        .is_err());
}

#[test]
fn slicing_and_clone_do_not_change_the_hash() {
    let ms = 1_000_000;
    let build = || {
        let mut k = world(
            vec![vec![sub(MarketDataKind::L1, None), sub(MarketDataKind::Trades, None)]],
            |c| c.l1_min_interval_ns = 5 * ms,
        );
        for i in 0..50i64 {
            let p = 8_000_000 + (i % 7) * 10;
            k.schedule_external(ms + i * 300_000, MAKER, vec![limit(Side::Sell, p, 10)])
                .unwrap();
            k.schedule_external(ms + i * 310_000, TAKER, vec![market_buy(3)])
                .unwrap();
        }
        k
    };
    let mut whole = build();
    whole.run(200 * ms);
    let mut sliced = build();
    for i in 1..=2000 {
        sliced.run(i * 100_000);
    }
    assert_eq!(whole.log().log_hash(), sliced.log().log_hash());
    assert!(whole.log().event_count() > 100);
    let mut a = build();
    a.run(10 * ms);
    let mut b = a.clone();
    a.run(200 * ms);
    b.run(200 * ms);
    assert_eq!(a.log().log_hash(), b.log().log_hash());
    assert_eq!(a.log().log_hash(), whole.log().log_hash());
}

#[test]
fn timers_are_not_cancelled_and_one_inbound_draw_per_callback() {
    let mut k = Kernel::new(exch(), EventLog::new(LogSink::Memory));
    // two submits in one callback share a single inbound draw; rearming a timer fires twice
    let lat = ScriptedLatency::new(vec![(Dir::Inbound, 500), (Dir::Outbound, 7), (Dir::Outbound, 7)]);
    let script = vec![vec![
        Action::SetTimer {
            timer_id: "w".into(),
            delay_ns: 50,
        },
        Action::SetTimer {
            timer_id: "w".into(),
            delay_ns: 50,
        },
        limit(Side::Buy, 8_000_000, 100),
        limit(Side::Buy, 7_999_000, 100),
    ]];
    k.host(
        OBS,
        Agent::Scripted(ScriptedAgent::new(script)),
        cfg(Sampler::Scripted(lat)),
    )
    .unwrap();
    k.run(10_000);
    let recs = k.log().records();
    let timers = recs.iter().filter(|r| r.kind == LogKind::AgentTimerFired).count();
    assert_eq!(timers, 2);
    let arr: Vec<i64> = recs
        .iter()
        .filter(|r| r.kind == LogKind::ExchangeSubmitOrder)
        .map(|r| r.time_ns)
        .collect();
    assert_eq!(arr, vec![500, 500]);
    // each submit's reports reach the agent after one outbound draw per fan_out
    let er: Vec<i64> = recs
        .iter()
        .filter(|r| r.kind == LogKind::AgentExecutionReport)
        .map(|r| r.time_ns)
        .collect();
    assert_eq!(er, vec![507, 507]);
}
