//! Hand-computed deterministic scenarios (scripted draws), the builders on the heavy example
//! configuration, loader checks and the output writers.

use marketlab_agents_resting::common::*;
use marketlab_agents_resting::inputs::*;
use marketlab_agents_resting::outputs::*;
use marketlab_agents_resting::*;
use marketlab_config::{EventTakerMode, RenewalSource};
use marketlab_core::kernel::{Action, MarketDataKind, MarketEvent};
use marketlab_core::types::*;
use serde_json::json;
use std::path::PathBuf;
use std::sync::Arc;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn grid(v: f64) -> Grid {
    vec![v; GRID_POINTS].into()
}

/// Constant-grid inputs: every net change 1 u (184 lots), event response r = -0.5, gap-closing quantity 0.5 u,
/// renewal x = 3 ticks with a 2 u queue, dust [10, 8].
fn toy_inputs() -> RestingInputs {
    RestingInputs {
        path: "toy".into(),
        sha256: "0".into(),
        u_lots: 184,
        dust_lots: [[10, 8], [10, 8]],
        e2_grid: vec![
            (0.0, 5.0),
            (0.5, 5.9),
            (0.7, 6.0),
            (0.75, 10.0),
            (0.77, 20.0),
            (0.9, 500.0),
            (0.99, 13000.0),
            (1.0, 100000.0),
        ],
        net_change: (0..128).map(|_| grid(1.0)).collect(),
        renewal: (0..8).map(|_| Rows::from(vec![(3, 2.0, 1.0)])).collect(),
        q2: (0..8).map(|_| grid(0.5)).collect(),
        net_change_ex_event: Some((0..128).map(|_| grid(1.0)).collect()),
        event_response: Some((0..48).map(|_| grid(-0.5)).collect()),
        net_change_tr: None,
        net_change_ex_event_tr: None,
        renewal_observed: None,
    }
}

fn toy_params(v_conditioning: bool, event_response: bool) -> RestingParams {
    RestingParams {
        inputs: Arc::new(toy_inputs()),
        v_conditioning,
        v_feed_symbol: v_conditioning.then(|| Arc::from("PERP")),
        deposit_scale: 1.0,
        inverse: 1e7,
        min_notional_ticks: 50_000_000,
        event_response,
        trade_conditioning: false,
        renewal_source: RenewalSource::NewLevel,
        queue_granularity: None,
        v_anchor_bound_ppm: None,
        v_anchor_base_ticks: 0,
        gap_conditioning: None,
        renewal_by_move: None,
    }
}

fn sub(a: &Action) -> Option<(String, MarketDataKind, Option<i64>)> {
    match a {
        Action::Subscribe(s) => Some((s.symbol.to_string(), s.kind, s.interval_ms)),
        _ => None,
    }
}

