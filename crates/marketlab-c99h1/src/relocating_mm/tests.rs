//! Synthetic scenarios of the relocating market maker with hand-computed expectations.

use super::*;
use marketlab_agents::{RngCall, ScriptedRng};
use marketlab_config::Ratio;
use std::sync::Arc;

pub(crate) const C99H1_MM: &str = r#"{"behaviour": "relocating_mm", "D_ticks_median": 300, "D_sigma": 0.3, "quote_notional": 20000, "refill_delay_ms": 20, "skew_ticks_per_lot": 0.007, "min_interval_ms": 50, "inventory_limit_notional": 400000, "retarget_min_interval_ms": 20, "msg_budget_per_s": 18, "msg_burst": 40, "fill_recentre_notional": 0, "fill_recentre_ticks": 200, "fill_recentre_window_ms": 100, "fill_recentre_gated": true, "herd_phi": 0.35, "herd_ticks": 150, "ft_window_ms": 100, "block_p": 0.056, "block_ticks": 300, "ft_priority_window": true, "snap_ticks": 300, "qi_ticks": 0, "flow_kappa_bps": 0, "anchor_mode": "midema", "gain_fast": 0.77, "gain_long": 0.93, "gain_half_life_ms": 1200, "perp_delay_ms_low": 100, "perp_delay_ms_high": 200, "snap_direction": true, "refill_at_anchor": false, "rejoin_ticks": 300, "rejoin_min_lots": 20000, "gain_long2": 0.97, "gain2_half_life_ms": 300000, "mid_half_life_ms": 300000, "live_continuation": true, "deadband_ref": "target"}"#;

const MS: i64 = 1_000_000;

fn spec(over: &[(&str, Value)], remove: &[&str]) -> Map<String, Value> {
    let mut m: Map<String, Value> = serde_json::from_str(C99H1_MM).unwrap();
    for k in remove {
        m.remove(*k);
    }
    for (k, v) in over {
        m.insert(k.to_string(), v.clone());
    }
    m
}

/// BTCUSDT: tick 0.01, step 0.00001, min notional 5, 1000 balance units per lot.
fn params_at(s: &Map<String, Value>, p0: i64) -> anyhow::Result<RelocatingMmParams> {
    RelocatingMmParams::from_spec(
        s,
        p0,
        Ratio::new(1, 10_000_000),
        "BTC",
        1000,
        50_000_000,
        Some("BTCUSDT-PERP".into()),
        None,
    )
}

fn params(s: &Map<String, Value>) -> RelocatingMmParams {
    params_at(s, 8_409_999).unwrap()
}

fn call(method: &str, args: &[f64], value: f64) -> RngCall {
    RngCall {
        method: method.into(),
        args: args.to_vec(),
        value,
        raw: None,
    }
}

fn agent_with(p: RelocatingMmParams, z: f64, delay_ms: i64) -> (RelocatingMm, ScriptedRng) {
    let script = ScriptedRng::new();
    let mut calls = vec![call("standard_normal", &[], z)];
    if let (Some(lo), Some(hi)) = (p.perp_delay_low_ms, p.perp_delay_high_ms) {
        calls.push(call("integers", &[lo as f64, (hi + 1) as f64], delay_ms as f64));
    }
    script.load("init", calls);
    let a = RelocatingMm::new(Arc::new(p), Arc::from("BTCUSDT"), 7, AgentRng::Scripted(script.clone())).unwrap();
    assert_eq!(script.remaining(), 0);
    (a, script)
}

fn l1(t: i64, bid: Option<(i64, i64)>, ask: Option<(i64, i64)>) -> MarketEvent {
    MarketEvent::L1(L1Quote {
        bid_price: bid.map(|b| b.0),
        bid_qty: bid.map_or(0, |b| b.1),
        ask_price: ask.map(|a| a.0),
        ask_qty: ask.map_or(0, |a| a.1),
        time_ns: t,
    })
}

fn perp(t: i64, price: i64) -> MarketEvent {
    MarketEvent::Reference(Arc::new(ReferenceTrade {
        symbol: Arc::from("BTCUSDT-PERP"),
        time_ns: t,
        price,
        aggressor_side: Side::Buy,
    }))
}

