//! Hand-derived scenarios (synthetic events, scripted draws) for the stale-cancel, reactive-splitter
//! and tape-follower behaviours.

use marketlab_agents::{AgentEnv, AgentRng, RngCall, ScriptedRng};
use marketlab_c99h1::reactive_splitter::GroupInputs;
use marketlab_c99h1::*;
use marketlab_config::Dist;
use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use marketlab_core::kernel::{Action, AgentLogic, Ctx, MarketDataKind, MarketEvent, SubmitOrder, Subscribe};
use marketlab_core::types::*;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

fn exch() -> SimulatedExchange {
    let params = SymbolParams {
        symbol: "BTCUSDT".into(),
        base_asset: "BTC".into(),
        quote_asset: "USDT".into(),
        base_units_per_lot: 1000,
        quote_units_per_notional: 10,
        min_notional_native: 50_000_000,
    };
    SimulatedExchange::new(params, FeeSchedule::new(0, 0).unwrap(), HashMap::new(), StpMode::None)
}

/// tick 0.01, step 1e-5 -> lot value 1e-7; min notional 5 USDT -> 5e7 price-ticks x lots.
fn env(p0: i64) -> AgentEnv {
    let mut e = AgentEnv::new(1, p0, "BTCUSDT", "BTC", 1000, 50_000_000, 1e-7, None);
    e.lot_ratio = Some((1, 10_000_000));
    e
}

fn call(m: &str, args: &[f64], v: f64) -> RngCall {
    RngCall {
        method: m.into(),
        args: args.to_vec(),
        value: v,
        raw: None,
    }
}

fn rnd(v: f64) -> RngCall {
    call("random", &[], v)
}

struct H {
    ex: SimulatedExchange,
    sym: Arc<str>,
}

impl H {
    fn new() -> Self {
        H {
            ex: exch(),
            sym: Arc::from("BTCUSDT"),
        }
    }
    fn run(&self, t: i64, f: impl FnOnce(&mut Ctx)) -> Vec<Action> {
        let mut out = Vec::new();
        {
            let mut ctx = Ctx::new(5, t, &self.sym, &self.ex, &mut out);
            f(&mut ctx);
        }
        out
    }
}

fn l1(t: i64, bid: Option<i64>, bq: i64, ask: Option<i64>, aq: i64) -> MarketEvent {
    MarketEvent::L1(L1Quote {
        bid_price: bid,
        bid_qty: bq,
        ask_price: ask,
        ask_qty: aq,
        time_ns: t,
    })
}

fn trade(id: i64, t: i64, price: i64, qty: i64, aggr: Side) -> MarketEvent {
    MarketEvent::Trade(Arc::new(PublicTrade {
        trade_id: id,
        symbol: Arc::from("BTCUSDT"),
        price,
        quantity: qty,
        time_ns: t,
        aggressor_side: aggr,
    }))
}

fn perp(t: i64, price: i64) -> MarketEvent {
    MarketEvent::Reference(Arc::new(ReferenceTrade {
        symbol: Arc::from("BTCUSDT-PERP"),
        time_ns: t,
        price,
        aggressor_side: Side::Buy,
    }))
}

fn timer(id: &str, d: i64) -> Action {
    Action::SetTimer {
        timer_id: Arc::from(id),
        delay_ns: d,
    }
}

fn market(a: &Action) -> (&str, Side, i64) {
    match a {
        Action::Submit(s) => {
            assert_eq!(s.otype, OrderType::Market);
            (&s.client_order_id, s.side, s.quantity)
        }
        other => panic!("not a submit: {other:?}"),
    }
}

// ----------------------------------------------------------------------------- tape follower

fn tf_ext() -> serde_json::Value {
    json!({"behaviour": "tape_follower", "m_small": {"S": 0.150, "M": 0.308, "L": 0.360}, "refractory_ms": 20, "eval_margin_us": 100,
           "max_orders_per_10s": 60, "inventory_limit_notional": 40000, "abort_m": 0.6, "abort_window_s": 300, "abort_min_events": 1000})
}

