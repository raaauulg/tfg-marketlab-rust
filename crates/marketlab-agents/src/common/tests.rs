use super::*;
use marketlab_config::{Dist, FileRef, MetaordersConfig};
use marketlab_core::types::*;
use rand::SeedableRng;
use std::sync::Arc;

pub(crate) fn rng() -> Rng {
    Rng::seed_from_u64(7)
}

#[test]
fn floor_ceil_division() {
    assert_eq!(floor_div(-7, 2), -4);
    assert_eq!(floor_div(7, 2), 3);
    assert_eq!(ceil_div(7, 2), 4);
    assert_eq!(ceil_div(-7, 2), -3);
    assert_eq!(round_i64(0.5), 0);
    assert_eq!(round_i64(1.5), 2);
    assert_eq!(round_i64(2.5), 2);
    assert_eq!(round_i64(-0.5), 0);
}

#[test]
fn headroom_cases() {
    let upl = 1000;
    // flat: full limit both sides
    assert_eq!(headroom_lots(Side::Buy, 0, 0, 10, upl), 10);
    assert_eq!(headroom_lots(Side::Sell, 0, 0, 10, upl), 10);
    // long 4 lots executed, 3 buys open: room to buy = 10 - max(4, 7) = 3
    assert_eq!(headroom_lots(Side::Buy, 4000, 3, 10, upl), 3);
    // sell: min(4, 7)+10 = 14
    assert_eq!(headroom_lots(Side::Sell, 4000, 3, 10, upl), 14);
    // open sells reduce executed units for the buy test: net -3 -> max(4, 1) = 4 -> 6
    assert_eq!(headroom_lots(Side::Buy, 4000, -3, 10, upl), 6);
    // over the limit: clamped to 0
    assert_eq!(headroom_lots(Side::Buy, 12_000, 0, 10, upl), 0);
    // fractional lots floor: units 500 (half lot): 10000-500 = 9500 -> 9 lots
    assert_eq!(headroom_lots(Side::Buy, 500, 0, 10, upl), 9);
    // short side negative units floor division
    assert_eq!(headroom_lots(Side::Sell, -500, 0, 10, upl), 9);
}

#[test]
fn clip_and_min_sendable() {
    assert_eq!(clip_size(5, 9, 2), 5);
    assert_eq!(clip_size(5, 3, 2), 3);
    assert_eq!(clip_size(5, 1, 2), 0);
    assert_eq!(min_sendable_lots(1_000_000, 100_000), 10);
    assert_eq!(min_sendable_lots(1_000_001, 100_000), 11);
    assert_eq!(min_sendable_lots(5, 0), 1);
    assert_eq!(min_sendable_lots(1, 100), 1);
}

#[test]
fn grid_interpolation() {
    let grid: Vec<f64> = (0..1001).map(|i| 1.0 + i as f64).collect();
    assert_eq!(draw_grid_value(&grid, 0.0), 1.0);
    assert!((draw_grid_value(&grid, 0.5) - 501.0).abs() < 1e-9);
    assert!((draw_grid_value(&grid, 0.9999999999) - 1001.0).abs() < 1e-3);
}

#[test]
fn lognormal_statistics() {
    let mut r = rng();
    let d = Dist::Lognormal {
        median: 5.0,
        sigma: 0.5,
    };
    let mut v: Vec<f64> = (0..40_000).map(|_| sample(&d, &mut r)).collect();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = v[v.len() / 2];
    assert!((median - 5.0).abs() < 0.1, "median {median}");
    let mean_log = v.iter().map(|x| x.ln()).sum::<f64>() / v.len() as f64;
    assert!((mean_log - 5.0f64.ln()).abs() < 0.01);
}

#[test]
fn uniform_and_constant_draws() {
    let mut r = rng();
    let mut r2 = rng();
    assert_eq!(sample(&Dist::Constant(3.0), &mut r), 3.0);
    // constant consumes nothing
    assert_eq!(u01(&mut r), u01(&mut r2));
    let d = Dist::Uniform { low: -1.0, high: 3.0 };
    for _ in 0..1000 {
        let x = sample(&d, &mut r);
        assert!((-1.0..3.0).contains(&x));
    }
}

