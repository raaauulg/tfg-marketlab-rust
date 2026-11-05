//! Runs every `testdata/golden/*.yaml` scenario against the engine (partial per-position matching of
//! reports and trades, exact final book).

use std::path::PathBuf;

use marketlab_core::engine::MatchingEngine;
use marketlab_core::types::*;
use serde_json::{json, Value};

fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../testdata/golden")
}

fn get<'a>(m: &'a serde_yaml::Value, k: &str) -> Option<&'a serde_yaml::Value> {
    m.get(k).filter(|v| !v.is_null())
}

fn geti(m: &serde_yaml::Value, k: &str) -> Option<i64> {
    get(m, k).map(|v| v.as_i64().unwrap_or_else(|| panic!("{k} not an int")))
}

fn build_order(spec: &serde_yaml::Value, order_id: i64) -> Order {
    let name = |k: &str| get(spec, k).map(|v| v.as_str().unwrap().to_string());
    let order = Order {
        order_id,
        client_order_id: name("client_order_id").unwrap_or_else(|| format!("c{order_id}")).into(),
        agent_id: geti(spec, "agent_id").unwrap(),
        symbol: name("symbol").unwrap_or_else(|| "BTCUSDT".into()).into(),
        side: Side::from_name(&name("side").unwrap()).unwrap(),
        otype: OrderType::from_name(&name("type").unwrap_or_else(|| "LIMIT".into())).unwrap(),
        quantity: geti(spec, "quantity").unwrap(),
        created_ns: geti(spec, "created_ns").unwrap(),
        price: geti(spec, "price"),
        stop_price: geti(spec, "stop_price"),
        time_in_force: name("time_in_force").map(|s| TimeInForce::from_name(&s).unwrap()),
        post_only: get(spec, "post_only").is_some_and(|v| v.as_bool().unwrap()),
        stp_mode: name("stp_mode")
            .map(|s| StpMode::from_name(&s).unwrap())
            .unwrap_or_default(),
        accepted_ns: None,
        replaces_order_id: None,
    };
    order.validate().unwrap_or_else(|e| panic!("invalid golden order: {e}"));
    order
}

fn opt(v: Option<i64>) -> Value {
    v.map_or(Value::Null, |x| json!(x))
}

fn report_field(r: &ExecutionReport, k: &str) -> Value {
    match k {
        "order_id" => json!(r.order_id),
        "client_order_id" => json!(&*r.client_order_id),
        "agent_id" => json!(r.agent_id),
        "symbol" => json!(&*r.symbol),
        "status" => json!(r.status.as_str()),
        "time_ns" => json!(r.time_ns),
        "last_filled_qty" => json!(r.last_filled_qty),
        "last_filled_price" => opt(r.last_filled_price),
        "cumulative_filled_qty" => json!(r.cumulative_filled_qty),
        "remaining_qty" => json!(r.remaining_qty),
        "fee_paid" => json!(r.fee_paid),
        "fee_asset" => r.fee_asset.as_ref().map_or(Value::Null, |a| json!(&**a)),
        "reason" => r.reason.map_or(Value::Null, |x| json!(x.as_str())),
        "trade_id" => opt(r.trade_id),
        "replaces_order_id" => opt(r.replaces_order_id),
        _ => panic!("unknown report field {k}"),
    }
}

fn trade_field(t: &Trade, k: &str) -> Value {
    match k {
        "trade_id" => json!(t.trade_id),
        "symbol" => json!(&*t.symbol),
        "price" => json!(t.price),
        "quantity" => json!(t.quantity),
        "time_ns" => json!(t.time_ns),
        "aggressor_side" => json!(t.aggressor_side.as_str()),
        "maker_order_id" => json!(t.maker_order_id),
        "taker_order_id" => json!(t.taker_order_id),
        "maker_agent_id" => json!(t.maker_agent_id),
        "taker_agent_id" => json!(t.taker_agent_id),
        "buyer_is_maker" => json!(t.buyer_is_maker()),
        _ => panic!("unknown trade field {k}"),
    }
}

fn seq(v: Option<&serde_yaml::Value>) -> &[serde_yaml::Value] {
    v.and_then(|v| v.as_sequence()).map_or(&[][..], |s| s.as_slice())
}