#[test]
fn tf_params_c99h1() {
    let p = TfParams::from_parts(&tf_ext(), None, 30, &env(8_500_000)).unwrap();
    assert_eq!(p.p_react_ppm, [5000, 10267, 12000]);
    assert_eq!(p.p_part_s_ppm, [540_000, 290_000, 370_000]);
    assert_eq!(p.abort_m_ppm, 600_000);
    assert_eq!(p.refractory_ns, 20_000_000);
    assert_eq!(p.eval_margin_ns, 100_000);
    assert_eq!(p.abort_window_ns, 300_000_000_000);
    assert_eq!(p.delay_cum.last(), Some(&1_000_000));
    assert!(TfParams::from_parts(&json!({"m_small": {"S": 1, "M": 1, "L": 1}}), None, 30, &env(8_500_000)).is_ok());
    assert!(TfParams::from_parts(&json!({"bogus": 1}), None, 30, &env(8_500_000)).is_err());
    assert!(TfParams::from_parts(
        &json!({"m_small": {"S": 40.0, "M": 1, "L": 1}}),
        None,
        30,
        &env(8_500_000)
    )
    .is_err());
}

#[test]
fn tf_reacts_after_the_ms_and_sends_a_child() {
    let e = env(8_500_000);
    let p = Arc::new(TfParams::from_parts(&tf_ext(), None, 30, &e).unwrap());
    let script = ScriptedRng::new();
    let mut a = TapeFollower::new(3, &e, p, AgentRng::Scripted(script.clone()));
    let h = H::new();
    let subs = h.run(0, |c| a.on_start(0, c));
    assert_eq!(subs.len(), 2);
    h.run(10, |c| {
        a.on_market_data(&l1(10, Some(8_500_000), 100, Some(8_500_001), 100), c)
    });
    // first fill of key (1000 ms, BUY) at 1_000_500_000 ns: evaluation 0.5 ms + 100 us later
    let acts = h.run(1_000_500_000, |c| {
        a.on_market_data(&trade(1, 1_000_500_000, 8_500_001, 10, Side::Buy), c)
    });
    assert_eq!(
        acts,
        vec![timer("tf_ev:1000:B", 1_001_000_000 - 1_000_500_000 + 100_000)]
    );
    // a second fill of the same key aggregates, no new timer
    assert!(h
        .run(1_000_600_000, |c| a
            .on_market_data(&trade(2, 1_000_600_000, 8_500_001, 5, Side::Buy), c))
        .is_empty());
    // evaluation: react u=0.001 (1000 < 5000), bin 0 -> (1,1), delay ms 1, part S (100000 < 540000), size bin 0 (5..10), exp(0)
    script.load(
        "eval",
        vec![rnd(0.001), rnd(0.0), rnd(0.5), rnd(0.1), rnd(0.0), rnd(0.0)],
    );
    let now = 1_001_100_000;
    let acts = h.run(now, |c| a.on_timer("tf_ev:1000:B", now, c));
    assert_eq!(script.remaining(), 0);
    // target = (1000 + 1) ms = 1_001_000_000 < now -> at least 1 ns
    assert_eq!(acts, vec![timer("tf_child", 1)]);
    assert!(a.pending());
    let t2 = now + 1;
    let acts = h.run(t2, |c| a.on_timer("tf_child", t2, c));
    // 5 USDT / (8_500_000 * 1e-7 = 0.85) = 5 lots, floored at ceil(5e7 / 8_500_001) = 6
    assert_eq!(acts.len(), 1);
    assert_eq!(market(&acts[0]), ("tf-3-1", Side::Buy, 6));
    let d = a.diag().to_json();
    assert_eq!(d["tape_events"], 1);
    assert_eq!(d["events_S"], 1);
    assert_eq!(d["reacts_S"], 1);
    assert_eq!(d["children"], 1);
    // the same ms+side seen later is a late fill
    h.run(t2 + 5, |c| {
        a.on_market_data(&trade(3, 1_000_900_000, 8_500_001, 5, Side::Buy), c)
    });
    assert_eq!(a.diag().to_json()["late_fills"], 1);
    // a pending/refractory child blocks the next reaction (draw is still taken)
    h.run(t2 + 6, |c| {
        a.on_market_data(&trade(4, 1_002_100_000, 8_500_001, 5, Side::Sell), c)
    });
    script.load("eval2", vec![rnd(0.001)]);
    let acts = h.run(1_003_000_000, |c| a.on_timer("tf_ev:1002:S", 1_003_000_000, c));
    assert!(acts.is_empty());
    assert_eq!(script.remaining(), 0);
    assert_eq!(a.diag().to_json()["skips_refractory"], 1);
}

