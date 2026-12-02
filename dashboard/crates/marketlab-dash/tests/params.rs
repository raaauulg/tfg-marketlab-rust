//! The criterion of the parameter catalogue: every parameter the controls offer changes the market (the
//! event log) at both ends of its range, except the fees, which may change only the accounts (no agent
//! of the model reads them within a run); the table of its effect on the number of trades and the mean
//! spread says which way. Heavy (two runs per parameter): `cargo test --release -p marketlab-dash --test
//! params -- --ignored --nocapture`. `MLF_PARAMS_PRESET=<id>` runs it on another preset (a real window:
//! `ventana-20260921T12Z`), `MLF_PARAMS_SECONDS=<s>` with another horizon (120 s by default),
//! `MLF_PARAMS=<prefix>` only the parameters whose id starts with it.

mod common;

use common::{deps, presets};
use marketlab_dash::engine::{Engine, EngineConfig};
use marketlab_dash::settings::SessionRequest;
use marketlab_dash::wire::{Frame, EMPTY_PRICE};
use serde_json::{json, Map, Value};

/// The preset and the horizon of the runs.
fn setup() -> (String, f64) {
    let preset = std::env::var("MLF_PARAMS_PRESET").unwrap_or_else(|_| "sintetico".into());
    let seconds = std::env::var("MLF_PARAMS_SECONDS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(120.0);
    (preset, seconds)
}

/// Trades, mean spread in ticks (over the quanta with both sides), and the event-log and economic hashes
/// of a run.
fn run(overrides: Map<String, Value>) -> (usize, f64, String, String) {
    let (preset, seconds) = setup();
    let req = SessionRequest {
        preset: Some(preset),
        seed: Some(1),
        duration_s: Some(seconds),
        warmup_s: Some(0.0),
        seats: Some(0),
        overrides: Some(overrides),
        probes: Some(false),
        ..SessionRequest::default()
    };
    let desc = presets().resolve(&req, "s-params").unwrap();
    let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    let mut frames: Vec<Frame> = Vec::new();
    while !e.finished() {
        frames.extend(e.step().unwrap());
    }
    frames.extend(e.flush());
    let i32s = |b: &[u8]| -> Vec<i32> { b.as_chunks::<4>().0.iter().map(|c| i32::from_le_bytes(*c)).collect() };
    let (mut trades, mut sum, mut n) = (0usize, 0f64, 0usize);
    for f in frames.iter().filter(|f| f.feed == 0) {
        if let Some(t) = &f.tr {
            trades += t.ts_f64.0.len() / 8;
        }
        for (b, a) in i32s(&f.l1.bb_i32.0).into_iter().zip(i32s(&f.l1.ba_i32.0)) {
            if b != EMPTY_PRICE && a != EMPTY_PRICE {
                sum += f64::from(a - b);
                n += 1;
            }
        }
    }
    let econ = e.verify_fields().unwrap()["econ_hash"].as_str().unwrap().to_string();
    (trades, sum / n.max(1) as f64, e.world().log_hash(), econ)
}

#[test]
#[ignore = "heavy: about 70 runs of 120 s"]
fn every_parameter_moves_the_market() {
    let (preset, seconds) = setup();
    let p = presets().get(&preset).expect("the preset");
    assert!(p.missing.is_none(), "{preset}: {:?}", p.missing);
    let params = marketlab_dash::params::params_json(p.model, &presets().defaults(p));
    let only = std::env::var("MLF_PARAMS").unwrap_or_default();
    println!("preset {preset}, seed 1, {seconds} s");
    let (t0, s0, h0, e0) = run(Map::new());
    println!("| parameter | value | trades | Δ trades | mean spread (ticks) | Δ spread |");
    println!("|---|---|---:|---:|---:|---:|");
    println!("| (preset) | | {t0} | | {s0:.2} | |");
    let (mut inert, mut accounts_only) = (Vec::new(), Vec::new());
    for d in params.as_array().unwrap() {
        let id = d["id"].as_str().unwrap();
        // the seed is not a behaviour; the desk latency needs a seat; a fixed parameter cannot move
        if d["fixed"] == true || id == "seed" || id == "desk.latency" || !id.starts_with(&only) {
            continue;
        }
        for x in [d["ui"][0].clone(), d["ui"][1].clone()] {
            if x.as_f64() == d["default"].as_f64() {
                continue;
            }
            let mut ov = Map::new();
            ov.insert(id.into(), x.clone());
            let (t, s, h, econ) = run(ov);
            println!(
                "| {id} | {x} | {t} | {:+.1} % | {s:.2} | {:+.1} % |",
                (t as f64 / t0 as f64 - 1.0) * 100.0,
                (s / s0 - 1.0) * 100.0
            );
            if h == h0 && econ == e0 {
                inert.push(json!({"param": id, "value": x}));
            } else if h == h0 {
                accounts_only.push(json!({"param": id, "value": x}));
            }
        }
    }
    // a fee may change only the accounts: no agent of the model reads it within the run; any other
    // parameter must change the market
    println!("change only the accounts (same event log, other economic hash): {accounts_only:?}");
    assert!(inert.is_empty(), "parameters that change nothing: {inert:?}");
    let market: Vec<&Value> = accounts_only
        .iter()
        .filter(|a| !a["param"].as_str().is_some_and(|id| id.starts_with("fees.")))
        .collect();
    assert!(
        market.is_empty(),
        "parameters that change only the accounts: {market:?}"
    );
}