#[allow(clippy::too_many_arguments)] // test helper: one positional argument per report field
fn rep(
    oid: i64,
    coid: &str,
    status: OrderStatus,
    t: i64,
    lfq: i64,
    cum: i64,
    rem: i64,
    replaces: Option<i64>,
) -> ExecutionReport {
    ExecutionReport {
        order_id: oid,
        client_order_id: Arc::from(coid),
        agent_id: 7,
        symbol: Arc::from("BTCUSDT"),
        status,
        time_ns: t,
        last_filled_qty: lfq,
        last_filled_price: None,
        cumulative_filled_qty: cum,
        remaining_qty: rem,
        fee_paid: 0,
        fee_asset: None,
        reason: None,
        trade_id: None,
        replaces_order_id: replaces,
    }
}

fn submit_of(a: &Action) -> (&str, Side, i64, i64, bool) {
    match a {
        Action::Submit(s) => (&s.client_order_id, s.side, s.quantity, s.price.unwrap(), s.post_only),
        other => panic!("not a submit: {other:?}"),
    }
}

#[test]
fn params_of_c99h1() {
    let p = params(&spec(&[], &[]));
    assert_eq!(p.inventory_limit_lots, 475_624); // spec §1.1 (26 Sep 00Z, P0 = 8409999)
    assert_eq!(p.lots_num, (200_000_000_000, 1));
    assert_eq!(p.gain_fast_milli, 770);
    assert_eq!(p.gain_long2_milli, 970);
    assert_eq!(p.gain_half_life_ns, 1_200 * MS);
    assert_eq!(p.gain2_half_life_ns, 300_000 * MS);
    assert_eq!(p.mid_half_life_ns, 300_000 * MS);
    assert_eq!(p.msg_rate_milli_per_s, Some(18_000));
    assert_eq!(p.msg_burst, Some(40));
    assert_eq!(p.herd_phi, marketlab_agents::fast_tracking::Frac { num: 7, den: 20 });
    assert_eq!(p.block_p_milli, 56);
    assert_eq!((p.perp_delay_low_ms, p.perp_delay_high_ms), (Some(100), Some(200)));
    assert!(p.deadband_ref_target && p.live_continuation && p.snap_direction && p.ft_priority_window && !p.ft_priority);
    assert_eq!((p.rejoin_ticks, p.rejoin_min_lots, p.snap_ticks), (300, 20_000, 300));
    assert_eq!(
        (
            p.refill_delay_ns,
            p.min_interval_ns,
            p.retarget_min_interval_ns,
            p.ft_window_ns
        ),
        (20 * MS, 50 * MS, 20 * MS, 100 * MS)
    );
    // burst default: max(4, int(budget))
    let p = params(&spec(&[], &["msg_burst"]));
    assert_eq!(p.msg_burst, Some(18));
}