#[test]
fn tf_group_diagnostics_sum_m_hat() {
    let e = env(8_500_000);
    let p = Arc::new(TfParams::from_parts(&tf_ext(), None, 30, &e).unwrap());
    let a = TapeFollower::new(1, &e, p.clone(), AgentRng::Scripted(ScriptedRng::new()));
    let b = TapeFollower::new(2, &e, p, AgentRng::Scripted(ScriptedRng::new()));
    a.diag().set_max(17, 100);
    b.diag().set_max(17, 250);
    let g = sum_group(&[a.diag(), b.diag()]);
    assert_eq!(g["m_hat_ppm_max"], 350); // summed like the other counters
    assert_eq!(g["agents"], 2);
    let keys: Vec<&String> = g.as_object().unwrap().keys().collect();
    assert_eq!(keys.last().unwrap().as_str(), "agents");
}

// ----------------------------------------------------------------------------- reactive splitter

fn rs_ext() -> serde_json::Value {
    json!({"behaviour": "reactive_splitter", "theta_bps": 0.1, "abort_bps": 0.5, "window_ms": 1000, "refractory_ms": 1000, "p_start": 0.04,
           "child_spacing": "events", "gap_timeout_ms": 30000, "l_max": 40, "child_rate_per_s": 2.0, "max_orders_per_10s": 90, "sweep_through": true})
}

fn rs_params(e: &AgentEnv, grid: Dist) -> Arc<RsParams> {
    let inputs = GroupInputs {
        size_notional: grid,
        inventory_limit_notional: Some((2_000_000, 1)),
    };
    Arc::new(RsParams::from_parts(&rs_ext(), inputs, e, Some("BTCUSDT-PERP")).unwrap())
}

fn grid() -> Dist {
    Dist::Empirical {
        grid: (0..1001).map(|i| 1000.0 + i as f64).collect(),
    }
}

#[test]
fn rs_params_and_rejections() {
    let e = env(8_500_000);
    let p = rs_params(&e, grid());
    assert_eq!(p.theta_ticks, 85); // 0.1 bp of 8_500_000 ticks
    assert_eq!(p.abort_ticks, 425);
    assert_eq!(p.survival_ppm.len(), 40);
    assert_eq!(p.gap_survival_ppm.len(), 41);
    assert_eq!(p.survival_ppm[1], 590_000);
    assert_eq!(p.median_child_notional, (1500, 1));
    assert_eq!(p.gap_timeout_ns, 30_000_000_000);
    let inputs = || GroupInputs {
        size_notional: grid(),
        inventory_limit_notional: Some((2_000_000, 1)),
    };
    let mut time = rs_ext();
    time["child_spacing"] = json!("time");
    assert!(RsParams::from_parts(&time, inputs(), &e, Some("P")).is_err());
    let mut endo = rs_ext();
    endo["flow_kappa_bps"] = json!(0.5);
    assert!(RsParams::from_parts(&endo, inputs(), &e, Some("P")).is_err());
    let mut neutral = rs_ext();
    neutral["flow_kappa_bps"] = json!(0);
    neutral["qi_ticks"] = json!(0);
    assert!(RsParams::from_parts(&neutral, inputs(), &e, Some("P")).is_ok());
    assert!(RsParams::from_parts(&rs_ext(), inputs(), &e, None).is_err()); // no perp feed
}

