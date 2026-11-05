//! Exact verification of the deterministic MarketMaker logic against recorded traces.
//!
//! `testdata/mm/mm-traces.json.gz` was recorded from the Python reference implementation of the
//! market maker (constant gamma and quote size, so its generator is never read), fed a
//! synthetic event stream (L1 views incl. stale / tied / one-sided, prints and sweeps, reports of a
//! fake exchange incl. post-only rejections, amend replacements, in-place reductions, coid-less
//! rejections, fills with base fees, reference trades, timers). Every event is replayed here and
//! the returned actions and the state after it (position, base units, fair bit for bit, view,
//! post-only rejection count) must be identical.

use flate2::read::GzDecoder;
use marketlab_agents_mm::checker::Checker;
use marketlab_agents_mm::{MarketMaker, MmParams};
use marketlab_config::{Dist, FlowSource, ImpactShape};
use marketlab_core::kernel::{Action, MarketDataKind, MarketEvent};
use marketlab_core::types::*;
use rand::SeedableRng;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

fn load() -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testdata/mm/mm-traces.json.gz");
    let f = std::fs::File::open(&p).expect("trace file");
    serde_json::from_reader(GzDecoder::new(f)).expect("json")
}

fn oi(v: &Value) -> Option<i64> {
    v.as_i64()
}
fn of(v: &Value) -> Option<f64> {
    v.as_f64()
}

fn params(v: &Value) -> MmParams {
    let i = |k: &str| v[k].as_i64().unwrap_or_else(|| panic!("{k}"));
    let f = |k: &str| v[k].as_f64().unwrap_or_else(|| panic!("{k}"));
    let b = |k: &str| v[k].as_bool().unwrap();
    let s = |k: &str| Arc::<str>::from(v[k].as_str().unwrap());
    let q = &v["quote_size_lots"];
    let quote = match q["dist"].as_str().unwrap() {
        "constant" => Dist::Constant(q["value"].as_f64().unwrap()),
        other => panic!("unsupported dist {other}"),
    };
    MmParams {
        gamma: f("gamma"),
        kappa: f("kappa"),
        tick_size: f("tick_size"),
        step_size: f("step_size"),
        horizon_ns: i("horizon_ns"),
        sigma_bps_per_sqrt_s: f("sigma_bps_per_sqrt_s"),
        quote_size_lots: quote,
        inventory_limit_lots: i("inventory_limit_lots"),
        requote_interval_ns: i("requote_interval_ns"),
        requote_on_mid_move_bps: f("requote_on_mid_move_bps"),
        max_quote_distance_relative: f("max_quote_distance_relative"),
        base_asset: s("base_asset"),
        base_units_per_lot: i("base_units_per_lot"),
        min_notional_ticks: i("min_notional_ticks"),
        maker_only: b("maker_only"),
        event_requote: b("event_requote"),
        requote_threshold_ticks: i("requote_threshold_ticks"),
        min_requote_interval_ns: i("min_requote_interval_ns"),
        fallback_interval_ns: i("fallback_interval_ns"),
        inventory_skew: b("inventory_skew"),
        skew_coef: f("skew_coef"),
        max_skew_ticks: i("max_skew_ticks"),
        size_taper_start: f("size_taper_start"),
        nominal_quote_lots: f("nominal_quote_lots"),
        flow_fair: b("flow_fair"),
        flow_source: if v["flow_source"] == "own_fills" {
            FlowSource::OwnFills
        } else {
            FlowSource::PublicTape
        },
        flow_impact_ticks: f("flow_impact_ticks"),
        flow_ref_lots: f("flow_ref_lots"),
        flow_shape: if v["flow_shape"] == "linear" {
            ImpactShape::Linear
        } else {
            ImpactShape::Sqrt
        },
        flow_cap: f("flow_cap"),
        fair_half_life_ns: oi(&v["fair_half_life_ns"]),
        fair_max_dev_ticks: of(&v["fair_max_dev_ticks"]),
        inventory_scale: f("inventory_scale"),
        reference_tape: b("reference_tape"),
        reference_symbol: s("reference_symbol"),
        reference_pass_through: f("reference_pass_through"),
        level_anchor: b("level_anchor"),
        level_anchor_base_ticks: i("level_anchor_base_ticks"),
        reaction_ppm: oi(&v["reaction_ppm"]),
        quoting_layer: b("quoting_layer"),
        ql_theta_j: i("ql_theta_j"),
        ql_theta_w: i("ql_theta_w"),
        ql_theta_r: i("ql_theta_r"),
        ql_clause2_expiry_ns: oi(&v["ql_clause2_expiry_ns"]),
    }
}