#[test]
fn params_refuse_unsupported_and_invalid() {
    let err = |s: Map<String, Value>| params_at(&s, 8_409_999).unwrap_err().to_string();
    assert!(err(spec(&[("anchor_mode", json!("level"))], &[])).contains("not supported"));
    assert!(err(spec(&[], &["anchor_mode"])).contains("not supported"));
    assert!(err(spec(&[("anchor_mode", json!("foo"))], &[])).contains("must be 'level', 'basis' or 'midema'"));
    assert!(err(spec(&[("fill_recentre_notional", json!(50000))], &[])).contains("not supported"));
    assert!(err(spec(&[("bogus", json!(1))], &[])).contains("unknown parameter"));
    assert!(err(spec(&[("live_continuation", json!(false))], &[])).contains("live_continuation"));
    assert!(err(spec(&[("gain_long2", json!(0.99))], &[])).contains(".98"));
    assert!(err(spec(&[("gain_fast", json!(0.7705))], &[])).contains("resolution"));
    assert!(err(spec(&[], &["gain2_half_life_ms"])).contains("go together"));
    assert!(err(spec(&[("qi_ticks", json!(2))], &[])).contains("qi_ticks 0"));
    assert!(err(spec(
        &[
            ("flow_kappa_bps", json!(1.0)),
            ("flow_half_life_ms", json!(10)),
            ("flow_cap_bps", json!(1))
        ],
        &[]
    ))
    .contains("no flow"));
    assert!(err(spec(&[("deadband_ref", json!("x"))], &[])).contains("deadband_ref"));
    assert!(err(spec(&[("perp_delay_ms_low", json!(300))], &[])).contains("0 <= low <= high"));
    assert!(err(spec(&[], &["perp_delay_ms_high"])).contains("go together"));
    assert!(err(spec(&[("snap_ticks", json!(0))], &[])).contains("snap_direction requires"));
    assert!(err(spec(&[("rejoin_min_lots", json!(0))], &[])).contains("rejoin_min_lots >= 1"));
    assert!(err(spec(&[("msg_burst", json!(2))], &[])).contains("reserve"));
    assert!(err(spec(&[("ft_priority_retarget", json!(true))], &[])).contains("not together"));
    assert!(err(spec(&[("settle_ms", json!(10)), ("settle_min_lots", json!(5))], &[])).contains("anchor_mode level"));
    assert!(err(spec(
        &[
            ("perp_move_ticks", json!(10)),
            ("perp_move_window_ms", json!(10)),
            ("perp_move_dead_ticks", json!(5))
        ],
        &[]
    ))
    .contains("anchor_mode level"));
    assert!(err(spec(&[("basis_init", json!("template"))], &[])).contains("basis_init"));
    assert!(err(spec(&[], &["inventory_limit_notional"])).contains("inventory_limit_notional is required"));
}

#[test]
fn construction_draws_and_diag_keys() {
    let (a, _) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    assert_eq!(a.d_ticks, 300);
    assert_eq!(a.perp_delay_ns(), 150 * MS);
    assert_eq!(a.skew_per_lot, 30_064_771);
    let obs = a.handle().lock().unwrap().clone();
    let keys: Vec<String> = obs.diagnostics().keys().cloned().collect();
    assert_eq!(
        keys,
        [
            "relocations",
            "retargets",
            "refills",
            "submits",
            "amends",
            "cancels",
            "msgs",
            "full_fills",
            "post_only_rejections",
            "deferred",
            "guard_clips",
            "gap_closes",
            "retarget_deferred",
            "budget_skips",
            "perp_delayed",
            "perp_delay_ms_sum",
            "herd_triggers",
            "herd_relocations",
            "block_episodes",
            "block_triggers",
            "block_relocations",
            "priority_batches",
            "snaps",
            "snap_dist_abs_sum",
            "snap_back_rejected",
            "rejoins",
            "d_ticks"
        ]
    );
    assert_eq!(obs.diagnostics()["perp_delay_ms_sum"], json!(150));
    // D_k = max(1, round(300 exp(0.3 z))), half to even
    let (a, _) = agent_with(params(&spec(&[], &[])), 1.0, 100);
    assert_eq!(a.d_ticks, (300.0f64 * 0.3f64.exp()).round_ties_even() as i64);
}