fn submit(a: &Action) -> (String, Side, i64, i64, bool, TimeInForce) {
    match a {
        Action::Submit(s) => (
            s.client_order_id.to_string(),
            s.side,
            s.quantity,
            s.price.unwrap(),
            s.post_only,
            s.time_in_force.unwrap(),
        ),
        other => panic!("not a submit: {other:?}"),
    }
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

fn accepted(oid: i64, cid: &str, rem: i64, t: i64) -> ExecutionReport {
    ExecutionReport {
        order_id: oid,
        client_order_id: Arc::from(cid),
        agent_id: 9,
        symbol: Arc::from("BTCUSDT"),
        status: OrderStatus::Accepted,
        time_ns: t,
        last_filled_qty: 0,
        last_filled_price: None,
        cumulative_filled_qty: 0,
        remaining_qty: rem,
        fee_paid: 0,
        fee_asset: None,
        reason: None,
        trade_id: None,
        replaces_order_id: None,
    }
}

const P: i64 = 10_000_000; // 100 000 USDT: min sendable = ceil(5e7 / 1e7) = 5 lots

#[test]
fn step_renewal_and_gap_close_by_hand() {
    // draws: phi, then (bid u, bid size, ask u, ask size), then the renewal (row, size) and the gap-closing quantity
    let draws = Draws::scripted(vec![12_345.0, 0.3, 0.95, 0.4, 0.95, 0.5, 0.95, 0.7]);
    let mut a = RestingPopulation::new(9, Arc::from("BTCUSDT"), draws, Arc::new(toy_params(false, false))).unwrap();
    let start = a.start_actions();
    assert_eq!(sub(&start[0]), Some(("BTCUSDT".into(), MarketDataKind::L1, None)));
    assert_eq!(sub(&start[1]), Some(("BTCUSDT".into(), MarketDataKind::L2, Some(1))));
    assert_eq!(start.len(), 3, "no reference feed without v_conditioning");
    assert_eq!(
        start[2],
        Action::SetTimer {
            timer_id: Arc::from("i5_step"),
            delay_ns: 12_345
        }
    );
    assert!(a
        .handle_market_data(&l1(1_000, Some((P, 400)), Some((P + 2, 300))))
        .is_empty());
    // the step: +184 lots on each side (one sized order: usdt(0.95) ~ 3061 >= rest), dust 10 / 8
    let acts = a.handle_timer("i5_step", 12_345);
    let subs: Vec<_> = acts[..6].iter().map(submit).collect();
    assert_eq!(subs[0], ("i5-9-1".into(), Side::Buy, 184, P, true, TimeInForce::Gtc));
    assert_eq!(subs[1], ("i5-9-2".into(), Side::Buy, 10, P - 1, true, TimeInForce::Gtc));
    assert_eq!(subs[2], ("i5-9-3".into(), Side::Buy, 8, P - 2, true, TimeInForce::Gtc));
    assert_eq!(
        subs[3],
        ("i5-9-4".into(), Side::Sell, 184, P + 2, true, TimeInForce::Gtc)
    );
    assert_eq!(
        subs[4],
        ("i5-9-5".into(), Side::Sell, 10, P + 3, true, TimeInForce::Gtc)
    );
    assert_eq!(subs[5], ("i5-9-6".into(), Side::Sell, 8, P + 4, true, TimeInForce::Gtc));
    assert_eq!(
        acts[6],
        Action::SetTimer {
            timer_id: Arc::from("i5_step"),
            delay_ns: 100_000_000
        }
    );
    assert_eq!(a.draws.n, 5);
    for (k, (cid, _, q, _, _, _)) in subs.iter().enumerate() {
        assert!(a.handle_report(&accepted(101 + k as i64, cid, *q, 2_000)).is_empty());
    }
    assert_eq!(a.n_live(), 6);
    // the bid retreats: renewal (rules 5-7)
    let acts = a.handle_market_data(&l1(3_000, Some((P - 10, 50)), Some((P + 2, 300))));
    // (1) the bid dust is cancelled, (2) row x=3 -> P-3, queue 2 u = 368 lots in one sized order
    assert_eq!(
        acts[0],
        Action::Cancel {
            symbol: Arc::from("BTCUSDT"),
            order_id: 102
        }
    );
    assert_eq!(
        acts[1],
        Action::Cancel {
            symbol: Arc::from("BTCUSDT"),
            order_id: 103
        }
    );
    assert_eq!(
        submit(&acts[2]),
        ("i5-9-7".into(), Side::Buy, 368, P - 3, true, TimeInForce::Gtc)
    );
    assert_eq!(submit(&acts[3]).2..=submit(&acts[3]).3, 10..=P - 4);
    assert_eq!(submit(&acts[4]).2..=submit(&acts[4]).3, 8..=P - 5);
    // (4) spread 5 >= 2: gap closing moves 92 lots (0.5 u) of the old ask touch to P-2
    assert_eq!(
        submit(&acts[5]),
        ("i5-9-10".into(), Side::Sell, 92, P - 2, true, TimeInForce::Gtc)
    );
    assert_eq!(
        acts[6],
        Action::Cancel {
            symbol: Arc::from("BTCUSDT"),
            order_id: 105
        }
    );
    assert_eq!(
        acts[7],
        Action::Cancel {
            symbol: Arc::from("BTCUSDT"),
            order_id: 106
        }
    );
    assert_eq!(
        submit(&acts[8]),
        ("i5-9-11".into(), Side::Sell, 10, P - 1, true, TimeInForce::Gtc)
    );
    assert_eq!(
        submit(&acts[9]),
        ("i5-9-12".into(), Side::Sell, 8, P, true, TimeInForce::Gtc)
    );
    assert_eq!(acts.len(), 10);
    assert_eq!(a.draws.n, 8);
    assert_eq!(a.episodes_open(), [true, false]);
    // the ACCEPTED of the moved order cancels its old-touch order (deferred until the replacement is accepted)
    let follow = a.handle_report(&accepted(110, "i5-9-10", 92, 4_000));
    assert_eq!(
        follow,
        vec![Action::Cancel {
            symbol: Arc::from("BTCUSDT"),
            order_id: 104
        }]
    );
    let h = a.handle();
    let d = resting_population_diagnostics(&h);
    assert_eq!(d["renewals"], json!({"bid": 1, "ask": 0}));
    assert_eq!(d["gap_closes"], json!({"bid": 0, "ask": 1}));
    assert_eq!(
        d["adds_by_routine"],
        json!({"renewal": 1, "rule7": 1, "step": 2, "dust": 8})
    );
    assert_eq!(d["phase_ns"], json!(12_345));
}

#[test]
fn event_response_by_hand() {
    // event response: perp jumps up 1 bp between two steps -> event on the ask; r = -0.5 of q = 300
    let draws = Draws::scripted(vec![0.0, 0.1, 0.9, 0.2, 0.9, 0.5, 0.9, 0.9]);
    let mut a = RestingPopulation::new(9, Arc::from("BTCUSDT"), draws, Arc::new(toy_params(true, true))).unwrap();
    let start = a.start_actions();
    assert_eq!(
        sub(&start[2]),
        Some(("PERP".into(), MarketDataKind::ReferenceTrades, None))
    );
    a.handle_market_data(&l1(10, Some((P, 400)), Some((P + 2, 300))));
    let rt = |t: i64, p: i64| {
        MarketEvent::Reference(Arc::new(ReferenceTrade {
            symbol: Arc::from("PERP"),
            time_ns: t,
            price: p,
            aggressor_side: Side::Buy,
        }))
    };
    a.handle_market_data(&rt(20, 20_000_000));
    let acts = a.handle_timer("i5_step", 0); // P1 recorded; no candidate yet; both sides step
    assert_eq!(acts.iter().filter(|x| matches!(x, Action::Submit(_))).count(), 6);
    for (k, x) in acts.iter().filter(|x| matches!(x, Action::Submit(_))).enumerate() {
        let (cid, _, q, _, _, _) = submit(x);
        a.handle_report(&accepted(201 + k as i64, &cid, q, 30));
    }
    a.handle_market_data(&rt(40, 20_002_000)); // +1 bp: move bucket 1_3
                                               // the touch of the ask is the own 184 lots at P+2 plus 116 of others
    let acts = a.handle_timer("i5_step", 100_000_000);
    assert_eq!(
        a.draws.n, 8,
        "phi + 2 per side, then bid net change + size and the ask event draw"
    );
    // bid steps normally (+184: one order), then the ask event: delta = floor(-0.5*300+0.5) = -150
    // -> the own 184-lot order at the touch is reduced to 34 (newest first, in place)
    assert_eq!(submit(&acts[0]).2, 184);
    let amend = acts
        .iter()
        .find(|x| matches!(x, Action::Amend { .. }))
        .expect("reduction");
    assert_eq!(
        *amend,
        Action::Amend {
            symbol: Arc::from("BTCUSDT"),
            order_id: 204,
            new_quantity: Some(34),
            new_price: None
        }
    );
    let h = a.handle();
    let rows = resting_event_rows_json(&h);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], "applied");
    assert_eq!(rows[0]["move"], "1_3");
    assert_eq!(rows[0]["lots"], -150);
    assert_eq!(rows[0]["q"], 300);
    let d = h.diag.borrow();
    assert_eq!(d.p1_price, vec![20_000_000, 20_002_000]);
}

