use super::*;
use crate::common::*;
use marketlab_config::resolve::{ResolvedChartist, ResolvedFundamentalist, ResolvedNoise, ResolvedZi};
use marketlab_config::{AgentKind, Dist};
use marketlab_core::kernel::Action;
use marketlab_core::types::*;
use rand::SeedableRng;

const P0: i64 = 1_000_000;

fn consts(id: i64) -> Consts {
    Consts {
        agent_id: id,
        symbol: Arc::from("BTCUSDT"),
        base_asset: Arc::from("BTC"),
        upl: 1000,
        min_notional_ticks: 50_000,
        start_price_ticks: P0,
        lot_value: 1e-6,
        lot_ratio: Some((1, 1_000_000)),
    }
}

fn rng(seed: u64) -> Rng {
    Rng::seed_from_u64(seed)
}

fn zi_params() -> ResolvedZi {
    ResolvedZi {
        wakeup_rate_per_s: Dist::Constant(2.0),
        p_limit: 0.0,
        p_market: 1.0,
        p_cancel: 0.0,
        price_offset_bps: Dist::Constant(10.0),
        size_lots: Dist::Constant(5.0),
        max_open_orders: 3,
        inventory_limit_lots: 1000,
        no_resting_limits: false,
        market_size_lots: None,
        intensity_coupling: None,
        metaorders: None,
    }
}

fn zi(p: ResolvedZi) -> ZeroIntelligenceAgent {
    let mut a = ZeroIntelligenceAgent::new(consts(3), Arc::new(p), rng(1), None, None);
    a.set_l1(Some(P0 - 50), Some(P0 + 50));
    a
}

fn submitted(a: &Action) -> &marketlab_core::kernel::SubmitOrder {
    match a {
        Action::Submit(s) => s,
        other => panic!("not a submit: {other:?}"),
    }
}

fn report(oid: i64, cid: &str, st: OrderStatus, last: i64, cum: i64, rem: i64) -> ExecutionReport {
    ExecutionReport {
        order_id: oid,
        client_order_id: Arc::from(cid),
        agent_id: 0,
        symbol: Arc::from("BTCUSDT"),
        status: st,
        time_ns: 0,
        last_filled_qty: last,
        last_filled_price: None,
        cumulative_filled_qty: cum,
        remaining_qty: rem,
        fee_paid: 0,
        fee_asset: None,
        reason: None,
        trade_id: None,
        replaces_order_id: None,
    }
}

// ----------------------------------------------------------------------------------- ZI

#[test]
fn zi_market_branch_sends_market_order_with_cid() {
    let mut a = zi(zi_params());
    let mut out = vec![];
    a.decide(&mut out);
    assert_eq!(out.len(), 1);
    let s = submitted(&out[0]);
    assert_eq!(
        (s.otype, s.quantity, s.price, s.time_in_force),
        (OrderType::Market, 5, None, None)
    );
    assert_eq!(&*s.client_order_id, "zi-3-1");
    assert_eq!(&*s.symbol, "BTCUSDT");
}

#[test]
fn zi_total_zero_draws_nothing() {
    let mut p = zi_params();
    p.p_market = 0.0;
    let mut a = zi(p);
    let before = a.clone();
    let mut out = vec![];
    a.decide(&mut out);
    assert!(out.is_empty());
    // no draw consumed: the next wake-up delay is the same as the untouched clone's
    let mut b = before;
    let (mut o1, mut o2) = (vec![], vec![]);
    a.wake(0, &mut o1);
    b.wake(0, &mut o2);
    assert_eq!(o1, o2);
}

#[test]
fn zi_wake_ends_with_wakeup_timer() {
    let mut a = zi(zi_params());
    let mut out = vec![];
    a.wake(123, &mut out);
    assert!(
        matches!(out.last().unwrap(), Action::SetTimer { timer_id, delay_ns } if &**timer_id == "wakeup" && *delay_ns >= 1)
    );
    assert_eq!(out.len(), 2);
}