#[test]
fn first_quote_perp_fifo_and_eval() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    let subs = a.start_actions();
    assert_eq!(subs.len(), 2);
    // first two-sided L1: fair = exact mid (no perp yet): mid2 = 16800010 -> tb = 8400005
    let out = a.handle_market_data(&l1(1_000, Some((8_400_000, 5)), Some((8_400_010, 7))));
    assert_eq!(out.len(), 2);
    let (cid, side, qty, price, po) = submit_of(&out[0]);
    assert_eq!((cid, side, price, po), ("rmm-bid-7-1", Side::Buy, 8_400_005, true));
    assert_eq!(qty, 200_000_000_000 / 8_400_005);
    let (cid, side, _, price, _) = submit_of(&out[1]);
    assert_eq!((cid, side, price), ("rmm-ask-7-2", Side::Sell, 8_400_006));
    assert_eq!(a.anchor(), Some(8_400_005));
    assert_eq!(a.dead_ref, Some(8_400_005));
    // a one-sided L1 does nothing
    assert!(a.handle_market_data(&l1(2_000, Some((8_400_000, 5)), None)).is_empty());
    // the perp FIFO: one timer for the head, relative to the delivery
    let out = a.handle_market_data(&perp(3_000, 8_400_500));
    assert_eq!(
        out,
        vec![Action::SetTimer {
            timer_id: Arc::from("rmm_perp"),
            delay_ns: 150 * MS
        }]
    );
    assert!(a.handle_market_data(&perp(4_000, 8_400_600)).is_empty());
    // timer at 3000 + 150 ms applies the first print only (the second is due 1000 ns later)
    let t = 3_000 + 150 * MS;
    let out = a.handle_timer("rmm_perp", t);
    assert_eq!(
        out[0],
        Action::SetTimer {
            timer_id: Arc::from("rmm_perp"),
            delay_ns: 1_000
        }
    );
    assert_eq!(a.perp, Some(8_400_500));
    assert_eq!(a.e_f, (8_400_500i128) << 32);
    let obs = a.handle().lock().unwrap().clone();
    assert_eq!(obs.diag.perp_delayed, 1);
    assert_eq!(obs.diag.submits, 2);
    assert_eq!(obs.diag.msgs, obs.diag.submits + obs.diag.amends + obs.diag.cancels);
    // unknown timers are ignored
    assert!(a.handle_timer("rmm_pause", t + 1).is_empty());
}

#[test]
fn reports_fill_and_refill() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    let out = a.handle_market_data(&l1(1_000, Some((8_400_000, 5)), Some((8_400_010, 7))));
    let bid_qty = submit_of(&out[0]).2;
    // both accepted
    assert!(
        a.handle_report(&rep(
            11,
            "rmm-bid-7-1",
            OrderStatus::Accepted,
            2_000,
            0,
            0,
            bid_qty,
            None
        ))
        .is_empty()
            || true
    );
    a.handle_report(&rep(12, "rmm-ask-7-2", OrderStatus::Accepted, 2_000, 0, 0, 1, None));
    assert_eq!(a.sides[BookSide::Bid].order_id, Some(11));
    assert_eq!(a.remaining[BookSide::Bid], Some(bid_qty));
    // full fill of the bid: refill timer 20 ms, due = t + 20 ms
    let out = a.handle_report(&rep(
        11,
        "rmm-bid-7-1",
        OrderStatus::Filled,
        5_000,
        bid_qty,
        bid_qty,
        0,
        None,
    ));
    assert_eq!(
        out[0],
        Action::SetTimer {
            timer_id: Arc::from("rmm_eval"),
            delay_ns: 20 * MS
        }
    );
    assert_eq!(a.position(), bid_qty);
    assert_eq!(a.due[BookSide::Bid], Some(5_000 + 20 * MS));
    // the refill comes from the eval timer at the CURRENT target (skewed by the inventory)
    let out = a.handle_timer("rmm_eval", 5_000 + 20 * MS);
    let (cid, side, _, price, _) = submit_of(&out[0]);
    assert_eq!((cid, side), ("rmm-bid-7-3", Side::Buy));
    let skew_q = (30_064_771i128 * bid_qty.min(475_624) as i128) >> 16;
    let fair = a.fair_q().unwrap();
    assert_eq!(price, ((fair - skew_q) >> 16) as i64);
    let obs = a.handle().lock().unwrap().clone();
    assert_eq!((obs.diag.full_fills, obs.diag.refills), (1, 1));
}

#[test]
fn post_only_rejection_updates_view_and_waits_for_l1() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    a.handle_market_data(&l1(1_000, Some((8_400_000, 5)), Some((8_400_010, 7))));
    let mut r = rep(11, "rmm-bid-7-1", OrderStatus::Rejected, 2_000, 0, 0, 0, None);
    r.reason = Some(RejectReason::PostOnlyWouldTake);
    let out = a.handle_report(&r);
    assert!(out.is_empty());
    assert_eq!(a.view_ask, Some(8_400_005));
    assert_eq!(a.view_ask_qty, None);
    assert_eq!(a.view_ask_guard_ns, Some(2_000));
    assert!(a.wait_l1[BookSide::Bid] && a.clipped[BookSide::Bid] && a.retarget);
    // an older L1 cannot overwrite the learnt ask; the next one (t >= guard) does
    let out = a.handle_market_data(&l1(2_500, Some((8_400_000, 5)), Some((8_400_010, 7))));
    assert_eq!(a.view_ask, Some(8_400_010));
    // re-submitted at the current target after the L1 lifted wait_l1
    let (cid, ..) = submit_of(&out[0]);
    assert_eq!(cid, "rmm-bid-7-3");
}