fn et_params(mode: EventTakerMode, sizes: Option<Vec<f64>>) -> EtParams {
    EtParams {
        mode,
        inputs: Arc::new(EventTakerInputs {
            path: "toy".into(),
            sha256: "0".into(),
            mt_ppm: vec![500_000; 48],
        }),
        sizes_usdt: sizes.map(Arc::new),
        feed_symbol: Arc::from("PERP"),
        inverse: 1e7,
        min_notional_ticks: 50_000_000,
        conditional: None,
    }
}

#[test]
fn event_taker_block_and_children_by_hand() {
    let rt = |t: i64, p: i64| {
        MarketEvent::Reference(Arc::new(ReferenceTrade {
            symbol: Arc::from("PERP"),
            time_ns: t,
            price: p,
            aggressor_side: Side::Sell,
        }))
    };
    // block: one IOC for round(0.5 * q) at the threatened bid after a -1 bp move
    let mut a = EventTaker::new(
        6,
        Arc::from("BTCUSDT"),
        Draws::scripted(vec![7.0]),
        Arc::new(et_params(EventTakerMode::Block, None)),
    )
    .unwrap();
    let s = a.start_actions(0);
    assert_eq!(
        s[2],
        Action::SetTimer {
            timer_id: Arc::from("arb_step"),
            delay_ns: 7
        }
    );
    a.handle_market_data(&l1(1, Some((P, 1001)), Some((P + 2, 300))));
    a.handle_market_data(&rt(2, 20_000_000));
    assert_eq!(a.handle_timer("arb_step", 7).len(), 1);
    a.handle_market_data(&rt(3, 19_998_000));
    let acts = a.handle_timer("arb_step", 100_000_007);
    // total = (500000 * 1001 + 500000) // 1e6 = 501 lots
    assert_eq!(
        submit(&acts[0]),
        ("arb-6-1".into(), Side::Sell, 501, P, false, TimeInForce::Ioc)
    );
    assert_eq!(
        acts[1],
        Action::SetTimer {
            timer_id: Arc::from("arb_step"),
            delay_ns: 100_000_000
        }
    );
    let d = event_taker_diagnostics(&a.handle());
    assert_eq!(d["plans"], 1);
    assert_eq!(d["events"]["bid"]["1_3"], 1);
    // children: constant 60 USDT aggressors at P -> 60 lots each; 501 = 8 x 60 + 21 -> the 21
    // (< 60? no: >= m = 5) stays its own child; instants sorted
    let mut draws = vec![0.0];
    draws.extend([0.5; 9]); // nine size draws (constant grid)
    draws.extend([0.9, 0.0, 0.5, 0.1, 0.2, 0.3, 0.4, 0.6, 0.7]); // nine instants
    let mut a = EventTaker::new(
        6,
        Arc::from("BTCUSDT"),
        Draws::scripted(draws),
        Arc::new(et_params(EventTakerMode::Children, Some(vec![60.0; 1001]))),
    )
    .unwrap();
    a.start_actions(0);
    a.handle_market_data(&l1(1, Some((P, 1001)), Some((P + 2, 300))));
    a.handle_market_data(&rt(2, 20_000_000));
    a.handle_timer("arb_step", 0);
    a.handle_market_data(&rt(3, 19_998_000));
    let acts = a.handle_timer("arb_step", 100_000_000);
    // instant 0 -> sent now (the first size, 60); the rest are timers in increasing order
    assert_eq!(submit(&acts[0]).2, 60);
    let delays: Vec<i64> = acts[1..acts.len() - 1]
        .iter()
        .map(|x| match x {
            Action::SetTimer { delay_ns, .. } => *delay_ns,
            o => panic!("{o:?}"),
        })
        .collect();
    assert_eq!(
        delays,
        vec![
            100_000_000,
            200_000_000,
            300_000_000,
            400_000_000,
            500_000_000,
            600_000_000,
            700_000_000,
            900_000_000
        ]
    );
    // a child at the same best price is sent; once the level is gone the plan ends
    assert_eq!(submit(&a.handle_timer("arb_child_1", 200_000_000)[0]).2, 60);
    a.handle_market_data(&l1(250_000_000, Some((P - 1, 10)), Some((P + 2, 300))));
    assert!(a.handle_timer("arb_child_2", 300_000_000).is_empty());
    a.handle_market_data(&l1(350_000_000, Some((P, 10)), Some((P + 2, 300))));
    assert!(
        a.handle_timer("arb_child_3", 400_000_000).is_empty(),
        "the plan ended for good"
    );
    let d = event_taker_diagnostics(&a.handle());
    assert_eq!(d["children_not_sent_level_closed"], 2);
    assert_eq!(d["lots_requested"], 120);
}