#[test]
fn zi_limit_price_offset_and_no_resting() {
    let mut p = zi_params();
    p.p_market = 0.0;
    p.p_limit = 1.0;
    // 10 bps of 999_950 / 1_000_050 is 1000 (rounded half-even)
    let mut a = zi(p.clone());
    let mut seen_buy = false;
    let mut seen_sell = false;
    for _ in 0..40 {
        let mut out = vec![];
        a.decide(&mut out);
        if out.is_empty() {
            continue;
        }
        let s = submitted(&out[0]);
        assert_eq!(
            (s.otype, s.time_in_force, s.quantity),
            (OrderType::Limit, Some(TimeInForce::Gtc), 5)
        );
        match s.side {
            Side::Buy => {
                assert_eq!(s.price, Some(P0 - 50 - 1000));
                seen_buy = true;
            }
            Side::Sell => {
                assert_eq!(s.price, Some(P0 + 50 + 1000));
                seen_sell = true;
            }
        }
        // finish the order so max_open_orders does not bind
        let cid = s.client_order_id.to_string();
        a.book_mut().on_report(&report(7, &cid, OrderStatus::Canceled, 0, 0, 0));
    }
    assert!(seen_buy && seen_sell);

    // no_resting_limits: a passive price does nothing; a crossing one goes IOC
    p.no_resting_limits = true;
    let mut a = zi(p.clone());
    for _ in 0..20 {
        let mut out = vec![];
        a.decide(&mut out);
        assert!(out.is_empty(), "passive limit must be dropped");
    }
    p.price_offset_bps = Dist::Constant(-20.0); // 20 bps inside the book: crosses
    let mut a = zi(p);
    let mut out = vec![];
    for _ in 0..10 {
        a.decide(&mut out);
    }
    assert!(!out.is_empty());
    for act in &out {
        let s = submitted(act);
        assert_eq!(s.time_in_force, Some(TimeInForce::Ioc));
        assert_eq!(s.otype, OrderType::Limit);
    }
}

#[test]
fn zi_limit_respects_max_open_and_cancel_picks_open_order() {
    let mut p = zi_params();
    p.p_market = 0.0;
    p.p_limit = 1.0;
    p.max_open_orders = 2;
    let mut a = zi(p);
    for i in 0..2 {
        a.book_mut()
            .on_report(&report(10 + i, "other", OrderStatus::Accepted, 0, 0, 4));
    }
    let mut out = vec![];
    for _ in 0..10 {
        a.decide(&mut out);
    }
    assert!(out.is_empty(), "max_open_orders reached");

    let mut p = zi_params();
    p.p_market = 0.0;
    p.p_cancel = 1.0;
    let mut a = zi(p);
    a.decide(&mut out);
    assert!(out.is_empty(), "nothing to cancel, no action");
    a.book_mut()
        .on_report(&report(10, "other", OrderStatus::Accepted, 0, 0, 4));
    a.book_mut()
        .on_report(&report(11, "other2", OrderStatus::Accepted, 0, 0, 4));
    let mut ids = std::collections::HashSet::new();
    for _ in 0..60 {
        let mut o = vec![];
        a.decide(&mut o);
        match &o[0] {
            Action::Cancel { order_id, symbol } => {
                assert_eq!(&**symbol, "BTCUSDT");
                ids.insert(*order_id);
            }
            x => panic!("{x:?}"),
        }
    }
    assert_eq!(ids, [10, 11].into_iter().collect());
}

#[test]
fn zi_inventory_clip_and_market_without_quote() {
    let mut p = zi_params();
    p.inventory_limit_lots = 3; // room 3 < size 5: clipped to 3 (min lots 1 at price ~P0)
    let mut a = zi(p.clone());
    let mut out = vec![];
    a.decide(&mut out);
    assert_eq!(submitted(&out[0]).quantity, 3);
    // while 3 lots are pending, the same side has no room
    let mut a2 = zi(p);
    let mut out = vec![];
    let mut sides = vec![];
    for _ in 0..30 {
        a2.decide(&mut out);
    }
    for act in &out {
        let s = submitted(act);
        sides.push((s.side, s.quantity));
    }
    // never more than 3 lots net in one direction
    let net: i64 = sides
        .iter()
        .map(|(sd, q)| if *sd == Side::Buy { *q } else { -*q })
        .sum();
    assert!(net.abs() <= 3 + 3, "net exposure {net}");

    // clipped market order without a known opposite quote: nothing
    let mut p = zi_params();
    p.inventory_limit_lots = 3;
    let mut a = ZeroIntelligenceAgent::new(consts(1), Arc::new(p), rng(5), None, None);
    let mut out = vec![];
    a.decide(&mut out);
    assert!(out.is_empty());
}

