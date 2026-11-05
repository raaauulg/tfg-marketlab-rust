//! Rejections that the validation must raise at load.

mod common;

use marketlab_config::yamlx::load_yaml_file;
use marketlab_config::Config;
use serde_json::{json, Value};
use std::path::Path;

fn base() -> Value {
    common::enter_repo();
    load_yaml_file(Path::new("configs/sim/default.yaml")).unwrap()
}

fn err_of(v: &Value) -> String {
    match Config::parse(v) {
        Ok(_) => "<accepted>".into(),
        Err(e) => format!("{e:#}"),
    }
}

fn expect_err(v: &Value, needle: &str) {
    let e = err_of(v);
    assert!(e.contains(needle), "expected error containing {needle:?}, got: {e}");
}

#[test]
fn default_is_valid() {
    assert_eq!(err_of(&base()), "<accepted>");
}

#[test]
fn unknown_keys_are_rejected_at_every_level() {
    let mut v = base();
    v["bogus"] = json!(1);
    expect_err(&v, "bogus");
    let mut v = base();
    v["run"]["bogus"] = json!(1);
    expect_err(&v, "bogus");
    let mut v = base();
    v["latency"]["default"]["inbound"]["bogus"] = json!(1);
    expect_err(&v, "bogus");
    let mut v = base();
    v["population"][0]["bogus"] = json!(1);
    expect_err(&v, "bogus");
    let mut v = base();
    v["population"][0]["params"]["bogus"] = json!(1);
    expect_err(&v, "unknown params key");
    let mut v = base();
    v["health"]["bogus"] = json!(1);
    expect_err(&v, "bogus");
}

#[test]
fn start_price_must_be_exact() {
    let mut v = base();
    v["run"]["start_price"] = json!(87395.27);
    expect_err(&v, "exact decimal");
    v["run"]["start_price"] = json!(true);
    expect_err(&v, "exact decimal");
    v["run"]["start_price"] = json!("87395.27");
    assert_eq!(err_of(&v), "<accepted>");
    v["run"]["start_price"] = json!(87395);
    assert_eq!(err_of(&v), "<accepted>");
    v["run"]["start_price"] = json!("-1");
    expect_err(&v, "> 0");
}

#[test]
fn provenance_rules() {
    let mut v = base();
    v["run"]["start_price_provenance"] = json!({"source": "manual"});
    expect_err(&v, "without a pinned start_price");
    v["run"]["start_price"] = json!("80000");
    assert_eq!(err_of(&v), "<accepted>");
    v["run"]["start_price_provenance"] = json!({"source": "rest"});
    expect_err(&v, "not implemented");
    v["run"]["start_price_provenance"] = json!({"source": "capture", "symbol": "BTCUSDT"});
    expect_err(&v, "requires symbol, window_start and command");
    v["run"]["start_price_provenance"] =
        json!({"source": "capture", "symbol": "BTCUSDT", "window_start": "2026-09-28T02:49:00", "command": "x"});
    expect_err(&v, "timezone-aware");
    v["run"]["start_price_provenance"] =
        json!({"source": "capture", "symbol": "BTCUSDT", "window_start": "2026-09-28T02:49:00+02:00", "command": "x"});
    expect_err(&v, "UTC");
    v["run"]["start_price_provenance"] =
        json!({"source": "capture", "symbol": "ETHUSDT", "window_start": "2026-09-28T02:49:00Z", "command": "x"});
    expect_err(&v, "must equal run.symbol");
    v["run"]["start_price_provenance"] =
        json!({"source": "capture", "symbol": "BTCUSDT", "window_start": "2026-09-28T02:49:00Z", "command": "x"});
    assert_eq!(err_of(&v), "<accepted>");
}

#[test]
fn durations_are_exact() {
    let mut v = base();
    v["run"]["duration"] = json!("1.5ns");
    expect_err(&v, "whole number of nanoseconds");
    v["run"]["duration"] = json!("0s");
    expect_err(&v, "> 0");
    v["run"]["duration"] = json!("6 parsecs");
    expect_err(&v, "invalid duration");
    v["latency"]["default"]["inbound"] = json!({"dist": "uniform", "low": "3ms", "high": "2ms"});
    v["run"]["duration"] = json!("6h");
    expect_err(&v, "low_ns must not be greater");
}

#[test]
fn retired_btc_keys_are_rejected() {
    let mut v = base();
    v["population"][0]["initial_balance"]["base"] = json!(1);
    expect_err(&v, "base_notional");
    let mut v = base();
    v["initial_liquidity"]["qty_per_level"] = json!(0.1);
    expect_err(&v, "qty_per_level_notional");
    for (old, needle) in [
        ("inventory_limit", "inventory_limit_notional"),
        ("size", "size_notional"),
        ("kappa", "kappa_per_bps"),
    ] {
        let mut v = base();
        v["population"][0]["params"][old] = json!(1);
        expect_err(&v, needle);
    }
}