#[test]
fn rs_trigger_sweep_and_gap() {
    let e = env(8_500_000);
    let p = rs_params(&e, grid());
    let script = ScriptedRng::new();
    let mut a = ReactiveSplitter::new(9, &e, p, AgentRng::Scripted(script.clone()));
    let h = H::new();
    let subs = h.run(0, |c| a.on_start(0, c));
    let kinds: Vec<(MarketDataKind, String)> = subs
        .iter()
        .map(|x| match x {
            Action::Subscribe(Subscribe { kind, symbol, .. }) => (*kind, symbol.to_string()),
            _ => panic!(),
        })
        .collect();
    assert_eq!(
        kinds,
        vec![
            (MarketDataKind::L1, "BTCUSDT".into()),
            (MarketDataKind::ReferenceTrades, "BTCUSDT-PERP".into()),
            (MarketDataKind::Trades, "BTCUSDT".into())
        ]
    );
    // book: bid 8_500_000 x 100k, ask 8_500_001 x 30k (ask <= 47000: thin)
    h.run(1, |c| {
        a.on_market_data(&l1(1, Some(8_500_000), 100_000, Some(8_500_001), 30_000), c)
    });
    h.run(1, |c| a.on_market_data(&perp(1_000_000, 8_500_000), c));
    // 500 ms later the perp is up 100 ticks >= theta 85, window half reached
    script.load("start", vec![rnd(0.0), rnd(0.999999)]); // start (0.0 < 0.04), length: 1
                                                         // the length draw L = #{s > 999999} = 1 -> after the first child remaining = 0 -> a single sweep child
                                                         // sweep: first size draw 0.5 -> 1500 < 3000 but remaining < 2 -> single draw, no second
    script.load("start", vec![rnd(0.0), rnd(0.999999), rnd(0.5)]);
    let t = 501_000_000;
    let acts = h.run(t, |c| a.on_market_data(&perp(t, 8_500_100), c));
    assert_eq!(script.remaining(), 0);
    assert_eq!(acts.len(), 1, "{acts:?}");
    let Action::Submit(s) = &acts[0] else {
        panic!("{acts:?}")
    };
    let s: &SubmitOrder = s;
    assert_eq!(
        (s.otype, s.side, s.time_in_force),
        (OrderType::Limit, Side::Buy, Some(TimeInForce::Ioc))
    );
    // 1500 USDT / (mid 8_500_000 * 1e-7 = 0.85) = 1764 lots; cap = 30_000 + 23_500 not binding
    assert_eq!(s.quantity, 1764);
    // fair = perp 8_500_100 + basis; BUY never below the touch 8_500_001
    assert!(s.price.unwrap() >= 8_500_001);
    assert_eq!(&*s.client_order_id, "rs-9-1");
    assert!(!a.active(), "L = 1: parent closed after the sweep child");
    let d = a.diag().to_json();
    assert_eq!(
        (
            d["triggers"].as_i64(),
            d["parents"].as_i64(),
            d["sweep_children"].as_i64(),
            d["children"].as_i64()
        ),
        (Some(1), Some(1), Some(1), Some(1))
    );
}

#[test]
fn rs_two_draw_sweep_then_gap_timer_and_tape() {
    let e = env(8_500_000);
    let p = rs_params(&e, grid());
    let script = ScriptedRng::new();
    let mut a = ReactiveSplitter::new(9, &e, p, AgentRng::Scripted(script.clone()));
    let h = H::new();
    h.run(0, |c| a.on_start(0, c));
    // a thick ask (100k > 47000): the sweep waits for sweep_wait_ms
    h.run(1, |c| {
        a.on_market_data(&l1(1, Some(8_500_000), 100_000, Some(8_500_001), 100_000), c)
    });
    h.run(1, |c| a.on_market_data(&perp(1_000_000, 8_500_000), c));
    // length 2: u = 0.5 -> #{s > 500000} = 2 (1e6, 590000)
    script.load("start", vec![rnd(0.0), rnd(0.5)]);
    let t = 501_000_000;
    let acts = h.run(t, |c| a.on_market_data(&perp(t, 8_500_100), c));
    assert_eq!(acts, vec![timer("rs_sweep1", 100_000_000)]);
    assert!(a.active());
    // the stale timer id of another seq is ignored
    assert!(h.run(t + 1, |c| a.on_timer("rs_sweep0", t + 1, c)).is_empty());
    // timeout: sizes 0.0 -> 1000 (< 3000, remaining 2 >= 2) + 0.25 -> 1250 = 2250 USDT -> 2647 lots, consuming both children
    let tt = t + 100_000_000;
    script.load("fire", vec![rnd(0.0), rnd(0.25)]);
    let acts = h.run(tt, |c| a.on_timer("rs_sweep1", tt, c));
    assert_eq!(script.remaining(), 0);
    assert_eq!(acts.len(), 1, "{acts:?}");
    let Action::Submit(s) = &acts[0] else { panic!() };
    assert_eq!(s.quantity, 2647); // floor(2250 / 0.85)
    assert!(
        !a.active(),
        "remaining = 2 - 2 = 0: the parent closes, no gap timer and no gap draw"
    );
    assert_eq!(a.diag().to_json()["sweep_timeouts"], 1);
}