#[test]
fn builders_on_a_real_config_and_determinism() {
    std::env::set_current_dir(repo()).unwrap();
    let cfg = marketlab_config::Config::from_yaml(&repo().join("configs/sim/heavy-synthetic.yaml")).expect("config");
    let sym = cfg.load_symbol().expect("symbol");
    let start = 8_662_000;
    let resolved = marketlab_config::resolve(&cfg, &sym, start).expect("resolve");
    let env = marketlab_agents::AgentEnv::from_resolved(42, &resolved, &sym, None).unwrap();
    let resting_env = RestingEnv::from_symbol(&sym).unwrap();
    assert_eq!(resting_env.inverse, 1e7);
    let id = resting_agent_id(&resolved.groups).expect("resting group");
    let g = resolved.groups.iter().find(|g| g.name == "i5").unwrap();
    let mut a = build_resting_population_concrete(g, 0, id, &env, &resting_env).unwrap();
    let mut b = build_resting_population_concrete(g, 0, id, &env, &resting_env).unwrap();
    assert!(a.params.event_response && a.params.v_anchor_bound_ppm == Some(171));
    let sa = a.start_actions();
    assert_eq!(sa, b.start_actions());
    assert!((0..100_000_000).contains(&a.phi_ns));
    assert_eq!(
        sub(&sa[2]),
        Some(("BTCUSDT-PERP".into(), MarketDataKind::ReferenceTrades, None))
    );
    for x in [&mut a, &mut b] {
        x.handle_market_data(&l1(5, Some((start, 3000)), Some((start + 1, 2500))));
    }
    assert_eq!(a.handle_timer("i5_step", a.phi_ns), b.handle_timer("i5_step", b.phi_ns));
    let gt = resolved.groups.iter().find(|g| g.name == "arb").unwrap();
    let (_boxed, h) = build_event_taker(gt, 0, id + 1, &env, &resting_env).unwrap();
    assert_eq!(h.params.mode, EventTakerMode::Children);
    assert_eq!(&*h.params.feed_symbol, "BTCUSDT-PERP");
    let (_boxed, h5) = build_resting_population(g, 0, id, &env, &resting_env).unwrap();
    assert_eq!(
        resting_inputs_manifest(&h5)["sha256"],
        "87704d086e28972370f016089851b0d24f7726361b307d0caa0bd8d7de914b85"
    );
}

