//! Deterministic scenarios with expected values computed by hand.
//!
//! Common setup (BTCUSDT-like): tick 0.01, step 1e-5, base_units_per_lot 1000, min notional
//! 5 USDT = 50_000_000 price_ticks x lots (min sendable at 8e6 = 7 lots), gamma 0.01 (gamma_int =
//! 1e-9), kappa 250/USDT (kappa_int 2.5), horizon 60 s, sigma 0.5 bp/sqrt(s) (400 ticks at 8e6),
//! constant quote size 40 lots, limit 150 lots. Then the A-S spread is
//! 1e-9*400^2*60 + 2e9*ln(1+4e-10) = 0.0096 + 0.8 = 0.8096 ticks and each lot of inventory moves
//! r by 0.0096 ticks: with the flat book bid 8_000_000 / ask 8_000_002 the quotes are
//! floor(8_000_001 - 0.4048) = 8_000_000 and ceil(8_000_001 + 0.4048) = 8_000_002.

use marketlab_agents_mm::ql::{self, Tag, BUY, SELL};
use marketlab_agents_mm::{MarketMaker, MmParams};
use marketlab_config::{Dist, FlowSource, ImpactShape};
use marketlab_core::kernel::{Action, MarketDataKind, MarketEvent, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use rand::SeedableRng;
use std::sync::Arc;

const MS: i64 = 1_000_000;

fn base() -> MmParams {
    MmParams {
        gamma: 0.01,
        kappa: 250.0,
        tick_size: 0.01,
        step_size: 0.00001,
        horizon_ns: 60_000_000_000,
        sigma_bps_per_sqrt_s: 0.5,
        quote_size_lots: Dist::Constant(40.0),
        inventory_limit_lots: 150,
        requote_interval_ns: 200 * MS,
        requote_on_mid_move_bps: 0.01, // 8 ticks at 8e6
        max_quote_distance_relative: 0.05,
        base_asset: Arc::from("BTC"),
        base_units_per_lot: 1000,
        min_notional_ticks: 50_000_000,
        ..MmParams::default()
    }
}

fn er(mut p: MmParams) -> MmParams {
    p.event_requote = true;
    p.requote_threshold_ticks = 2;
    p.min_requote_interval_ns = 100 * MS;
    p.fallback_interval_ns = 1000 * MS;
    p
}

fn ff(mut p: MmParams) -> MmParams {
    p = er(p);
    p.maker_only = true;
    p.flow_fair = true;
    p.flow_source = FlowSource::PublicTape;
    p.flow_impact_ticks = 4.0;
    p.flow_ref_lots = 50.0;
    p.flow_shape = ImpactShape::Sqrt;
    p.flow_cap = 2.0;
    p.fair_half_life_ns = None;
    p.fair_max_dev_ticks = Some(20.0);
    p.inventory_scale = 1.0;
    p
}

fn mm(p: MmParams) -> MarketMaker {
    MarketMaker::new(
        7,
        Arc::from("BTCUSDT"),
        rand_xoshiro::Xoshiro256PlusPlus::seed_from_u64(1),
        p,
    )
    .unwrap()
}

fn l1(t: i64, bid: Option<i64>, ask: Option<i64>) -> MarketEvent {
    MarketEvent::L1(L1Quote {
        bid_price: bid,
        bid_qty: if bid.is_some() { 10 } else { 0 },
        ask_price: ask,
        ask_qty: if ask.is_some() { 10 } else { 0 },
        time_ns: t,
    })
}

fn trade(t: i64, aggr: Side, qty: i64) -> MarketEvent {
    MarketEvent::Trade(Arc::new(PublicTrade {
        trade_id: 1,
        symbol: Arc::from("BTCUSDT"),
        price: 8_000_000,
        quantity: qty,
        time_ns: t,
        aggressor_side: aggr,
    }))
}

fn reftrade(t: i64, sym: &str, price: i64) -> MarketEvent {
    MarketEvent::Reference(Arc::new(ReferenceTrade {
        symbol: Arc::from(sym),
        time_ns: t,
        price,
        aggressor_side: Side::Buy,
    }))
}

fn rep(t: i64, oid: i64, coid: &str, status: OrderStatus) -> ExecutionReport {
    ExecutionReport {
        order_id: oid,
        client_order_id: Arc::from(coid),
        agent_id: 7,
        symbol: Arc::from("BTCUSDT"),
        status,
        time_ns: t,
        last_filled_qty: 0,
        last_filled_price: None,
        cumulative_filled_qty: 0,
        remaining_qty: 0,
        fee_paid: 0,
        fee_asset: None,
        reason: None,
        trade_id: None,
        replaces_order_id: None,
    }
}

fn accepted(t: i64, oid: i64, coid: &str, rem: i64) -> ExecutionReport {
    ExecutionReport {
        remaining_qty: rem,
        ..rep(t, oid, coid, OrderStatus::Accepted)
    }
}

fn sub(cid: &str, side: Side, qty: i64, price: i64, post_only: bool) -> Action {
    Action::Submit(Box::new(SubmitOrder {
        client_order_id: Arc::from(cid),
        symbol: Arc::from("BTCUSDT"),
        side,
        otype: OrderType::Limit,
        quantity: qty,
        price: Some(price),
        stop_price: None,
        time_in_force: Some(TimeInForce::Gtc),
        post_only,
        stp_mode: None,
    }))
}

fn amend(oid: i64, qty: i64, price: i64) -> Action {
    Action::Amend {
        symbol: Arc::from("BTCUSDT"),
        order_id: oid,
        new_quantity: Some(qty),
        new_price: Some(price),
    }
}

fn cancel(oid: i64) -> Action {
    Action::Cancel {
        symbol: Arc::from("BTCUSDT"),
        order_id: oid,
    }
}

fn timer(id: &str, d: i64) -> Action {
    Action::SetTimer {
        timer_id: Arc::from(id),
        delay_ns: d,
    }
}

fn subscribe(sym: &str, kind: MarketDataKind) -> Action {
    Action::Subscribe(Subscribe::new(Arc::from(sym), kind, None))
}

// ------------------------------------------------------------------------------- v1

#[test]
fn v1_initial_quote_mid_move_and_debounce() {
    let mut m = mm(base());
    assert_eq!(m.start_actions(), vec![subscribe("BTCUSDT", MarketDataKind::L1)]);
    // initial quote: bid 8_000_000, ask 8_000_002 (> bid pending + 1), 40 lots each
    let a = m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(
        a,
        vec![
            sub("mm-bid-7-1", Side::Buy, 40, 8_000_000, false),
            sub("mm-ask-7-2", Side::Sell, 40, 8_000_002, false),
            timer("requote", 200 * MS)
        ]
    );
    // in flight: a mid move does nothing on in-flight sides but still re-arms the timer
    assert!(m.handle_report(&accepted(3 * MS, 1000, "mm-bid-7-1", 40)).is_empty());
    assert!(m.handle_report(&accepted(3 * MS, 1001, "mm-ask-7-2", 40)).is_empty());
    // |5| < 8 ticks: nothing; stale and tied L1 dropped
    assert!(m
        .handle_market_data(&l1(50 * MS, Some(8_000_005), Some(8_000_007)))
        .is_empty());
    assert!(m
        .handle_market_data(&l1(50 * MS, Some(8_000_100), Some(8_000_102)))
        .is_empty());
    assert!(m
        .handle_market_data(&l1(40 * MS, Some(8_000_100), Some(8_000_102)))
        .is_empty());
    // |10| >= 8: amend both (mid 8_000_011: raw 8_000_010 / 8_000_012); guard 2 caps the bid at
    // the resting ask - 1 = 8_000_001
    let a = m.handle_market_data(&l1(100 * MS, Some(8_000_010), Some(8_000_012)));
    assert_eq!(
        a,
        vec![
            amend(1000, 40, 8_000_001),
            amend(1001, 40, 8_000_012),
            timer("requote", 200 * MS)
        ]
    );
    // the first (orphan) timer fires at 201 ms: 201 - 100 < 200 -> nothing
    assert!(m.handle_timer("requote", 201 * MS).is_empty());
    // amend outcomes: cancel-half then linked replacements
    assert!(m
        .handle_report(&rep(102 * MS, 1000, "mm-bid-7-1", OrderStatus::Canceled))
        .is_empty());
    assert!(m
        .handle_report(&ExecutionReport {
            replaces_order_id: Some(1000),
            ..accepted(102 * MS, 1002, "mm-bid-7-1", 40)
        })
        .is_empty());
    assert!(m
        .handle_report(&rep(102 * MS, 1001, "mm-ask-7-2", OrderStatus::Canceled))
        .is_empty());
    assert!(m
        .handle_report(&ExecutionReport {
            replaces_order_id: Some(1001),
            ..accepted(102 * MS, 1003, "mm-ask-7-2", 40)
        })
        .is_empty());
    assert_eq!(m.sides[BUY].order_id, Some(1002));
    assert_eq!(m.sides[BUY].confirmed_price, Some(8_000_001));
    // the second timer at 300 ms requotes; the ask now rests at 8_000_012, so the bid reaches 8_000_010
    let a = m.handle_timer("requote", 300 * MS);
    assert_eq!(
        a,
        vec![
            amend(1002, 40, 8_000_010),
            amend(1003, 40, 8_000_012),
            timer("requote", 200 * MS)
        ]
    );
    // same-instant debounce: an L1 at the requote instant never requotes again
    assert!(m
        .handle_market_data(&l1(300 * MS, Some(8_000_100), Some(8_000_102)))
        .is_empty());
    assert_eq!(m.warnings(), 0);
}

#[test]
fn quotes_are_clamped_to_the_market_band() {
    let mut p = base();
    p.max_quote_distance_relative = 1e-7; // band of ~0.8 tick around the throttled reference
    let mut m = mm(p);
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    m.handle_report(&accepted(3 * MS, 1000, "mm-bid-7-1", 40));
    m.handle_report(&accepted(3 * MS, 1001, "mm-ask-7-2", 40));
    // raw 8_000_020 / 8_000_022; reference still the 1 ms book (refresh only every 200 ms):
    // bid <= ceil(8e6 * (1 + 1e-7)) = 8_000_001; ask <= ceil(8_000_002 * (1 + 1e-7)) = 8_000_003
    let a = m.handle_market_data(&l1(50 * MS, Some(8_000_020), Some(8_000_022)));
    assert_eq!(
        a,
        vec![
            amend(1000, 40, 8_000_001),
            amend(1001, 40, 8_000_003),
            timer("requote", 200 * MS)
        ]
    );
}

#[test]
fn v1_maker_only_post_only_rejection_corrects_the_view() {
    let mut p = base();
    p.maker_only = true;
    let mut m = mm(p);
    let a = m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(a[0], sub("mm-bid-7-1", Side::Buy, 40, 8_000_000, true));
    assert_eq!(a[1], sub("mm-ask-7-2", Side::Sell, 40, 8_000_002, true));
    // the bid would have taken: the book held an ask <= 8_000_000
    let r = ExecutionReport {
        reason: Some(RejectReason::PostOnlyWouldTake),
        ..rep(3 * MS, 1000, "mm-bid-7-1", OrderStatus::Rejected)
    };
    assert!(m.handle_report(&r).is_empty());
    assert_eq!(m.post_only_rejections, 1);
    assert_eq!(m.view_ask, Some(8_000_000));
    assert_eq!(m.sides[BUY].order_id, None);
    assert!(!m.sides[BUY].inflight());
    // an older L1 (2 ms < 3 ms guard) updates the bid view only
    assert!(m
        .handle_market_data(&l1(2 * MS, Some(7_999_990), Some(8_000_012)))
        .is_empty());
    assert_eq!((m.view_bid, m.view_ask), (Some(7_999_990), Some(8_000_000)));
    // timer requote: bid bounded by view_ask - 1 = 7_999_999 (the ask is still in flight)
    let a = m.handle_timer("requote", 201 * MS);
    assert_eq!(
        a,
        vec![
            sub("mm-bid-7-3", Side::Buy, 40, 7_999_999, true),
            timer("requote", 200 * MS)
        ]
    );
    // a newer L1 lifts the guard
    m.handle_market_data(&l1(250 * MS, Some(8_000_000), Some(8_000_004)));
    assert_eq!(m.view_ask, Some(8_000_004));
}

// --------------------------------------------------------------------- event_requote

#[test]
fn event_requote_defer_reduce_in_place_and_amend() {
    let mut p = er(base());
    p.inventory_limit_lots = 50;
    let mut m = mm(p);
    assert_eq!(
        m.start_actions(),
        vec![
            subscribe("BTCUSDT", MarketDataKind::L1),
            timer("mmv2_fallback", 1000 * MS)
        ]
    );
    let a = m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(
        a,
        vec![
            sub("mm-bid-7-1", Side::Buy, 40, 8_000_000, false),
            sub("mm-ask-7-2", Side::Sell, 40, 8_000_002, false)
        ]
    );
    assert!(m.handle_report(&accepted(5 * MS, 1000, "mm-bid-7-1", 40)).is_empty());
    assert!(m.handle_report(&accepted(5 * MS, 1001, "mm-ask-7-2", 40)).is_empty());
    // ask partial fill of 5 lots paying a 30_000-unit base fee: units -35_000, sell room 15 lots
    let f = ExecutionReport {
        last_filled_qty: 5,
        last_filled_price: Some(8_000_002),
        cumulative_filled_qty: 5,
        remaining_qty: 35,
        fee_paid: 30_000,
        fee_asset: Some(Arc::from("BTC")),
        ..rep(10 * MS, 1001, "mm-ask-7-2", OrderStatus::PartiallyFilled)
    };
    // own fill evaluates; inside the 100 ms interval the reduction is deferred to 1 + 100 - 10
    assert_eq!(m.handle_report(&f), vec![timer("mmv2_deferred", 91 * MS)]);
    assert_eq!((m.position, m.base_units), (-5, -35_000));
    // r = 8_000_001 + 5*0.0096: same prices; the ask is reduced in place to 15 at 8_000_002
    assert_eq!(
        m.handle_timer("mmv2_deferred", 101 * MS),
        vec![amend(1001, 15, 8_000_002)]
    );
    let am = ExecutionReport {
        remaining_qty: 15,
        cumulative_filled_qty: 5,
        ..rep(105 * MS, 1001, "mm-ask-7-2", OrderStatus::Amended)
    };
    assert!(m.handle_report(&am).is_empty()); // resolved -> evaluates, nothing to change, waiting
                                              // price move inside the interval: deferred (101 + 100 - 120 = 81 ms)
    assert_eq!(
        m.handle_market_data(&l1(120 * MS, Some(8_000_010), Some(8_000_012))),
        vec![timer("mmv2_deferred", 81 * MS)]
    );
    // a second defer while armed arms nothing
    assert!(m
        .handle_market_data(&l1(130 * MS, Some(8_000_011), Some(8_000_012)))
        .is_empty());
    // at 201 ms: bid target 8_000_011 bounded by guard 2 (ask 8_000_002 - 1) = 8_000_001, within
    // the 2-tick threshold of 8_000_000: left alone; ask 8_000_012 vs 8_000_002: amended, 15 lots
    assert_eq!(
        m.handle_timer("mmv2_deferred", 201 * MS),
        vec![amend(1001, 15, 8_000_012)]
    );
    // fallback re-arms itself
    assert_eq!(
        m.handle_timer("mmv2_fallback", 1000 * MS),
        vec![timer("mmv2_fallback", 1000 * MS)]
    );
}

// ------------------------------------------------------------------------- flow_fair

#[test]
fn flow_fair_public_tape_sweeps_and_bound() {
    let mut m = mm(ff(base()));
    assert_eq!(
        m.start_actions(),
        vec![
            subscribe("BTCUSDT", MarketDataKind::L1),
            subscribe("BTCUSDT", MarketDataKind::Trades),
            timer("mmv2_fallback", 1000 * MS)
        ]
    );
    // before the first L1 a print is ignored
    assert!(m.handle_market_data(&trade(0, Side::Buy, 50)).is_empty());
    let a = m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(
        a,
        vec![
            sub("mm-bid-7-1", Side::Buy, 40, 8_000_000, true),
            sub("mm-ask-7-2", Side::Sell, 40, 8_000_002, true)
        ]
    );
    assert_eq!(m.fair, Some(8_000_001.0));
    m.handle_report(&accepted(5 * MS, 1000, "mm-bid-7-1", 40));
    m.handle_report(&accepted(5 * MS, 1001, "mm-ask-7-2", 40));
    // sweep: g(50/50) = 1 -> +4; same instant and sign, total 200 lots: g = 2 -> +4 more
    assert_eq!(
        m.handle_market_data(&trade(10 * MS, Side::Buy, 50)),
        vec![timer("m3_flow", 0)]
    );
    assert_eq!(m.fair, Some(8_000_005.0));
    assert!(m.handle_market_data(&trade(10 * MS, Side::Buy, 150)).is_empty());
    assert_eq!(m.fair, Some(8_000_009.0));
    // opposite sign at the same instant is a new event: -4
    assert!(m.handle_market_data(&trade(10 * MS, Side::Sell, 50)).is_empty());
    assert_eq!(m.fair, Some(8_000_005.0));
    // capped: 2000 lots -> g = min(sqrt(40), 2) = 2 -> +8
    m.handle_market_data(&trade(11 * MS, Side::Buy, 2000));
    assert_eq!(m.fair, Some(8_000_013.0));
    // own fill with public_tape does not evaluate
    let f = ExecutionReport {
        last_filled_qty: 1,
        last_filled_price: Some(8_000_002),
        cumulative_filled_qty: 1,
        remaining_qty: 39,
        ..rep(11 * MS, 1001, "mm-ask-7-2", OrderStatus::PartiallyFilled)
    };
    assert!(m.handle_report(&f).is_empty());
    // the zero-delay timer evaluates: inside the interval -> deferred 1 + 100 - 12 = 89 ms
    assert_eq!(
        m.handle_timer("m3_flow", 12 * MS),
        vec![timer("mmv2_deferred", 89 * MS)]
    );
    // r = 8_000_013 + 0.0096: bid 8_000_012 -> guard 2 / view -> 8_000_001 (|1| < 2: kept);
    // ask ceil(8_000_013.41) = 8_000_014, size 40 (room 149)
    assert_eq!(
        m.handle_timer("mmv2_deferred", 101 * MS),
        vec![amend(1001, 40, 8_000_014)]
    );
    // bound: fair <= mid + 20
    m.handle_market_data(&trade(200 * MS, Side::Buy, 5000));
    m.handle_market_data(&trade(201 * MS, Side::Buy, 5000));
    assert_eq!(m.fair, Some(8_000_021.0));
}

#[test]
fn flow_fair_own_fills_and_relaxation() {
    let mut p = ff(base());
    p.flow_source = FlowSource::OwnFills;
    p.flow_shape = ImpactShape::Linear;
    p.fair_half_life_ns = Some(500 * MS);
    let mut m = mm(p);
    assert_eq!(
        m.start_actions(),
        vec![
            subscribe("BTCUSDT", MarketDataKind::L1),
            timer("mmv2_fallback", 1000 * MS)
        ]
    );
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    m.handle_report(&accepted(5 * MS, 1000, "mm-bid-7-1", 40));
    m.handle_report(&accepted(5 * MS, 1001, "mm-ask-7-2", 40));
    // public prints are ignored with own_fills
    assert!(m.handle_market_data(&trade(6 * MS, Side::Buy, 500)).is_empty());
    // our bid filled 25 lots at 1001 ms: aggressor sold -> relax (fair == mid: no change), then
    // -4 * 25/50 = -2 -> 7_999_999; the own fill evaluates (deferred: waiting)
    let f = ExecutionReport {
        last_filled_qty: 25,
        last_filled_price: Some(8_000_000),
        cumulative_filled_qty: 25,
        remaining_qty: 15,
        ..rep(1001 * MS, 1000, "mm-bid-7-1", OrderStatus::PartiallyFilled)
    };
    let a = m.handle_report(&f);
    assert_eq!(m.fair, Some(7_999_999.0));
    assert_eq!(m.position, 25);
    // not waiting (1001 - 1 >= 100): r = 7_999_999 - 25*0.0096 = 7_999_998.76 -> bid 7_999_998,
    // ask 7_999_999 -> bounded by view_bid + 1 = 8_000_001 (|-1| < 2: kept)
    assert_eq!(a, vec![amend(1000, 40, 7_999_998)]);
    // relaxation towards the mid with H = 500 ms: 1000 ms later the gap shrinks by 4
    m.handle_market_data(&l1(2001 * MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(m.fair, Some(8_000_001.0 + (7_999_999.0 - 8_000_001.0) * 0.25));
}

// -------------------------------------------------------------------- reference_tape

fn rt(mut p: MmParams) -> MmParams {
    p = ff(p);
    p.reference_tape = true;
    p.reference_symbol = Arc::from("BTCUSDT_PERP");
    p.reference_pass_through = 0.8;
    p
}

#[test]
fn reference_tape_pass_through() {
    let mut m = mm(rt(base()));
    assert_eq!(
        m.start_actions().last().unwrap(),
        &subscribe("BTCUSDT_PERP", MarketDataKind::ReferenceTrades)
    );
    assert!(m.handle_market_data(&reftrade(0, "BTCUSDT_PERP", 8_000_300)).is_empty());
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(
        m.handle_market_data(&reftrade(2 * MS, "BTCUSDT_PERP", 8_000_310)),
        vec![timer("m3_flow", 0)]
    );
    assert_eq!(m.fair, Some(8_000_001.0 + 0.8 * 10.0));
    assert!(m.handle_market_data(&reftrade(2 * MS, "OTHER", 9_000_000)).is_empty());
    assert!(m
        .handle_market_data(&reftrade(3 * MS, "BTCUSDT_PERP", 8_000_305))
        .is_empty()); // armed
    assert_eq!(m.fair, Some(8_000_001.0 + 0.8 * 10.0 + 0.8 * -5.0));
}

#[test]
fn reference_tape_reaction_ppm() {
    let mut p = rt(base());
    p.reaction_ppm = Some(400_000);
    p.fair_max_dev_ticks = None;
    let mut m = mm(p);
    m.handle_market_data(&reftrade(0, "BTCUSDT_PERP", 8_000_300));
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    // acc 0.4e6, 0.8e6: skipped (10 + 5), no timer
    assert!(m
        .handle_market_data(&reftrade(2 * MS, "BTCUSDT_PERP", 8_000_310))
        .is_empty());
    assert!(m
        .handle_market_data(&reftrade(3 * MS, "BTCUSDT_PERP", 8_000_315))
        .is_empty());
    assert_eq!(m.fair, Some(8_000_001.0));
    // dp == 0 leaves the accumulator alone and applies a zero move (+ timer)
    assert_eq!(
        m.handle_market_data(&reftrade(4 * MS, "BTCUSDT_PERP", 8_000_315)),
        vec![timer("m3_flow", 0)]
    );
    // acc 1.2e6 >= 1e6: dp = -3 + 15 = 12 -> +9.6
    m.handle_market_data(&reftrade(5 * MS, "BTCUSDT_PERP", 8_000_312));
    assert_eq!(m.fair, Some(8_000_001.0 + 0.8 * 12.0));
}

#[test]
fn reference_tape_level_anchor() {
    let mut p = rt(base());
    p.level_anchor = true;
    p.level_anchor_base_ticks = 300;
    p.fair_half_life_ns = Some(500 * MS);
    let mut m = mm(p);
    m.handle_market_data(&reftrade(0, "BTCUSDT_PERP", 8_000_300)); // V_pub = 8_000_000
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    // the relaxation goes to V_pub, not to the mid: 1000 ms = 2 half-lives
    m.handle_market_data(&l1(1001 * MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(m.fair, Some(8_000_000.0 + 1.0 * 0.25));
}

// --------------------------------------------------------------------- quoting layer

#[test]
fn quoting_layer_cycle_g_then_s_and_r() {
    let mut p = ff(base());
    p.quoting_layer = true;
    p.ql_theta_j = 6;
    p.ql_theta_w = 3;
    p.ql_theta_r = 2;
    let mut m = mm(p);
    // first two-sided view: gap of 2 ticks with r = 8_000_001 inside -> rule G places both sides
    // at the jump prices (8_000_000 / 8_000_002)
    let a = m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert_eq!(
        a,
        vec![
            sub("mm-bid-7-1", Side::Buy, 40, 8_000_000, true),
            sub("mm-ask-7-2", Side::Sell, 40, 8_000_002, true)
        ]
    );
    let ql = m.ql.as_ref().unwrap();
    assert_eq!(ql.anchor, Some(8_000_001));
    assert_eq!(ql.last_dec_ns, Some(MS));
    assert_eq!(m.ql_actions_by_tag[Tag::G as usize], 2);
    assert!(m.handle_report(&accepted(5 * MS, 1000, "mm-bid-7-1", 40)).is_empty());
    assert!(m.handle_report(&accepted(5 * MS, 1001, "mm-ask-7-2", 40)).is_empty());
    // capped sweep: fair 8_000_009, |f - a| = 8 >= theta_J -> S at the m3_flow evaluation
    // (allowed: 150 - 1 >= 100). The ask is threatened (r - ba = 7 >= theta_W): R cancels it; the
    // bid jumps to max(bb, min(8_000_008, ba - 1)) = 8_000_001.
    assert_eq!(
        m.handle_market_data(&trade(150 * MS, Side::Buy, 2000)),
        vec![timer("m3_flow", 0)]
    );
    let a = m.handle_timer("m3_flow", 150 * MS);
    assert_eq!(a, vec![amend(1000, 40, 8_000_001), cancel(1001)]);
    let ql = m.ql.as_ref().unwrap();
    assert_eq!(ql.anchor, Some(8_000_009));
    assert_eq!(ql.s_decisions, 1);
    assert_eq!(ql.retired[SELL], Some(ql::Retired::R));
    assert_eq!(m.ql_actions_by_tag[Tag::S as usize], 1);
    assert_eq!(m.ql_actions_by_tag[Tag::R as usize], 1);
    // the cancel resolves: not allowed yet, nothing to defer (no decision due)
    let c = ExecutionReport {
        ..rep(155 * MS, 1001, "mm-ask-7-2", OrderStatus::Canceled)
    };
    assert!(m.handle_report(&c).is_empty());
    // the bid's amend resolves (cancel-half, then the linked replacement): nothing to do yet
    assert!(m
        .handle_report(&rep(160 * MS, 1000, "mm-bid-7-1", OrderStatus::Canceled))
        .is_empty());
    let r = ExecutionReport {
        replaces_order_id: Some(1000),
        ..accepted(160 * MS, 1002, "mm-bid-7-1", 40)
    };
    assert!(m.handle_report(&r).is_empty());
    assert_eq!(
        (m.sides[BUY].order_id, m.sides[BUY].confirmed_price),
        (Some(1002), Some(8_000_001))
    );
    // the market moves up to the fair value: the best ask rose (a retreat of the sell side: its
    // wait runs to 400 ms) and a 2-tick gap with r = 8_000_009 inside opens. G moves the live bid
    // to jump = max(bb, min(8_000_008, ba - 1)) = 8_000_008; the ask may not return yet (wait).
    let a = m.handle_market_data(&l1(300 * MS, Some(8_000_008), Some(8_000_010)));
    assert_eq!(a, vec![amend(1002, 40, 8_000_008), timer("ql_wait", 100 * MS)]);
    assert_eq!(m.ql.as_ref().unwrap().wait_until[SELL], 400 * MS);
    assert_eq!(m.ql_actions_by_tag[Tag::G as usize], 3);
    // end of the wait: the ask returns (|d| < theta_R, r - ba = -1 < theta_R) at join = ba
    let a = m.handle_timer("ql_wait", 400 * MS);
    assert_eq!(a, vec![sub("mm-ask-7-3", Side::Sell, 40, 8_000_010, true)]);
    assert_eq!(m.ql_actions_by_tag[Tag::RReturn as usize], 1);
    assert_eq!(m.ql.as_ref().unwrap().retired[SELL], None);
}

#[test]
fn quoting_layer_retreat_wait_and_stale_view() {
    let mut p = ff(base());
    p.quoting_layer = true;
    p.ql_theta_j = 6;
    p.ql_theta_w = 3;
    p.ql_theta_r = 2;
    let mut m = mm(p);
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    // a same-instant view is adopted under QL; an older one is dropped and counted
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    assert!(m
        .handle_market_data(&l1(0, Some(8_000_000), Some(8_000_002)))
        .is_empty());
    assert_eq!(m.ql_l1_out_of_order, 1);
    // the bid retreats: a 100 ms wait starts and ql_wait is armed after the evaluation
    let a = m.handle_market_data(&l1(10 * MS, Some(7_999_999), Some(8_000_002)));
    assert_eq!(a.last().unwrap(), &timer("ql_wait", 100 * MS));
    assert_eq!(m.ql.as_ref().unwrap().wait_until[BUY], 110 * MS);
}

#[test]
fn ql_price_functions() {
    let r = 8_000_001.0;
    let s = 0.8096;
    assert_eq!(
        ql::join_prices(Some(8_000_000), Some(8_000_002), r, s),
        [8_000_000, 8_000_002]
    );
    assert_eq!(ql::join_prices(None, Some(8_000_001), r, s), [8_000_000, 8_000_001]);
    assert_eq!(ql::join_prices(Some(8_000_001), None, r, s), [8_000_001, 8_000_002]);
    assert_eq!(
        ql::jump_prices(Some(7_999_990), Some(8_000_012), r, s),
        [8_000_000, 8_000_002]
    );
    assert_eq!(ql::jump_prices(None, Some(8_000_001), r, s), [8_000_000, 8_000_001]);
    assert!(ql::gap_open(Some(8_000_000), Some(8_000_002), r));
    assert!(!ql::gap_open(Some(8_000_000), Some(8_000_001), r));
    assert!(ql::clause2_counts(BUY, 0.0, 10, None, None));
    assert!(ql::clause2_counts(BUY, 0.0, 10, Some(5), Some(10)));
    assert!(!ql::clause2_counts(BUY, 0.0, 20, Some(5), Some(10)));
    assert!(ql::clause2_counts(BUY, 0.6, 20, Some(5), Some(10)));
    assert!(ql::clause2_counts(SELL, -0.6, 20, None, Some(10)));
    // theta_J = max(1, floor(274 * e^0 + 0.5)) = 274; theta_W = 137; theta_R = 69
    assert_eq!(ql::ql_thetas_from_z(274, 0.3, 0.0), (274, 137, 69));
    assert_eq!(ql::ql_thetas_from_z(1, 0.3, -50.0), (1, 1, 1));
}

#[test]
fn params_coherence_checks() {
    let mut p = base();
    p.flow_fair = true;
    assert!(MarketMaker::new(1, Arc::from("X"), rand_xoshiro::Xoshiro256PlusPlus::seed_from_u64(0), p).is_err());
    let mut p = ff(base());
    p.quoting_layer = true; // thetas 0
    assert!(MarketMaker::new(1, Arc::from("X"), rand_xoshiro::Xoshiro256PlusPlus::seed_from_u64(0), p).is_err());
    let mut p = rt(base());
    p.reaction_ppm = Some(5);
    p.level_anchor = true;
    assert!(MarketMaker::new(1, Arc::from("X"), rand_xoshiro::Xoshiro256PlusPlus::seed_from_u64(0), p).is_err());
}

#[test]
fn inventory_skew_and_taper() {
    use marketlab_agents_mm::mm::{inventory_skew_ticks, size_taper_factor};
    assert_eq!(inventory_skew_ticks(30.0, 40.0, 3.0, 4), 2);
    assert_eq!(inventory_skew_ticks(-100.0, 40.0, 3.0, 4), -4);
    assert_eq!(inventory_skew_ticks(5.0, 0.0, 3.0, 4), 0);
    assert_eq!(size_taper_factor(30.0, 150, 0.5), 1.0);
    assert_eq!(size_taper_factor(120.0, 150, 0.5), (1.0 - 0.8) / 0.5);
    assert_eq!(size_taper_factor(200.0, 150, 0.5), 0.0);
    // v1 with skew: long 30 lots -> r = mid - trunc(3*30/40) = mid - 2; the bid (loading side)
    // tapers: u = 0.2 <= 0.3 -> full size
    let mut p = base();
    p.inventory_skew = true;
    p.skew_coef = 3.0;
    p.max_skew_ticks = 4;
    p.size_taper_start = 0.1;
    p.nominal_quote_lots = 40.0;
    let mut m = mm(p);
    m.handle_market_data(&l1(MS, Some(8_000_000), Some(8_000_002)));
    m.handle_report(&accepted(3 * MS, 1000, "mm-bid-7-1", 40));
    let f = ExecutionReport {
        last_filled_qty: 30,
        last_filled_price: Some(8_000_000),
        cumulative_filled_qty: 30,
        remaining_qty: 10,
        ..rep(4 * MS, 1000, "mm-bid-7-1", OrderStatus::PartiallyFilled)
    };
    m.handle_report(&f);
    m.handle_report(&accepted(4 * MS, 1001, "mm-ask-7-2", 40));
    // r = 8_000_011 - 2 = 8_000_009 -> raw bid floor(8_000_008.595) = 8_000_008, capped by
    // guard 2 at the resting ask - 1 = 8_000_001; ask ceil(8_000_009.405) = 8_000_010.
    // bid size: u = 30/150 = 0.2 > 0.1 -> factor 0.8/0.9 -> floor(40*0.888..) = 35
    let a = m.handle_market_data(&l1(100 * MS, Some(8_000_010), Some(8_000_012)));
    assert_eq!(
        a,
        vec![
            amend(1000, 35, 8_000_001),
            amend(1001, 40, 8_000_010),
            timer("requote", 200 * MS)
        ]
    );
}

#[test]
fn builder_draws_gamma_and_thetas_from_their_streams() {
    use marketlab_agents::AgentEnv;
    use marketlab_config::resolve::{
        ResolvedEventRequote, ResolvedFlowFair, ResolvedMarketMaker, ResolvedQuotingLayer,
    };
    use marketlab_config::{AgentKind, ResolvedGroup, ResolvedParams};
    let m = ResolvedMarketMaker {
        gamma: Dist::Uniform {
            low: 0.005,
            high: 0.013,
        },
        kappa: 250.0,
        horizon_ns: 60_000_000_000,
        sigma_bps_per_sqrt_s: 0.5,
        quote_size_lots: Dist::Lognormal {
            median: 5.0,
            sigma: 0.3,
        },
        inventory_limit_lots: 500,
        requote_interval_ns: 200 * MS,
        requote_on_mid_move_bps: 0.25,
        max_quote_distance_relative: 0.05,
        maker_only: true,
        event_requote: Some(ResolvedEventRequote {
            threshold_ticks: 1,
            min_interval_ns: 100 * MS,
            fallback_interval_ns: 1000 * MS,
        }),
        inventory_skew: None,
        flow_fair: Some(ResolvedFlowFair {
            source: FlowSource::PublicTape,
            impact_ticks: 320.0,
            ref_lots: 5.0,
            shape: ImpactShape::Sqrt,
            cap: 2.0,
            half_life_ns: Some(1000 * MS),
            max_dev_ticks: Some(8000.0),
            inventory_scale: 1.0,
        }),
        reference_tape: None,
        quoting_layer: Some(ResolvedQuotingLayer {
            theta_j_median_ticks: 274,
            theta_j_sigma: 0.3,
            clause2_expiry_ns: Some(300 * MS),
        }),
    };
    let g = ResolvedGroup {
        name: "market_makers".into(),
        kind: AgentKind::MarketMaker,
        type_name: AgentKind::MarketMaker.name().into(),
        count: 5,
        latency: "colo".into(),
        quote_balance_units: 0,
        base_balance_units: 0,
        fees: None,
        l1_min_interval_ns: 0,
        l1_price_changes_only: false,
        ordered_market_data: true,
        reference_feed_symbol: None,
        params: ResolvedParams::MarketMaker(m),
    };
    let env = AgentEnv::new(42, 8_000_000, "BTCUSDT", "BTC", 1000, 50_000_000, 1e-7, None);
    let mme = marketlab_agents_mm::MmEnv {
        tick_size: 0.01,
        step_size: 0.00001,
    };
    let a = marketlab_agents_mm::build_market_maker_concrete(&g, 2, 9, &env, &mme).unwrap();
    let b = marketlab_agents_mm::build_market_maker_concrete(&g, 2, 9, &env, &mme).unwrap();
    let c = marketlab_agents_mm::build_market_maker_concrete(&g, 3, 10, &env, &mme).unwrap();
    assert_eq!(a.params().gamma, b.params().gamma);
    assert_ne!(a.params().gamma, c.params().gamma);
    assert!((0.005..0.013).contains(&a.params().gamma));
    let (j, w, r) = marketlab_agents_mm::ql_thetas(42, "market_makers", 2, 274, 0.3);
    assert_eq!(
        (a.params().ql_theta_j, a.params().ql_theta_w, a.params().ql_theta_r),
        (j, w, r)
    );
    assert_eq!((w, r), ((j + 1) / 2, (j + 3) / 4));
    assert_eq!(a.params().ql_clause2_expiry_ns, Some(300 * MS));
    assert!(marketlab_agents_mm::build_market_maker(&g, 0, 1, &env, &mme).is_ok());
}