#[test]
fn rs_gap_by_tape_events() {
    let e = env(8_500_000);
    let p = rs_params(&e, grid());
    let script = ScriptedRng::new();
    let mut a = ReactiveSplitter::new(9, &e, p, AgentRng::Scripted(script.clone()));
    let h = H::new();
    h.run(0, |c| a.on_start(0, c));
    h.run(1, |c| {
        a.on_market_data(&l1(1, Some(8_500_000), 100_000, Some(8_500_001), 30_000), c)
    });
    h.run(1, |c| a.on_market_data(&perp(1_000_000, 8_500_000), c));
    // length 3: u = 0.4 -> #{s > 400000} = 3; first child (sweep, thin ask) takes 1 child (size 0.5 -> 1500 >= ... 1500 < 3000 and
    // remaining 3 >= 2 -> a second draw 0.5 -> 3000 total -> used 2) -> remaining 1 -> gap draw u=0.5 -> G = #{s > 500000} - 1
    script.load("start", vec![rnd(0.0), rnd(0.4), rnd(0.5), rnd(0.5), rnd(0.5)]);
    let t = 501_000_000;
    let acts = h.run(t, |c| a.on_market_data(&perp(t, 8_500_100), c));
    assert_eq!(script.remaining(), 0);
    assert_eq!(acts.len(), 2, "{acts:?}");
    // pooled gap table over 41 entries: s > 500000 for g = 0 (1e6), 1 (689000), 2 (546000) -> G = 2
    assert_eq!(acts[1], timer("rs_gap1", 30_000_000_000)); // wait_seq was bumped once, by child()
}

// ----------------------------------------------------------------------------- stale cancel

#[derive(Clone)]
struct Dummy {
    reports: Arc<Mutex<Vec<ExecutionReport>>>,
    cancel_ids: Vec<i64>,
}

impl AgentLogic for Dummy {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        ctx.push(Action::Subscribe(Subscribe::new(
            ctx.symbol.clone(),
            MarketDataKind::L1,
            None,
        )));
    }
    fn on_timer(&mut self, id: &str, _t: i64, ctx: &mut Ctx) {
        match id {
            "go" => ctx.submit(SubmitOrder {
                client_order_id: Arc::from("x1"),
                symbol: ctx.symbol.clone(),
                side: Side::Buy,
                otype: OrderType::Limit,
                quantity: 10,
                price: Some(100),
                stop_price: None,
                time_in_force: Some(TimeInForce::Gtc),
                post_only: false,
                stp_mode: None,
            }),
            "cancel" => {
                for id in self.cancel_ids.clone() {
                    ctx.cancel(id);
                }
            }
            _ => {}
        }
    }
    fn on_execution_report(&mut self, r: &ExecutionReport, _ctx: &mut Ctx) {
        self.reports.lock().unwrap().push(r.clone());
    }
}

fn rep(oid: i64, cid: &str, status: OrderStatus, t: i64, rem: i64, replaces: Option<i64>) -> ExecutionReport {
    ExecutionReport {
        order_id: oid,
        client_order_id: Arc::from(cid),
        agent_id: 5,
        symbol: Arc::from("BTCUSDT"),
        status,
        time_ns: t,
        last_filled_qty: 0,
        last_filled_price: None,
        cumulative_filled_qty: 0,
        remaining_qty: rem,
        fee_paid: 0,
        fee_asset: None,
        reason: None,
        trade_id: None,
        replaces_order_id: replaces,
    }
}