fn side(v: &Value) -> Side {
    Side::from_name(v.as_str().unwrap()).unwrap()
}

fn report(e: &Value, agent_id: i64, symbol: &Arc<str>) -> ExecutionReport {
    ExecutionReport {
        order_id: e["oid"].as_i64().unwrap(),
        client_order_id: Arc::from(e["coid"].as_str().unwrap()),
        agent_id,
        symbol: symbol.clone(),
        status: OrderStatus::from_name(e["status"].as_str().unwrap()).unwrap(),
        time_ns: e["t"].as_i64().unwrap(),
        last_filled_qty: e["lfq"].as_i64().unwrap(),
        last_filled_price: oi(&e["lfp"]),
        cumulative_filled_qty: e["cum"].as_i64().unwrap(),
        remaining_qty: e["rem"].as_i64().unwrap(),
        fee_paid: e["fee"].as_i64().unwrap(),
        fee_asset: e["fee_asset"].as_str().map(Arc::from),
        reason: e["reason"].as_str().map(|r| RejectReason::from_name(r).unwrap()),
        trade_id: None,
        replaces_order_id: oi(&e["replaces"]),
    }
}

fn kind_name(k: MarketDataKind) -> &'static str {
    match k {
        MarketDataKind::L1 => "L1",
        MarketDataKind::L2 => "L2",
        MarketDataKind::Trades => "TRADES",
        MarketDataKind::ReferenceTrades => "REFERENCE_TRADES",
    }
}

fn enc(a: &Action) -> Value {
    match a {
        Action::Subscribe(s) => json!(["sub", &*s.symbol, kind_name(s.kind)]),
        Action::SetTimer { timer_id, delay_ns } => json!(["timer", &**timer_id, delay_ns]),
        Action::Submit(s) => json!([
            "submit",
            &*s.client_order_id,
            s.side.as_str(),
            s.quantity,
            s.price,
            s.post_only,
            s.time_in_force.map(|t| t.as_str()),
            s.otype.as_str()
        ]),
        Action::Cancel { order_id, .. } => json!(["cancel", order_id]),
        Action::Amend {
            order_id,
            new_quantity,
            new_price,
            ..
        } => json!(["amend", order_id, new_quantity, new_price]),
    }
}

fn state(mm: &MarketMaker) -> Value {
    json!({"pos": mm.position, "bu": mm.base_units, "fair": mm.fair, "vb": mm.view_bid, "va": mm.view_ask, "por": mm.post_only_rejections})
}