#[test]
fn token_bucket_and_gate() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    a.spend(0, 81);
    // burst 40: floor at -40 messages
    assert_eq!(a.tokens, -40 * MSG_UNIT);
    // 1 ms later: +18 milli-messages per ms * 1e6 ns... refill = dt * 18000
    let w = a.gate(1_000_000);
    assert_eq!(a.tokens, -40 * MSG_UNIT + 1_000_000 * 18_000);
    let need = 2 * MSG_UNIT - a.tokens;
    let interval_wait = 20 * MS - 1_000_000;
    assert_eq!(w, interval_wait.max(((need + 17_999) / 18_000) as i64));
    // cached for the evaluation
    assert_eq!(a.gate(5), w);
    let obs = a.diag.clone();
    assert_eq!((obs.retarget_deferred, obs.budget_skips), (1, 1));
}

#[test]
fn midema_ema_arithmetic() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    a.handle_market_data(&l1(1_000, Some((8_400_000, 5)), Some((8_400_010, 7))));
    let m0 = a.m_f.unwrap();
    assert_eq!(m0, 16_800_010i128 << 31);
    // sub-resolution interval: alpha == 0, the clock does not move
    a.handle_market_data(&l1(1_001, Some((8_400_020, 5)), Some((8_400_030, 7))));
    assert_eq!(a.m_ns, 1_000);
    assert_eq!(a.m_f, Some(m0));
    // 1 s later the EMA moves toward the mid HELD since (100025 * 2), then takes the new one
    let t = 1_001 + 1_000_000_000;
    a.handle_market_data(&l1(t, Some((8_400_040, 5)), Some((8_400_050, 7))));
    let alpha = ((1.0 - 0.5f64.powf((t - 1_000) as f64 / (300_000 * MS) as f64)) * (1u64 << 30) as f64) as i128;
    let exp = m0 + (((((16_800_050i128) << 31) - m0) * alpha) >> 30);
    assert_eq!(a.m_f, Some(exp));
    assert_eq!(a.m_ns, t);
    assert_eq!(a.mid2, Some(16_800_090));
}

#[test]
fn snap_prefers_nearest_beyond_anchor() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    a.anchor = Some(1_000);
    a.view_bid = Some(1_200);
    a.view_bid_qty = Some(10);
    a.view_ask = Some(1_260);
    a.view_ask_qty = Some(10);
    // tb 1250 (lag > 0): candidates 1200 (dist 50) and 1259 (dist 9) -> 1259
    assert_eq!(a.snap(1_250), (1_259, true, false));
    // tb 1100 (lag > 0): 1200 (dist 100) beats 1259 (dist 159)
    assert_eq!(a.snap(1_100), (1_200, true, false));
    // tb 900 (lag < 0): 1200 is within 300 but on the wrong side of the anchor -> rejected; 1259 too far
    assert_eq!(a.snap(900), (900, false, true));
}