fn cancel(id: i64) -> Action {
    Action::Cancel {
        symbol: Arc::from("BTCUSDT"),
        order_id: id,
    }
}

#[test]
fn stale_params_zi_qj_and_rejections() {
    let zi = StaleParams::from_ext(&json!({"cancel_band_ticks": [3, 10], "left_behind_ticks": 3, "alone_phi": 0.9, "alone_min_lots": 47000, "alone_window_ms": 100, "alone_ticks": 2})).unwrap();
    assert_eq!(
        (
            zi.min_ticks,
            zi.max_ticks,
            zi.left_behind_ticks,
            zi.repeg,
            zi.max_msgs_per_10s
        ),
        (Some(3), Some(10), Some(3), false, None)
    );
    assert_eq!(
        (zi.alone_phi.num, zi.alone_phi.den, zi.alone_window_ns),
        (9, 10, 100_000_000)
    );
    let qj = StaleParams::from_ext(&json!({"cancel_band_ticks": [1, 1000000], "left_behind_ticks": 2, "repeg": true, "max_msgs_per_10s": 90, "alone_phi": 0.9})).unwrap();
    assert!(qj.repeg && qj.max_msgs_per_10s == Some(90));
    // band defaults to [3, 10]; left alone switches it off
    let d = StaleParams::from_ext(&json!({"left_behind_ticks": 2})).unwrap();
    assert_eq!(d.min_ticks, None);
    assert_eq!(StaleParams::from_ext(&json!({})).unwrap().min_ticks, Some(3));
    assert!(StaleParams::from_ext(&json!({"herd_phi": 0.35})).is_err());
    assert!(StaleParams::from_ext(&json!({"fair_stale_ticks": 2})).is_err());
    assert!(StaleParams::from_ext(&json!({"cancel_band_ticks": [0, 3]})).is_err());
    assert!(StaleParams::from_ext(&json!({"nope": 1})).is_err());
}

#[test]
fn stale_band_cancel_and_left_behind() {
    let p = Arc::new(StaleParams::from_ext(&json!({"cancel_band_ticks": [3, 10]})).unwrap());
    let reports = Arc::new(Mutex::new(Vec::new()));
    let mut a = StaleCancel::new(
        Dummy {
            reports: reports.clone(),
            cancel_ids: vec![],
        },
        p,
    );
    let h = H::new();
    let acts = h.run(0, |c| a.on_start(0, c));
    assert_eq!(acts.len(), 1); // inner L1 subscription only: no alone, no TRADES
    h.run(1, |c| a.on_market_data(&l1(1, Some(100), 10, Some(101), 10), c));
    let acts = h.run(2, |c| a.on_timer("go", 2, c));
    assert_eq!(acts.len(), 1);
    h.run(3, |c| {
        a.on_execution_report(&rep(7, "x1", OrderStatus::Accepted, 3, 10, None), c)
    });
    assert_eq!(a.tracked_orders().len(), 1);
    // bid moves up 2: distance 2 < 3 -> nothing; up 4: distance 4 in [3, 10] -> Cancel
    assert!(h
        .run(4, |c| a.on_market_data(&l1(4, Some(102), 10, Some(103), 10), c))
        .is_empty());
    let acts = h.run(5, |c| a.on_market_data(&l1(5, Some(104), 10, Some(105), 10), c));
    assert_eq!(acts, vec![cancel(7)]);
    // now in flight: not cancelled twice
    assert!(h
        .run(6, |c| a.on_market_data(&l1(6, Some(105), 10, Some(106), 10), c))
        .is_empty());
    let d = a.diag().to_json();
    assert_eq!(
        (
            d["cancels_issued"].as_i64(),
            d["events_with_cancels"].as_i64(),
            d["repegs_issued"].as_i64()
        ),
        (Some(1), Some(1), Some(0))
    );
    // the CANCELED report reaches the inner strategy and untracks the order
    h.run(7, |c| {
        a.on_execution_report(&rep(7, "x1", OrderStatus::Canceled, 7, 0, None), c)
    });
    assert_eq!(reports.lock().unwrap().len(), 2);
    assert!(a.tracked_orders().is_empty());
}