#[test]
fn group_names_and_types() {
    let mut v = base();
    v["population"][0]["name"] = json!("Bad Name");
    expect_err(&v, "must match");
    let mut v = base();
    let n = v["population"][1]["name"].clone();
    v["population"][0]["name"] = n;
    expect_err(&v, "unique");
    let mut v = base();
    v["population"][0]["type"] = json!("Magician");
    expect_err(&v, "unknown agent type");
    let mut v = base();
    v["population"][0]["latency"] = json!("nope");
    expect_err(&v, "unknown latency profile");
    let mut v = base();
    v["population"][0]["count"] = json!(0);
    expect_err(&v, "count must be > 0");
}

#[test]
fn ordered_market_data_scope() {
    let mut v = base();
    v["population"][0]["ordered_market_data"] = json!(true);
    expect_err(&v, "ordered_market_data: true is only admitted");
    v["population"][0]["ordered_market_data"] = json!("yes");
    expect_err(&v, "bool");
}

#[test]
fn group_fees() {
    let mut v = base();
    v["population"][0]["fees"] = json!({"maker_rate_e8": -100000, "taker_rate_e8": 0});
    expect_err(&v, "rebate cannot exceed");
    v["population"][0]["fees"] = json!({"maker_rate_e8": -200000, "taker_rate_e8": 500000});
    expect_err(&v, "maker_rate_e8");
    v["population"][0]["fees"] = json!({"maker_rate_e8": -100000, "taker_rate_e8": 100000});
    assert_eq!(err_of(&v), "<accepted>");
}

#[test]
fn market_maker_blocks() {
    let mut v = base();
    let mm = v["population"]
        .as_array()
        .unwrap()
        .iter()
        .position(|g| g["type"] == "MarketMaker")
        .unwrap();
    v["population"][mm]["params"]["flow_fair"] = json!({"enabled": true});
    expect_err(&v, "is required when enabled is true");
    v["population"][mm]["params"]["flow_fair"] = json!({"enabled": false});
    assert_eq!(err_of(&v), "<accepted>");
    v["population"][mm]["params"]["quoting_layer"] =
        json!({"enabled": true, "theta_j_median_ticks": 5, "theta_j_sigma": 0.3});
    expect_err(&v, "requires params.maker_only");
    v["population"][mm]["params"]["maker_only"] = json!({"enabled": true, "extra": 1});
    expect_err(&v, "extra");
    v["population"][mm]["params"]["maker_only"] = json!({"enabled": "true"});
    expect_err(&v, "bool");
    v["population"][mm]["params"]["maker_only"] = json!({"enabled": true});
    v["population"][mm]["params"]["quoting_layer"] = json!({"enabled": false});
    v["population"][mm]["params"]["reference_tape"] =
        json!({"enabled": true, "symbol": "BTCUSDT-PERP", "pass_through": 1.0});
    expect_err(&v, "requires params.flow_fair");
}

#[test]
fn event_taker_and_resting_population_rules() {
    let inputs = json!({"path": "x.json", "sha256": "abc"});
    let mut v = base();
    v["population"].as_array_mut().unwrap().push(json!({
        "name": "arb", "type": "event_taker", "count": 1, "latency": "default",
        "initial_balance": {"quote": 1000, "base_notional": 1000},
        "params": {"mode": "block", "inputs": inputs}
    }));
    expect_err(&v, "requires fundamental.process: replay or sv_jumps");
    let mut w = base();
    w["population"].as_array_mut().unwrap().push(json!({
        "name": "arb", "type": "event_taker", "count": 1, "latency": "default", "l1_min_interval_ms": 100,
        "initial_balance": {"quote": 1000, "base_notional": 1000},
        "params": {"mode": "block", "inputs": inputs}
    }));
    expect_err(&w, "unconflated L1");
    let mut w = base();
    w["population"].as_array_mut().unwrap().push(json!({
        "name": "arb", "type": "event_taker", "count": 1, "latency": "default",
        "initial_balance": {"quote": 1000, "base_notional": 1000},
        "params": {"mode": "children", "inputs": inputs}
    }));
    expect_err(&w, "aggressor_sizes is required");
    // RestingPopulation: needs ordered_market_data and latency default
    let mut w = base();
    w["initial_liquidity"]["withdraw_at"] = json!("60s");
    w["population"].as_array_mut().unwrap().push(json!({
        "name": "resting", "type": "RestingPopulation", "count": 1, "latency": "default",
        "initial_balance": {"quote": 1000, "base_notional": 1000},
        "params": {"inputs": inputs, "v_conditioning": false, "deposit_scale": 1.0}
    }));
    expect_err(&w, "ordered_market_data: true");
    w["population"][5]["ordered_market_data"] = json!(true);
    assert_eq!(err_of(&w), "<accepted>");
    w["population"][5]["count"] = json!(2);
    expect_err(&w, "count must be 1");
    w["population"][5]["count"] = json!(1);
    // not last
    let g = w["population"].as_array_mut().unwrap().remove(5);
    w["population"].as_array_mut().unwrap().insert(0, g);
    expect_err(&w, "must be the last group");
}