#[test]
fn zi_market_size_notional_empirical_floor_is_min_lots() {
    let mut p = zi_params();
    p.market_size_lots = Some(Dist::Empirical { grid: vec![0.3; 1001] });
    p.size_lots = Dist::Constant(9.0);
    p.inventory_limit_lots = 1000;
    let mut a = ZeroIntelligenceAgent::new(consts(2), Arc::new(p), rng(5), None, None);
    a.set_l1(Some(1_000), Some(2_000)); // min lots at ask 2000 = ceil(50000/2000) = 25
    let mut out = vec![];
    for _ in 0..8 {
        a.decide(&mut out);
    }
    assert!(!out.is_empty());
    for act in &out {
        let s = submitted(act);
        let opp = if s.side == Side::Buy { 2_000 } else { 1_000 };
        assert_eq!(s.quantity, ceil_div(50_000, opp));
    }
}

fn meta_params(l_max: i64, alpha: f64) -> Arc<MetaParams> {
    let cfg = marketlab_config::MetaordersConfig {
        alpha,
        l_max,
        child_rate_per_s: 4.0,
        aggressor_sizes: marketlab_config::FileRef {
            path: String::new(),
            sha256: String::new(),
        },
    };
    Arc::new(MetaParams::new(&cfg, Arc::new(vec![20.0; 1001]))) // 20 USDT
}

#[test]
fn zi_metaorder_child_and_timer() {
    let mut p = zi_params();
    p.p_market = 1.0;
    let meta = MetaFlow::new(meta_params(3, 1.5));
    let mut a = ZeroIntelligenceAgent::new(consts(4), Arc::new(p), rng(9), None, Some(meta));
    a.set_l1(Some(P0 - 50), Some(P0 + 50));
    let mut got_child = false;
    for _ in 0..400 {
        let mut out = vec![];
        a.decide(&mut out);
        if out.is_empty() {
            continue;
        }
        let o = submitted(&out[0]);
        // notional 20 USDT at mid 1e6 ticks, lot_value 1e-6 => 20 lots (min lots = 1)
        assert_eq!(o.quantity, 20);
        assert_eq!(o.otype, OrderType::Market);
        got_child = true;
        if let Some(Action::SetTimer { timer_id, .. }) = out.get(1) {
            assert_eq!(&**timer_id, "meta_child");
            // the parent continues: the timer sends the next child
            let mut o2 = vec![];
            a.meta_child(&mut o2);
            assert!(matches!(o2[0], Action::Submit(_)));
        }
        break;
    }
    assert!(got_child);
}

// -------------------------------------------------------------------------------- Noise

fn noise_params() -> ResolvedNoise {
    ResolvedNoise {
        wakeup_rate_per_s: Dist::Constant(1.0),
        size_lots: Dist::Constant(7.0),
        inventory_limit_lots: 10,
        reference_price_ticks: P0,
        intensity_coupling: None,
        metaorders: None,
    }
}

#[test]
fn noise_market_orders_both_sides_and_inventory_limit() {
    let mut a = NoiseTrader::new(consts(8), Arc::new(noise_params()), rng(2), None, None);
    let mut buys = 0;
    let mut sells = 0;
    let mut out = vec![];
    for _ in 0..200 {
        let mut o = vec![];
        a.decide(&mut o);
        for act in o {
            let s = submitted(&act);
            assert_eq!(s.otype, OrderType::Market);
            assert!(s.quantity >= 1 && s.quantity <= 7);
            assert!(s.client_order_id.starts_with("noise-8-"));
            // report a full fill so that exposure is released
            let q = s.quantity;
            let (sd, cid) = (s.side, s.client_order_id.to_string());
            a.book_mut().on_report(&report(1, &cid, OrderStatus::Filled, q, q, 0));
            if sd == Side::Buy {
                buys += 1
            } else {
                sells += 1
            }
            out.push(q);
        }
        assert!(a.position().abs() <= 10, "position {}", a.position());
        assert!(a.base_units().abs() <= 10_000);
    }
    assert!(buys > 20 && sells > 20);
    assert!(out.contains(&7));
}