#[test]
fn stale_repeg_rewrites_ids_and_caps() {
    let p = Arc::new(
        StaleParams::from_ext(
            &json!({"cancel_band_ticks": [1, 1000000], "left_behind_ticks": 2, "repeg": true, "max_msgs_per_10s": 90}),
        )
        .unwrap(),
    );
    let reports = Arc::new(Mutex::new(Vec::new()));
    let mut a = StaleCancel::new(
        Dummy {
            reports: reports.clone(),
            cancel_ids: vec![7],
        },
        p,
    );
    let h = H::new();
    h.run(0, |c| a.on_start(0, c));
    h.run(1, |c| a.on_market_data(&l1(1, Some(100), 10, Some(101), 10), c));
    h.run(2, |c| a.on_timer("go", 2, c));
    h.run(3, |c| {
        a.on_execution_report(&rep(7, "x1", OrderStatus::Accepted, 3, 10, None), c)
    });
    // bid 102: distance 2 >= 1 -> repeg to the same-side best (102), not a cancel
    let acts = h.run(4, |c| a.on_market_data(&l1(4, Some(102), 10, Some(104), 10), c));
    assert_eq!(
        acts,
        vec![Action::Amend {
            symbol: Arc::from("BTCUSDT"),
            order_id: 7,
            new_quantity: None,
            new_price: Some(102)
        }]
    );
    // the strategy asks to cancel while the amend is in flight: held back
    assert!(h.run(5, |c| a.on_timer("cancel", 5, c)).is_empty());
    let n_before = reports.lock().unwrap().len();
    // CANCELED(old) is swallowed (not shown to the strategy)
    assert!(h
        .run(6, |c| a
            .on_execution_report(&rep(7, "x1", OrderStatus::Canceled, 6, 0, None), c))
        .is_empty());
    assert_eq!(reports.lock().unwrap().len(), n_before);
    // the replacement: forwarded as order 7, and the deferred cancel is re-issued on the new id
    let acts = h.run(7, |c| {
        a.on_execution_report(&rep(8, "x1", OrderStatus::Accepted, 7, 10, Some(7)), c)
    });
    assert_eq!(acts, vec![cancel(8)]);
    let r = reports.lock().unwrap();
    let last = r.last().unwrap();
    assert_eq!((last.order_id, last.replaces_order_id), (7, None));
    drop(r);
    let d = a.diag().to_json();
    assert_eq!(d["repegs_issued"], 1);
    assert!(d.as_object().unwrap().contains_key("cap_skips"));
}

#[test]
fn stale_alone_at_touch_signal_and_trades_subscription() {
    let p = Arc::new(StaleParams::from_ext(&json!({"cancel_band_ticks": [3, 10], "alone_phi": 0.9, "alone_min_lots": 47000, "alone_window_ms": 100, "alone_ticks": 2})).unwrap());
    let reports = Arc::new(Mutex::new(Vec::new()));
    let mut a = StaleCancel::new(
        Dummy {
            reports,
            cancel_ids: vec![],
        },
        p,
    );
    let h = H::new();
    let acts = h.run(0, |c| a.on_start(0, c));
    assert_eq!(acts.len(), 2);
    assert!(matches!(&acts[1], Action::Subscribe(s) if s.kind == MarketDataKind::Trades));
    let ms = 1_000_000;
    h.run(ms, |c| {
        a.on_market_data(&l1(ms, Some(100), 100_000, Some(101), 100_000), c)
    });
    h.run(2 * ms, |c| a.on_timer("go", 2 * ms, c));
    h.run(3 * ms, |c| {
        a.on_execution_report(&rep(7, "x1", OrderStatus::Accepted, 3 * ms, 10, None), c)
    });
    // trades are consumed by the wrapper, never forwarded
    assert!(h
        .run(4 * ms, |c| a
            .on_market_data(&trade(1, 4 * ms, 100, 1000, Side::Sell), c))
        .is_empty());
    // the touch (100) loses 95_000 lots without trading them: visible 5_000 (own 10 included -> 4990), peak 100_000 (visible 99_990)
    let acts = h.run(5 * ms, |c| {
        a.on_market_data(&l1(5 * ms, Some(100), 5_000, Some(101), 100_000), c)
    });
    // distance 0 <= alone_ticks 2 and S active -> cancel (never repeg)
    assert_eq!(acts, vec![cancel(7)]);
    let d = a.diag().to_json();
    assert_eq!(
        (d["ft_alone_signals"].as_i64(), d["ft_alone_cancels"].as_i64()),
        (Some(1), Some(1))
    );
    assert_eq!(a.alone_until()[0], 5 * ms + 100 * ms);
}