#[test]
fn base_size_floor_rules() {
    let mut r = rng();
    let small = Dist::Constant(0.2);
    assert_eq!(draw_base_size(&small, &mut r, 1.0, 7), 1); // parametric: floor 1, not min_lots
    let emp = Dist::Empirical { grid: vec![0.2; 1001] };
    assert_eq!(draw_base_size(&emp, &mut r, 1.0, 7), 7); // empirical: min_lots
    assert_eq!(draw_base_size(&Dist::Constant(10.7), &mut r, 2.0, 1), 21);
}

#[test]
fn wakeup_rate() {
    let mut r = rng();
    let n = 40_000;
    let total: i64 = (0..n).map(|_| exp_delay_ns(0.25, &mut r)).sum();
    let mean_s = total as f64 / n as f64 / 1e9;
    assert!((mean_s - 4.0).abs() < 0.1, "mean delay {mean_s}");
    assert!(exp_delay_ns(1e9, &mut r) >= 1);
}

#[test]
fn intensity_walk_matches_reference() {
    // identity (m = 1e6) everywhere: delay unchanged
    let c = Intensity::new(1_000_000_000, vec![1_000_000; 10]);
    assert_eq!(c.next_delay_ns(0, 2_500_000_000), 2_500_000_000);
    assert_eq!(c.next_delay_ns(300, 77), 77);
    // double intensity: half the time
    let c2 = Intensity::new(1_000_000_000, vec![2_000_000; 10]);
    assert_eq!(c2.next_delay_ns(0, 2_000_000_000), 1_000_000_000);
    // zero-intensity first bin: wait for the next bin
    let c3 = Intensity::new(1_000_000_000, vec![0, 1_000_000, 1_000_000]);
    assert_eq!(c3.next_delay_ns(0, 500_000_000), 1_500_000_000);
    // beyond the last bin: identity
    let c4 = Intensity::new(1_000_000_000, vec![1_000_000]);
    assert_eq!(c4.next_delay_ns(0, 3_000_000_000), 3_000_000_000);
    assert_eq!(c4.next_delay_ns(5_000_000_000, 10), 10);
    // crossing a bin boundary with different rates: need 1.5s; bin0 m=1 gives 1.0s then
    // bin1 m=2 covers remaining 0.5 in 0.25 s
    let c5 = Intensity::new(1_000_000_000, vec![1_000_000, 2_000_000]);
    assert_eq!(c5.next_delay_ns(0, 1_500_000_000), 1_250_000_000);
}