#[test]
fn withdraw_at_rules() {
    let mut v = base();
    v["initial_liquidity"]["withdraw_at"] = json!("60s");
    expect_err(&v, "only valid with a RestingPopulation");
    v["initial_liquidity"]["withdraw_at"] = Value::Null;
    assert_eq!(err_of(&v), "<accepted>");
}

#[test]
fn health_and_fundamental_domains() {
    let mut v = base();
    v["health"]["price_band"] = json!([2.0, 1.0]);
    expect_err(&v, "ordered");
    let mut v = base();
    v["fundamental"]["process"] = json!("brownian");
    expect_err(&v, "unknown process");
    let mut v = base();
    v["fundamental"]["sigma_annual"] = json!(-1.0);
    expect_err(&v, ">= 0");
    let mut v = base();
    v["fees"]["maker_bps"] = json!(10001);
    expect_err(&v, "[0, 10000]");
}

#[test]
fn sv_jumps_and_replay_validation() {
    let mut v = base();
    v["fundamental"] = json!({"process": "sv_jumps", "sv_jumps": {
        "step_ms": 300, "kappa_per_s": "0.1", "mu_logvar": "-1", "xi_per_sqrt_s": "0.5", "jump_rate_per_s": "0.01",
        "jump_up_prob": "0.5", "jump_up_mean_bps": "2", "jump_down_mean_bps": "2",
        "estimation_provenance": {"command": "c", "commit": "d", "file": "f"}}});
    expect_err(&v, "divide 1000");
    v["fundamental"]["sv_jumps"]["step_ms"] = json!(100);
    assert_eq!(err_of(&v), "<accepted>");
    v["fundamental"]["sv_jumps"]["kappa_per_s"] = json!(0.1);
    expect_err(&v, "string");
    v["fundamental"]["sv_jumps"]["kappa_per_s"] = json!("0.1");
    v["fundamental"]["sv_jumps"]["jump_up_prob"] = json!("1.5");
    expect_err(&v, "[0, 1]");
    v["fundamental"]["sv_jumps"]["jump_up_prob"] = json!("0.5");
    v["fundamental"]["sv_jumps"]["return_ar1_phi"] = json!("0.3");
    assert_eq!(err_of(&v), "<accepted>");
    v["fundamental"]["sv_jumps"]["step_ms"] = json!(500);
    expect_err(&v, "requires step_ms = 100");
    v["fundamental"]["sv_jumps"]["step_ms"] = json!(100);
    v["fundamental"]["sv_jumps"]["slow_factor"] = json!({"kappa_per_s": "0.2", "xi_per_sqrt_s": "0.1"});
    expect_err(&v, "must be < kappa_per_s");
    // replay
    let f = json!({"name": "BTCUSDT-aggTrades-2026-09-28.zip", "sha256": "0".repeat(64)});
    let mut w = base();
    w["fundamental"] = json!({"process": "replay", "replay": {
        "source": "binance_um_aggtrades", "symbol": "BTCUSDT", "window_start": "2026-09-28T00:00:00Z",
        "files": [f], "base_ticks": 8000000, "base_provenance": {"file": "x"}}});
    assert_eq!(err_of(&w), "<accepted>");
    w["fundamental"]["replay"]["base_ticks"] = json!(8000000.0);
    expect_err(&w, "strict integer");
    w["fundamental"]["replay"]["base_ticks"] = json!(8000000);
    w["fundamental"]["replay"]["files"][0]["sha256"] = json!("ABC");
    expect_err(&w, "64 lowercase hex");
    w["fundamental"]["replay"]["files"][0]["sha256"] = json!("0".repeat(64));
    w["fundamental"]["replay"]["files"][0]["name"] = json!("ETHUSDT-aggTrades-2026-09-28.zip");
    expect_err(&w, "not an aggTrades file");
}

#[test]
fn symbol_overrides_revalidate() {
    common::enter_repo();
    let sym = marketlab_config::SymbolConfig::from_yaml(Path::new("configs/symbols/BTCUSDT.yaml")).unwrap();
    let ov = marketlab_config::SymbolOverrides {
        tick_size: Some(marketlab_config::Decimal::parse("0.0000001").unwrap()),
        ..Default::default()
    };
    assert!(
        sym.with_overrides(&ov).is_err(),
        "tick*step not a multiple of the quote unit"
    );
    let ov = marketlab_config::SymbolOverrides {
        max_qty: Some(marketlab_config::Decimal::parse("0.000001").unwrap()),
        ..Default::default()
    };
    assert!(sym.with_overrides(&ov).is_err(), "max_qty below min_qty");
}