#[test]
fn tf_safety_abort_counts_and_sums_m_hat() {
    let e = env(8_500_000);
    let mut ext = tf_ext();
    ext["abort_min_events"] = json!(2);
    ext["abort_m"] = json!(0.01);
    ext["refractory_ms"] = json!(0);
    let p = Arc::new(TfParams::from_parts(&ext, None, 30, &e).unwrap());
    let script = ScriptedRng::new();
    let mut a = TapeFollower::new(3, &e, p, AgentRng::Scripted(script.clone()));
    let h = H::new();
    h.run(0, |c| a.on_start(0, c));
    h.run(10, |c| {
        a.on_market_data(&l1(10, Some(8_500_000), 100, Some(8_500_001), 100), c)
    });
    // event 1 (ms 1000) reacts and its child is sent
    h.run(1_000_500_000, |c| {
        a.on_market_data(&trade(1, 1_000_500_000, 8_500_001, 10, Side::Buy), c)
    });
    script.load(
        "ev1",
        vec![rnd(0.001), rnd(0.0), rnd(0.5), rnd(0.1), rnd(0.0), rnd(0.0)],
    );
    h.run(1_001_100_000, |c| a.on_timer("tf_ev:1000:B", 1_001_100_000, c));
    h.run(1_001_100_001, |c| a.on_timer("tf_child", 1_001_100_001, c));
    // events 2 and 3: with 3 events seen and 1 own child m_hat = 30 * 1 * 1e6 // 4 = 7_500_000 > 10_000
    for (i, ms) in [(2, 1002), (3, 1003)] {
        h.run(ms * 1_000_000 + 1, |c| {
            a.on_market_data(&trade(i, ms * 1_000_000 + 1, 8_500_001, 10, Side::Buy), c)
        });
    }
    script.load("ev2", vec![rnd(0.999)]); // u = 999000 >= 5000: no reaction, abort not evaluated
    h.run(1_002_900_000, |c| a.on_timer("tf_ev:1002:B", 1_002_900_000, c));
    script.load("ev3", vec![rnd(0.001)]); // reacts -> suspended
    let acts = h.run(1_003_900_000, |c| a.on_timer("tf_ev:1003:B", 1_003_900_000, c));
    assert!(acts.is_empty());
    assert_eq!(script.remaining(), 0);
    let d = a.diag().to_json();
    assert_eq!(
        (d["skips_abort"].as_i64(), d["m_hat_ppm_max"].as_i64()),
        (Some(1), Some(30 * 1_000_000 / 4))
    );
}

#[test]
fn rs_inventory_skip() {
    let e = env(8_500_000);
    let inputs = GroupInputs {
        size_notional: grid(),
        inventory_limit_notional: Some((1, 1)),
    };
    let p = Arc::new(RsParams::from_parts(&rs_ext(), inputs, &e, Some("BTCUSDT-PERP")).unwrap());
    let script = ScriptedRng::new();
    let mut a = ReactiveSplitter::new(9, &e, p, AgentRng::Scripted(script.clone()));
    let h = H::new();
    h.run(0, |c| a.on_start(0, c));
    h.run(1, |c| {
        a.on_market_data(&l1(1, Some(8_500_000), 100_000, Some(8_500_001), 30_000), c)
    });
    h.run(1, |c| a.on_market_data(&perp(1_000_000, 8_500_000), c));
    script.load("start", vec![rnd(0.0), rnd(0.999999)]);
    let acts = h.run(501_000_000, |c| a.on_market_data(&perp(501_000_000, 8_500_100), c));
    assert!(acts.is_empty());
    assert_eq!(script.remaining(), 0);
    assert_eq!(a.diag().to_json()["parents_skipped_inventory"], 1);
    assert!(!a.active());
}