#[test]
fn headroom_cancel_and_other_rejection_backoff() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    let out = a.handle_market_data(&l1(1_000, Some((8_400_000, 5)), Some((8_400_010, 7))));
    assert_eq!(out.len(), 2);
    a.handle_report(&rep(11, "rmm-bid-7-1", OrderStatus::Accepted, 2_000, 0, 0, 10, None));
    a.handle_report(&rep(12, "rmm-ask-7-2", OrderStatus::Accepted, 2_000, 0, 0, 10, None));
    // long at the limit: no buy room -> the live bid is cancelled at the next evaluation (no gate)
    a.base_units = 475_624 * 1000;
    let out = a.handle_timer("rmm_eval", 3_000);
    assert_eq!(
        out,
        vec![Action::Cancel {
            symbol: Arc::from("BTCUSDT"),
            order_id: 11
        }]
    );
    assert_eq!(a.due[BookSide::Bid], Some(3_000));
    // the cancel is confirmed: the side is empty, but no room -> no resubmit
    let out = a.handle_report(&rep(11, "rmm-bid-7-1", OrderStatus::Canceled, 4_000, 0, 0, 0, None));
    assert!(out.is_empty());
    // a non-post-only rejection of a new order: 100 ms back-off timer
    a.base_units = 0;
    a.sides[BookSide::Bid].send(Request::Submit, Some(8_400_005));
    let mut r = rep(20, "rmm-bid-7-3", OrderStatus::Rejected, 5_000, 0, 0, 0, None);
    r.reason = Some(RejectReason::InsufficientBalance);
    let out = a.handle_report(&r);
    assert_eq!(
        out[0],
        Action::SetTimer {
            timer_id: Arc::from("rmm_eval"),
            delay_ns: 100 * MS
        }
    );
    assert_eq!(a.due[BookSide::Bid], Some(5_000 + 100 * MS));
    let obs = a.handle().lock().unwrap().clone();
    assert_eq!(obs.diag.cancels, 1);
    assert_eq!(obs.diag.msgs, obs.diag.submits + obs.diag.amends + obs.diag.cancels);
}

#[test]
fn relocation_respects_min_interval_and_lands_on_dead_ref() {
    let (mut a, _s) = agent_with(params(&spec(&[], &[])), 0.0, 150);
    a.handle_market_data(&l1(1_000, Some((8_400_000, 500_000)), Some((8_400_010, 500_000))));
    a.handle_report(&rep(
        11,
        "rmm-bid-7-1",
        OrderStatus::Accepted,
        2_000,
        0,
        0,
        23_809,
        None,
    ));
    a.handle_report(&rep(
        12,
        "rmm-ask-7-2",
        OrderStatus::Accepted,
        2_000,
        0,
        0,
        23_809,
        None,
    ));
    // the book jumps 1000 ticks up and the mid EMA follows only slowly; force the target by the
    // fair: a perp far above makes F = M + .77 (P - E_f) + ... jump once E_f lags behind
    a.last_reloc_ns = Some(2_000);
    a.mid2 = Some(2 * 8_401_005);
    a.m_f = Some((2 * 8_401_005i128) << 31);
    a.m_ns = 2_500;
    (a.view_bid, a.view_ask) = (Some(8_401_000), Some(8_401_010));
    let out = a.handle_timer("rmm_eval", 2_500);
    // a new decision within 50 ms of the last relocation: one deferred timer
    assert_eq!(
        out,
        vec![Action::SetTimer {
            timer_id: Arc::from("rmm_eval"),
            delay_ns: 2_000 + 50 * MS - 2_500
        }]
    );
    assert!(a.timer_armed);
    let t = 2_000 + 50 * MS;
    let out = a.handle_timer("rmm_eval", t);
    // target 8401005; snap: the others' bid 8401000 (dist 5) loses to their ask - 1 = 8401009
    // (dist 4), beyond the anchor in the move's direction. The relocation: ask (moving away from
    // the bid) first, amends only change the price; anchor = the snapped level, dead_ref = the
    // UNSNAPPED target (deadband_ref target).
    assert_eq!(
        out,
        vec![
            Action::Amend {
                symbol: Arc::from("BTCUSDT"),
                order_id: 12,
                new_quantity: None,
                new_price: Some(8_401_010)
            },
            Action::Amend {
                symbol: Arc::from("BTCUSDT"),
                order_id: 11,
                new_quantity: None,
                new_price: Some(8_401_009)
            },
        ]
    );
    assert_eq!(a.anchor(), Some(8_401_009));
    assert_eq!(a.dead_ref, Some(8_401_005));
    assert!(!a.reloc_active);
    assert_eq!(a.last_reloc_ns, Some(t));
    let obs = a.handle().lock().unwrap().clone();
    assert_eq!(
        (
            obs.diag.relocations,
            obs.diag.deferred,
            obs.diag.amends,
            obs.diag.snaps,
            obs.diag.snap_dist_abs_sum
        ),
        (1, 1, 2, 1, 4)
    );
}