fn report(oid: i64, cid: &str, st: OrderStatus, last: i64, cum: i64, rem: i64) -> ExecutionReport {
    ExecutionReport {
        order_id: oid,
        client_order_id: Arc::from(cid),
        agent_id: 0,
        symbol: Arc::from("X"),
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

#[test]
fn book_a_tracks_partial_then_filled() {
    let mut b = OrderBookA::new("zi-0-".into(), 1000, Arc::from("BTC"));
    let cid = b.next_cid();
    assert_eq!(&*cid, "zi-0-1");
    b.add_pending(cid.clone(), Side::Buy, 10);
    assert_eq!(b.net_open_exposure(Side::Sell), 10);
    b.on_report(&report(5, "zi-0-1", OrderStatus::Accepted, 0, 0, 10));
    assert_eq!(b.n_open(), 1);
    assert_eq!(b.net_open_exposure(Side::Sell), 10);
    b.on_report(&report(5, "zi-0-1", OrderStatus::PartiallyFilled, 4, 4, 6));
    assert_eq!((b.position, b.base_units), (4, 4000));
    assert_eq!(b.net_open_exposure(Side::Buy), 6);
    b.on_report(&report(5, "zi-0-1", OrderStatus::Filled, 6, 10, 0));
    assert_eq!((b.position, b.base_units, b.n_open()), (10, 10_000, 0));
    // late duplicate terminal report of an own finished order is ignored
    b.on_report(&report(5, "zi-0-1", OrderStatus::Canceled, 0, 10, 0));
    assert_eq!(b.position, 10);
}

#[test]
fn book_a_missing_fill_on_terminal_and_foreign_orders() {
    let mut b = OrderBookA::new("fund-1-".into(), 1000, Arc::from("BTC"));
    let cid = b.next_cid();
    b.add_pending(cid, Side::Sell, 5);
    // market order filled directly with no partials: cumulative only counts via last
    b.on_report(&report(9, "fund-1-1", OrderStatus::Filled, 0, 5, 0));
    assert_eq!(b.position, -5);
    // foreign synthetic order (not own prefix)
    b.on_report(&report(77, "other", OrderStatus::Accepted, 0, 0, 3));
    assert_eq!(b.known_and_unknown(), (0, 3));
    assert_eq!(b.net_open_exposure(Side::Buy), 3);
    assert_eq!(b.net_open_exposure(Side::Sell), -3);
    b.on_report(&report(77, "other", OrderStatus::Canceled, 0, 0, 0));
    assert_eq!(b.n_open(), 0);
}

#[test]
fn book_a_fees_in_base_reduce_units() {
    let mut b = OrderBookA::new("zi-0-".into(), 1000, Arc::from("BTC"));
    let cid = b.next_cid();
    b.add_pending(cid, Side::Buy, 1);
    let mut r = report(1, "zi-0-1", OrderStatus::Filled, 1, 1, 0);
    r.fee_paid = 2;
    r.fee_asset = Some(Arc::from("BTC"));
    b.on_report(&r);
    assert_eq!(b.base_units, 1000 - 2);
}

#[test]
fn inflight_b_applies_fills_once() {
    let mut b = InflightB::new("noise-3-".into(), 1000, Arc::from("BTC"));
    let cid = b.next_cid();
    b.add(cid, Side::Buy, 8);
    assert_eq!(b.net_inflight(), 8);
    b.on_report(&report(1, "noise-3-1", OrderStatus::PartiallyFilled, 3, 3, 5));
    assert_eq!(b.position, 3);
    b.on_report(&report(1, "noise-3-1", OrderStatus::Expired, 0, 5, 0));
    assert_eq!(b.position, 5);
    assert_eq!(b.net_inflight(), 0);
}

#[test]
fn metaflow_lengths_and_flow() {
    let cfg = MetaordersConfig {
        alpha: 1.756,
        l_max: 1000,
        child_rate_per_s: 4.5,
        aggressor_sizes: FileRef {
            path: String::new(),
            sha256: String::new(),
        },
    };
    let grid: Vec<f64> = (0..1001).map(|i| 10.0 + i as f64).collect();
    let p = Arc::new(MetaParams::new(&cfg, Arc::new(grid)));
    let e_l: f64 = (1..=1000).map(|l| (l as f64).powf(-1.756)).sum();
    assert!((p.p_start - 1.0 / e_l).abs() < 1e-12);
    let mut r = rng();
    let mut f = MetaFlow::new(p.clone());
    let mut starts = 0;
    let n = 100_000;
    for _ in 0..n {
        if f.start(&mut r) {
            starts += 1;
            assert!(f.remaining >= 1 && f.remaining <= 1000 && f.side.is_some());
            f.remaining = 0;
        }
    }
    let rate = starts as f64 / n as f64;
    assert!((rate - p.p_start).abs() < 0.01, "start rate {rate} vs {}", p.p_start);
    // one child then end
    f.remaining = 1;
    f.side = Some(Side::Buy);
    let n = f.next_child_notional(&mut r);
    assert!((10.0..=1010.0).contains(&n));
    assert_eq!(f.interval_delay(&mut r), None);
    assert_eq!(f.side, None);
    f.remaining = 2;
    assert_eq!(f.interval_delay(&mut r).map(|d| d >= 1), Some(true));
}