#[test]
fn loaders_check_digest_and_tables() {
    let p = repo().join("configs/sim/inputs/resting_inputs.json.gz");
    let p = p.to_str().unwrap();
    let err = load_resting_inputs(p, &"0".repeat(64), InputBlocks::default()).unwrap_err();
    assert!(err.to_string().contains("sha256 mismatch"));
    let sha = "87704d086e28972370f016089851b0d24f7726361b307d0caa0bd8d7de914b85";
    let all = InputBlocks {
        event_blocks: true,
        net_change_tr: true,
        net_change_ex_event_tr: true,
        renewal_observed: true,
    };
    let i = load_resting_inputs(p, sha, all).unwrap();
    assert_eq!(i.dust_lots, [[66, 12], [61, 12]]);
    assert_eq!(i.e2_grid.len(), 8);
    assert_eq!(i.net_change.len(), 128);
    assert_eq!(i.net_change_tr.as_ref().unwrap().len(), 256);
    assert_eq!(i.event_response.as_ref().unwrap().len(), 48);
    let et = load_event_taker_inputs(p, sha).unwrap();
    // ask/lt1/16_64: mean_traded 0.9231192456124261 -> 923119 ppm
    assert_eq!(et.mt_ppm[ev_idx(ASK, 0, 3)], 923_119);
}

#[test]
fn writers_produce_the_run_files() {
    let draws = Draws::scripted(vec![1.0, 0.3, 0.95, 0.4, 0.95]);
    let mut a = RestingPopulation::new(9, Arc::from("BTCUSDT"), draws, Arc::new(toy_params(true, true))).unwrap();
    a.start_actions();
    a.handle_market_data(&l1(10, Some((P, 400)), Some((P + 2, 300))));
    a.handle_timer("i5_step", 1);
    let h = a.handle();
    let dir = std::env::temp_dir().join(format!("marketlab-resting-writers-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    write_touch_cancels(&dir, &h).unwrap();
    write_event_response(&dir, &h).unwrap();
    let et = EventTaker::new(
        6,
        Arc::from("BTCUSDT"),
        Draws::scripted(vec![0.0]),
        Arc::new(et_params(EventTakerMode::Block, None)),
    )
    .unwrap();
    write_event_taker_events(&dir, &et.handle()).unwrap();
    let mut rec = serde_json::Map::new();
    rec.insert("resting_population".into(), resting_population_diagnostics(&h));
    rec.insert("event_taker".into(), event_taker_diagnostics(&et.handle()));
    write_agent_diagnostics(&dir, &rec).unwrap();
    for (f, cols) in [
        ("i5_touch_cancels.parquet", 4),
        ("i5_p1.parquet", 4),
        ("i5_events.parquet", 17),
        ("event_taker_events.parquet", 9),
    ] {
        let file = std::fs::File::open(dir.join(f)).unwrap();
        let r = parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder::try_new(file).unwrap();
        assert_eq!(r.schema().fields().len(), cols, "{f}");
    }
    let text = std::fs::read_to_string(dir.join("m5_agents.json")).unwrap();
    assert!(text.starts_with("{\"event_taker\": {\"candidates\": 0, ") && text.ends_with("}\n"));
    assert_eq!(
        dumps_sorted(&json!({"b": 1e-5, "a": [0.5, 1e16, -0.0], "c": "é"})),
        r#"{"a": [0.5, 1e+16, -0.0], "b": 1e-05, "c": "\u00e9"}"#
    );
    let _ = std::fs::remove_dir_all(&dir);
}