#[test]
fn noise_metaorder_single_child_ends_without_timer() {
    let mut p = noise_params();
    p.size_lots = Dist::Constant(1.0);
    p.inventory_limit_lots = 100;
    // l_max = 1: E[L] = 1, p_start = 1, one child per parent
    let meta = MetaFlow::new(meta_params(1, 1.756));
    let mut a = NoiseTrader::new(consts(5), Arc::new(p), rng(3), None, Some(meta));
    let mut out = vec![];
    a.decide(&mut out);
    assert_eq!(out.len(), 1, "child and no timer: {out:?}");
    let s = submitted(&out[0]);
    assert_eq!(s.quantity, 20); // 20 USDT / (1e6 ticks * 1e-6)
    a.meta_child(&mut out); // not active any more: nothing
    assert_eq!(out.len(), 1);
}

// ----------------------------------------------------------------------------- Chartist

fn chartist_params() -> ResolvedChartist {
    ResolvedChartist {
        wakeup_rate_per_s: Dist::Constant(1.0),
        fast_ema_s: Dist::Constant(1.0),
        slow_ema_s: Dist::Constant(10.0),
        signal_scale_ticks: 100,
        size_lots: Dist::Constant(4.0),
        inventory_limit_lots: 100,
        intensity_coupling: None,
    }
}

fn l1(bid: Option<i64>, ask: Option<i64>, t: i64) -> L1Quote {
    L1Quote {
        bid_price: bid,
        bid_qty: 1,
        ask_price: ask,
        ask_qty: 1,
        time_ns: t,
    }
}

#[test]
fn chartist_ewma_and_signal_direction() {
    let mut a = Chartist::new(consts(6), Arc::new(chartist_params()), rng(4), None);
    assert_eq!(a.half_lives_ns(), (1_000_000_000, 10_000_000_000));
    let mut out = vec![];
    a.decide(&mut out);
    assert!(out.is_empty(), "no EMA yet");
    a.on_l1(&l1(Some(1000), None, 5)); // unilateral: ignored
    assert_eq!(a.emas(), (None, None));
    a.on_l1(&l1(Some(1000), Some(1002), 100)); // init at mid 1001
    assert_eq!(a.emas(), (Some(1001.0), Some(1001.0)));
    a.on_l1(&l1(Some(2000), Some(2002), 100)); // dt = 0: ignored entirely
    assert_eq!(a.emas(), (Some(1001.0), Some(1001.0)));
    a.decide(&mut out);
    assert!(out.is_empty(), "flat signal");
    // price jumps up one fast half-life later: fast moves by 1/2 of the gap, slow by 1 - 2^-0.1
    a.on_l1(&l1(Some(1100), Some(1102), 100 + 1_000_000_000));
    let (f, s) = a.emas();
    assert!((f.unwrap() - (1001.0 + 0.5 * 100.0)).abs() < 1e-9);
    assert!((s.unwrap() - (1001.0 + (1.0 - 2f64.powf(-0.1)) * 100.0)).abs() < 1e-9);
    a.decide(&mut out);
    let o = submitted(&out[0]);
    assert_eq!(o.side, Side::Buy);
    assert_eq!(o.otype, OrderType::Market);
    // signal ~ 43 ticks over scale 100 => multiplier 0.43; size floor(0.43 * 4) = 1
    assert_eq!(o.quantity, 1);
    assert!(o.client_order_id.starts_with("chart-6-"));
    // price falls below both averages: sell
    a.on_l1(&l1(Some(500), Some(502), 100 + 3_000_000_000));
    let mut out2 = vec![];
    a.decide(&mut out2);
    assert_eq!(submitted(&out2[0]).side, Side::Sell);
}

// ------------------------------------------------------------------------ Fundamentalist

fn fund_params() -> ResolvedFundamentalist {
    ResolvedFundamentalist {
        wakeup_rate_per_s: Dist::Constant(1.0),
        perception_noise_bps: Dist::Uniform { low: 0.5, high: 2.0 },
        threshold_bps: Dist::Constant(1.0),
        bps_to_ticks: 100.0, // P0/10000
        aggressiveness: 1.0,
        mispricing_scale_ticks: 500,
        size_lots: Dist::Constant(10.0),
        inventory_limit_lots: 100,
        position_target_full_ticks: None,
        position_target_band_lots: None,
    }
}

fn dummy_fund() -> Arc<Fundamental> {
    Arc::new(Fundamental::Grid {
        step_ns: 1_000_000_000,
        ticks: vec![P0; 10],
    })
}