#[test]
fn recorded_traces_identical() {
    let data = load();
    let scenarios = data["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 23, "expected the 23 recorded scenarios");
    for sc in scenarios {
        let name = sc["name"].as_str().unwrap();
        let agent_id = sc["agent_id"].as_i64().unwrap();
        let symbol: Arc<str> = Arc::from(sc["symbol"].as_str().unwrap());
        let mut mm = MarketMaker::new(
            agent_id,
            symbol.clone(),
            rand_xoshiro::Xoshiro256PlusPlus::seed_from_u64(0),
            params(&sc["params"]),
        )
        .unwrap();
        if let Some(c) = sc.get("checker") {
            // Scenarios whose checker deliberately differs from the engine (it then flags).
            let p = mm.params().clone();
            mm.handle().obs.borrow_mut().checker = Some(Checker::new(
                c["theta_j"].as_i64().unwrap(),
                c["theta_w"].as_i64().unwrap(),
                c["theta_r"].as_i64().unwrap(),
                c["interval_ns"].as_i64().unwrap(),
                p.min_notional_ticks,
                oi(&c["expiry_ns"]),
            ));
        }
        let steps = sc["steps"].as_array().unwrap();
        let mut n_actions = 0usize;
        for (k, step) in steps.iter().enumerate() {
            let e = &step["ev"];
            let t = e["t"].as_i64().unwrap();
            let acts = match e["k"].as_str().unwrap() {
                "start" => mm.start_actions(),
                "timer" => mm.handle_timer(e["id"].as_str().unwrap(), t),
                "rep" => mm.handle_report(&report(e, agent_id, &symbol)),
                "l1" => mm.handle_market_data(&MarketEvent::L1(L1Quote {
                    bid_price: oi(&e["bid"]),
                    bid_qty: oi(&e["bq"]).unwrap_or(0),
                    ask_price: oi(&e["ask"]),
                    ask_qty: oi(&e["aq"]).unwrap_or(0),
                    time_ns: t,
                })),
                "trade" => mm.handle_market_data(&MarketEvent::Trade(Arc::new(PublicTrade {
                    trade_id: e["id"].as_i64().unwrap(),
                    symbol: symbol.clone(),
                    price: e["price"].as_i64().unwrap(),
                    quantity: e["qty"].as_i64().unwrap(),
                    time_ns: t,
                    aggressor_side: side(&e["aggr"]),
                }))),
                "ref" => mm.handle_market_data(&MarketEvent::Reference(Arc::new(ReferenceTrade {
                    symbol: Arc::from(e["sym"].as_str().unwrap()),
                    time_ns: t,
                    price: e["price"].as_i64().unwrap(),
                    aggressor_side: side(&e["aggr"]),
                }))),
                other => panic!("event kind {other}"),
            };
            n_actions += acts.len();
            let got: Vec<Value> = acts.iter().map(enc).collect();
            let want = step["acts"].as_array().unwrap();
            assert_eq!(&got, want, "scenario {name}, step {k}, event {e}");
            assert_eq!(state(&mm), step["st"], "scenario {name}, step {k} state, event {e}");
        }
        if let Some(q) = sc.get("ql") {
            let ql = mm.ql.as_ref().unwrap();
            let tags = ["J", "S", "R", "R_RETURN", "G", "F", "L"];
            for (i, t) in tags.iter().enumerate() {
                let want = q["actions_by_tag"].get(*t).and_then(|v| v.as_u64()).unwrap_or(0);
                assert_eq!(mm.ql_actions_by_tag[i], want, "scenario {name}: actions tagged {t}");
            }
            assert_eq!(
                ql.s_decisions,
                q["s_decisions"].as_u64().unwrap(),
                "scenario {name}: S decisions"
            );
            assert_eq!(
                mm.ql_messages,
                q["messages_sent"].as_u64().unwrap(),
                "scenario {name}: messages"
            );
            assert_eq!(
                mm.ql_l1_out_of_order,
                q["l1_out_of_order"].as_u64().unwrap(),
                "scenario {name}: stale L1"
            );
            eprintln!("  ql tags {:?} s_decisions {}", mm.ql_actions_by_tag, ql.s_decisions);
        }
        // Observation-only diagnostics: identical to the recording (counters and floats, bit for bit).
        if let Some(d) = sc.get("diag") {
            let h = mm.handle();
            assert_eq!(
                h.flow_fair_json(),
                d["flow_fair"],
                "scenario {name}: flow_fair_diagnostics"
            );
            assert_eq!(
                h.quoting_layer_json(),
                d["quoting_layer"],
                "scenario {name}: quoting_layer_diagnostics"
            );
        }
        let amended = steps.iter().filter(|s| s["ev"]["status"] == "AMENDED").count();
        eprintln!(
            "{name}: {} events, {n_actions} actions identical, {amended} AMENDED, {} warnings",
            steps.len(),
            mm.warnings()
        );
    }
}