fn run(path: &PathBuf) {
    let raw: serde_yaml::Value = serde_yaml::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let name = raw["name"].as_str().unwrap().to_string();
    let spec = raw.get("spec").cloned().unwrap_or(serde_yaml::Value::Null);
    let sp = SymbolSpec::new(
        "BTCUSDT",
        geti(&spec, "price_tick").unwrap_or(1),
        geti(&spec, "lot_step").unwrap_or(1),
        geti(&spec, "min_notional").unwrap_or(0),
    );
    let mut engine = MatchingEngine::new(sp);

    for o in seq(raw.get("setup")) {
        let id = engine.next_order_id();
        let r = engine.submit_plain(build_order(o, id), None, None);
        assert_ne!(
            r.reports[0].status,
            OrderStatus::Rejected,
            "{name}: setup rejected: {:?}",
            r.reports[0]
        );
    }

    for (i, step) in seq(raw.get("steps")).iter().enumerate() {
        let ctx = format!("{name} step {i}");
        let result = if let Some(s) = step.get("submit") {
            let id = engine.next_order_id();
            let order = build_order(s, id);
            let (mut aq, mut ab) = (None, None);
            if let Some(h) = step.get("hooks") {
                for (k, v) in h.as_mapping().unwrap() {
                    match k.as_str().unwrap() {
                        "available_quote" => aq = v.as_i64(),
                        "available_base" => ab = v.as_i64(),
                        other => panic!("{ctx}: unknown hook {other}"),
                    }
                }
            }
            engine.submit_plain(order, aq, ab)
        } else if let Some(c) = step.get("cancel") {
            engine.cancel("BTCUSDT", geti(c, "order_id").unwrap(), geti(c, "event_ns").unwrap())
        } else if let Some(a) = step.get("amend") {
            engine.amend(
                "BTCUSDT",
                geti(a, "order_id").unwrap(),
                geti(a, "event_ns").unwrap(),
                geti(a, "new_quantity"),
                geti(a, "new_price"),
                &mut marketlab_core::engine::NoHook,
            )
        } else {
            panic!("{ctx}: step has no submit/cancel/amend");
        };
        let expect = step.get("expect");
        let exp_reports = seq(expect.and_then(|e| e.get("reports")));
        assert_eq!(
            result.reports.len(),
            exp_reports.len(),
            "{ctx}: report count: {:?}",
            result.reports
        );
        for (j, (a, e)) in result.reports.iter().zip(exp_reports).enumerate() {
            for (k, v) in e.as_mapping().unwrap() {
                let k = k.as_str().unwrap();
                let want: Value = serde_yaml::from_value(v.clone()).unwrap();
                assert_eq!(report_field(a, k), want, "{ctx} report[{j}].{k}: {a:?}");
            }
        }
        let exp_trades = seq(expect.and_then(|e| e.get("trades")));
        assert_eq!(
            result.trades.len(),
            exp_trades.len(),
            "{ctx}: trade count: {:?}",
            result.trades
        );
        for (j, (a, e)) in result.trades.iter().zip(exp_trades).enumerate() {
            for (k, v) in e.as_mapping().unwrap() {
                let k = k.as_str().unwrap();
                let want: Value = serde_yaml::from_value(v.clone()).unwrap();
                assert_eq!(trade_field(a, k), want, "{ctx} trade[{j}].{k}: {a:?}");
            }
        }
    }

    let fb = raw.get("final_book").cloned().unwrap_or(serde_yaml::Value::Null);
    let book = engine.book();
    for (side_name, side) in [("bids", Side::Buy), ("asks", Side::Sell)] {
        let exp = seq(fb.get(side_name));
        let act = if side == Side::Buy {
            book.bid_levels()
        } else {
            book.ask_levels()
        };
        assert_eq!(act.len(), exp.len(), "{name}: {side_name} level count: {act:?}");
        for (lvl, e) in act.iter().zip(exp) {
            assert_eq!(lvl.price, geti(e, "price").unwrap(), "{name}: {side_name} price");
            assert_eq!(
                lvl.quantity,
                geti(e, "quantity").unwrap(),
                "{name}: {side_name} qty @{}",
                lvl.price
            );
            let ids: Vec<i64> = book.level_orders(side, lvl.price).iter().map(|o| o.order_id).collect();
            if let Some(want) = e.get("order_ids") {
                let want: Vec<i64> = want
                    .as_sequence()
                    .unwrap()
                    .iter()
                    .map(|x| x.as_i64().unwrap())
                    .collect();
                assert_eq!(ids, want, "{name}: {side_name} FIFO @{}", lvl.price);
            }
        }
    }
    let mut want: Vec<i64> = seq(fb.get("stops")).iter().map(|x| x.as_i64().unwrap()).collect();
    let mut got: Vec<i64> = book.stop_orders().iter().map(|o| o.order_id).collect();
    want.sort();
    got.sort();
    assert_eq!(got, want, "{name}: pending stops");
}

#[test]
fn all_golden_scenarios_pass() {
    let mut paths: Vec<PathBuf> = std::fs::read_dir(golden_dir())
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "yaml"))
        .collect();
    paths.sort();
    assert!(
        paths.len() >= 25,
        "expected the 25 golden scenarios, found {}",
        paths.len()
    );
    for p in &paths {
        run(p);
        eprintln!("golden ok: {}", p.file_name().unwrap().to_string_lossy());
    }
    eprintln!("{} goldens passed", paths.len());
}