fn fund(p: ResolvedFundamentalist, bias: i64) -> Fundamentalist {
    Fundamentalist::new(consts(9), Arc::new(p), rng(6), dummy_fund(), Some(bias))
}

#[test]
fn fundamentalist_threshold_rule_and_sizing() {
    let mut a = fund(fund_params(), 0);
    assert_eq!(a.threshold_ticks(), 100);
    let (bid, ask) = (P0 - 10, P0 + 10);
    let mut out = vec![];
    a.decide_with(P0 + 10 + 100, bid, ask, &mut out); // not strictly above ask + threshold
    a.decide_with(P0 - 10 - 100, bid, ask, &mut out); // not strictly below bid - threshold
    assert!(out.is_empty());
    a.decide_with(P0 + 10 + 101, bid, ask, &mut out);
    let s = submitted(&out[0]);
    assert_eq!((s.side, s.otype, s.price), (Side::Buy, OrderType::Market, None));
    // mid = P0, mispricing 111 / 500 = 0.222; floor(0.222 * 10) = 2
    assert_eq!(s.quantity, 2);
    assert_eq!(&*s.client_order_id, "fund-9-1");
    let mut out = vec![];
    a.decide_with(P0 - 10 - 5000, bid, ask, &mut out); // mult capped at 5 => 50 lots, room clip to 100
    let s = submitted(&out[0]);
    assert_eq!((s.side, s.quantity), (Side::Sell, 10 * 5));
}

#[test]
fn fundamentalist_passive_pricing_and_gtc() {
    let mut p = fund_params();
    p.aggressiveness = 0.5;
    let mut a = fund(p, 0);
    let (bid, ask) = (1000, 1011);
    // spread 11, aggr 0.5 -> 5.5 rounds half-even to 6 ... 5.5 -> 6, buy price = bid + 6
    let mut out = vec![];
    a.decide_with(10_000, bid, ask, &mut out);
    let s = submitted(&out[0]);
    assert_eq!(
        (s.side, s.otype, s.price, s.time_in_force),
        (Side::Buy, OrderType::Limit, Some(1006), Some(TimeInForce::Gtc))
    );
    // spread 5 -> 2.5 rounds to 2: sell price = ask - 2
    let mut out = vec![];
    a.decide_with(-10_000, 1000, 1005, &mut out);
    let s = submitted(&out[0]);
    assert_eq!((s.side, s.price), (Side::Sell, Some(1003)));
}

#[test]
fn fundamentalist_position_target_dead_band_and_reduction() {
    let mut p = fund_params();
    p.threshold_bps = Dist::Constant(0.0);
    p.inventory_limit_lots = 100;
    p.position_target_full_ticks = Some(1000);
    p.position_target_band_lots = Some(10);
    let mut a = fund(p, 0);
    let (bid, ask) = (P0 - 1, P0 + 1);
    // perceived = mid + 100 => gap2 = 200, target = floor((2*100*200 + 2000) / 4000) = 10 (floor(10.5))
    let mut out = vec![];
    a.decide_with(P0 + 100, bid, ask, &mut out);
    assert_eq!(out.len(), 1);
    let s = submitted(&out[0]);
    assert_eq!(s.side, Side::Buy);
    // size = min(cap 10, max(draw, floor)); draw = floor(min(101/500,5) * 10) = 2
    assert_eq!(s.quantity, 2);
    // 2 lots pending: delta = 8 < band 10 and the episode was opened above, keep trading
    let mut out = vec![];
    a.decide_with(P0 + 100, bid, ask, &mut out);
    assert_eq!(out.len(), 1);
    // target 0 now with pending 4 buys: sells to reduce?  perceived at mid: target 1 (floor 0.5)
    let mut b = fund(
        {
            let mut p = fund_params();
            p.position_target_full_ticks = Some(1000);
            p.position_target_band_lots = Some(10);
            p
        },
        0,
    );
    let mut out = vec![];
    b.decide_with(P0, bid, ask, &mut out);
    assert!(out.is_empty(), "in band: |delta| = 0 or <10");
    // long 50 lots (filled) and target 0: a reduction sells without any threshold
    b.book_mut().add_pending(Arc::from("fund-9-99"), Side::Buy, 50);
    b.book_mut()
        .on_report(&report(1, "fund-9-99", OrderStatus::Filled, 50, 50, 0));
    assert_eq!(b.position(), 50);
    let mut out = vec![];
    b.decide_with(P0, bid, ask, &mut out);
    let s = submitted(&out[0]);
    assert_eq!(s.side, Side::Sell);
    assert!(s.quantity <= 50);
}

#[test]
fn pairing_is_antithetic_and_odd_is_zero() {
    let p = fund_params();
    let b = pairing_biases(11, "fund", 5, &p);
    assert_eq!(b.len(), 5);
    assert_eq!(b[0], -b[1]);
    assert_eq!(b[2], -b[3]);
    assert_eq!(b[4], 0);
    assert!(b[0].abs() >= 50 && b[0].abs() <= 200);
    assert_eq!(b, pairing_biases(11, "fund", 5, &p));
    assert_ne!(b, pairing_biases(12, "fund", 5, &p));
}

// ----------------------------------------------------------------------------- build_agent

fn group(kind: AgentKind, params: ResolvedParams, count: i64) -> ResolvedGroup {
    ResolvedGroup {
        name: "g".into(),
        kind,
        type_name: kind.name().into(),
        count,
        latency: "x".into(),
        quote_balance_units: 0,
        base_balance_units: 0,
        fees: None,
        l1_min_interval_ns: 0,
        l1_price_changes_only: false,
        ordered_market_data: false,
        reference_feed_symbol: None,
        params,
    }
}

#[test]
fn build_agent_dispatch() {
    let env = AgentEnv::new(1, P0, "BTCUSDT", "BTC", 1000, 50_000, 1e-6, None);
    let g = group(
        AgentKind::ZeroIntelligence,
        ResolvedParams::ZeroIntelligence(zi_params()),
        2,
    );
    assert!(build_agent(&g, 0, 0, &env).unwrap().is_some());
    let g = group(AgentKind::Noise, ResolvedParams::Noise(noise_params()), 2);
    assert!(build_agent(&g, 1, 1, &env).unwrap().is_some());
    let g = group(AgentKind::Chartist, ResolvedParams::Chartist(chartist_params()), 2);
    assert!(build_agent(&g, 1, 1, &env).unwrap().is_some());
    let g = group(
        AgentKind::Fundamentalist,
        ResolvedParams::Fundamentalist(fund_params()),
        2,
    );
    assert!(build_agent(&g, 0, 0, &env).is_err(), "needs the fundamental");
    let env2 = AgentEnv::new(1, P0, "BTCUSDT", "BTC", 1000, 50_000, 1e-6, Some(dummy_fund()));
    assert!(build_agent(&g, 0, 0, &env2).unwrap().is_some());
    assert!(build_agent(&g, 2, 0, &env2).is_err());
}

#[test]
fn wakeup_distribution_by_agent_seed_is_independent_per_replica() {
    let env = AgentEnv::new(1, P0, "BTCUSDT", "BTC", 1000, 50_000, 1e-6, None);
    let mut p = noise_params();
    p.wakeup_rate_per_s = Dist::Lognormal {
        median: 0.2,
        sigma: 0.5,
    };
    let g = group(AgentKind::Noise, ResolvedParams::Noise(p.clone()), 3);
    let _ = build_agent(&g, 0, 0, &env).unwrap().unwrap();
    // the construction draw is a pure function of (seed, group, replica)
    let r0 = |rep| sample(&p.wakeup_rate_per_s, &mut stream_rng(1, "g", rep, "strategy"));
    assert_eq!(r0(0), r0(0));
    assert_ne!(r0(0), r0(1));
}

#[test]
fn lots_for_exact_ratio_and_fsum() {
    // exactly representable quotient: 10 USDT / (50_000 * 1e-7) = 2000 lots exactly
    assert_eq!(lots_for(10.0, 50_000, 1e-7, Some((1, 10_000_000))), 2000);
    // exact rational arithmetic: the double 0.03 is just below 3/100 (f64 division rounds up to 3)
    assert_eq!(lots_for(0.03, 1, 0.01, Some((1, 100))), 2);
    assert_eq!(lots_for(0.03, 1, 0.01, None), 3);
    assert_eq!(fsum([0.1; 10]), 1.0);
    assert_eq!(fsum([1e100, 1.0, -1e100]), 1.0);
}
