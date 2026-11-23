//! «Tocar el modelo»: parameters, the counterfactual twin, the three injections, the rebuilds of a live
//! session and the replay of its recording.

mod common;

use common::{deps, presets, synthetic, tmp};
use marketlab_dash::engine::{Engine, EngineConfig, SessionDesc};
use marketlab_dash::hub::HubOptions;
use marketlab_dash::rerun::verify_recording;
use marketlab_dash::session::{Op, Options, Session, State};
use marketlab_dash::settings::{SessionRequest, ValidateRequest};
use marketlab_dash::wire;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

const SECOND: i64 = 1_000_000_000;

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap()
}

fn with_overrides(seconds: f64, seats: usize, overrides: Value) -> anyhow::Result<SessionDesc> {
    let req = SessionRequest {
        preset: Some("sintetico".into()),
        seed: Some(1),
        duration_s: Some(seconds),
        warmup_s: Some(0.0),
        seats: Some(seats),
        overrides: Some(obj(overrides)),
        ..SessionRequest::default()
    };
    presets().resolve(&req, "s-lab")
}

fn options(dir: &Path, paused: bool) -> Options {
    Options {
        engine: EngineConfig::default(),
        hub: HubOptions::default(),
        speed: 1.0,
        start_paused: paused,
        dir: dir.to_path_buf(),
        fault_at_q: None,
        keep_pace_stats: false,
    }
}

fn run_to_end(e: &mut Engine) -> Vec<wire::Frame> {
    let mut frames = Vec::new();
    while !e.finished() {
        for r in e.apply_scheduled() {
            r.map_err(|(_, e)| e).unwrap();
        }
        frames.extend(e.step().unwrap());
    }
    frames.extend(e.flush());
    frames
}

fn hello_of(s: &Session) -> Value {
    wire::decode_value(&s.hub().hello()).unwrap()
}

#[test]
fn empty_overrides_are_the_identity() {
    // nothing, and the values of the preset, are both the preset: the reference run, bit for bit
    for ov in [
        json!({}),
        json!({"population.zi": 150, "mm.gain_fast": 0.77, "latency.default": 2.0}),
    ] {
        let desc = with_overrides(2.0, 0, ov.clone()).unwrap();
        assert!(desc.overrides.is_empty(), "{ov}: {:?}", desc.overrides);
        assert!(desc.spec.overrides.is_identity());
        assert!(desc.reference.is_some(), "{ov}: still the reference run");
        let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
        run_to_end(&mut e);
        let v = e.verify_fields().unwrap();
        assert_eq!(v["match"], true, "{ov}: {v:?}");
        assert_eq!(
            v["log_hash"],
            "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7"
        );
    }
    // a changed parameter is no reference run any more, and the hello says what changed
    let desc = with_overrides(2.0, 0, json!({"mm.gain_fast": 0.8})).unwrap();
    assert!(desc.reference.is_none());
    let e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    assert_eq!(e.hello()["session"]["spec"]["overrides"], json!({"mm.gain_fast": 0.8}));
    assert_eq!(e.hello()["session"]["caveats"], json!(["stress"]));
    // the population of a preset is the calibrated one: any other count is outside the domain
    let desc = with_overrides(2.0, 0, json!({"population.zi": 151})).unwrap();
    let e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    assert_eq!(e.hello()["session"]["caveats"], json!(["outside_domain", "stress"]));
}

#[test]
fn every_parameter_builds_or_is_refused_at_both_ends_of_its_range() {
    let p = presets().get("sintetico").unwrap();
    let params = marketlab_dash::params::params_json(&presets().defaults(p));
    let mut built = 0;
    for d in params.as_array().unwrap() {
        let id = d["id"].as_str().unwrap();
        let ends: Vec<Value> = if d["fixed"] == true {
            vec![json!(d["default"].as_f64().unwrap() + 1.0)]
        } else {
            vec![d["ui"][0].clone(), d["ui"][1].clone()]
        };
        for x in ends {
            let req = ValidateRequest {
                preset: Some("sintetico".into()),
                overrides: obj(json!({ id: x })),
            };
            let v = presets().validate(&req, &deps());
            if d["fixed"] == true {
                assert_eq!(v["ok"], false, "{id} is fixed");
                assert!(v["errors"][0]["message"]
                    .as_str()
                    .unwrap()
                    .contains("cannot be changed"));
                continue;
            }
            assert_eq!(v["ok"], true, "{id} = {x}: {v}");
            built += 1;
        }
        // one step outside the range of the controls: refused, naming the parameter
        if d["fixed"] != true && id != "seed" {
            let below = d["ui"][0].as_f64().unwrap() - d["step"].as_f64().unwrap();
            let req = ValidateRequest {
                preset: Some("sintetico".into()),
                overrides: obj(json!({ id: below })),
            };
            let v = presets().validate(&req, &deps());
            assert_eq!(v["ok"], false, "{id} = {below}");
            assert_eq!(v["errors"][0]["param"], id);
        }
    }
    assert!(built >= 50, "{built} dry builds");
    // what the reader of the simulator refuses comes back as an error without a parameter
    let req = ValidateRequest {
        preset: Some("sintetico".into()),
        overrides: obj(json!({"nope": 1})),
    };
    let v = presets().validate(&req, &deps());
    assert_eq!(v["ok"], false);
    assert!(v["errors"][0]["message"]
        .as_str()
        .unwrap()
        .contains("unknown parameter"));
}

#[test]
fn the_twin_runs_in_step_and_its_hashes_are_those_of_the_untouched_world() {
    let desc = synthetic(6.0, 1, 1);
    let mut pure = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    run_to_end(&mut pure);
    let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    for _ in 0..12 {
        e.step().unwrap();
    }
    e.fork_twin().unwrap();
    let feeds = &e.hello()["session"]["feeds"];
    assert_eq!(feeds.as_array().unwrap().len(), 2);
    assert_eq!(feeds[1]["label"], "B");
    assert_eq!(feeds[1]["spec"]["actions_prefix"], 0);
    // half of the market makers leave A for two seconds
    let rec = e
        .inject(&json!({"kind": "liquidity_withdrawal", "fraction": 0.5, "duration_ns": 2 * SECOND}))
        .unwrap();
    assert_eq!(rec["at_ns"], 1_200_000_000);
    let frames = run_to_end(&mut e);
    let b: Vec<&wire::Frame> = frames.iter().filter(|f| f.feed == 1).collect();
    assert!(b[0].is_key() && b[0].q0 == 12, "B starts with a key frame at the fork");
    assert_eq!(
        b.iter().map(|f| u64::from(f.n)).sum::<u64>(),
        48,
        "B is framed in step with A"
    );
    assert!(b.iter().any(|f| f.slow.is_some()));
    let v = e.verify_fields().unwrap();
    let p = pure.verify_fields().unwrap();
    assert_eq!(
        v["twin"]["log_hash"], p["log_hash"],
        "B is the world without the withdrawal"
    );
    assert_eq!(v["twin"]["econ_hash"], p["econ_hash"]);
    assert_ne!(v["log_hash"], p["log_hash"], "the withdrawal changed A");
    assert_eq!(e.caveats(), ["stress"]);
    // the log of A rebuilds A and B
    let again = Engine::replay(
        &desc,
        e.actions().to_vec(),
        e.twin().cloned(),
        desc.spec.duration_ns,
        &deps(),
        EngineConfig::default(),
    )
    .unwrap();
    let w = again.verify_fields().unwrap();
    assert_eq!(w["log_hash"], v["log_hash"]);
    assert_eq!(w["twin"], v["twin"]);
}

#[test]
fn held_actions_wait_for_their_boundary_and_can_be_withdrawn() {
    let desc = synthetic(4.0, 1, 1);
    let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    e.step().unwrap();
    let held = e
        .inject(&json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100000, "at_ns": 1_050_000_000}))
        .unwrap();
    assert_eq!(held["scheduled"], true);
    e.inject(&json!({"kind": "liquidity_withdrawal", "fraction": 1, "duration_ns": SECOND, "at_ns": 2 * SECOND}))
        .unwrap();
    // refused at once, field by field
    let why = e
        .inject(&json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 10, "at_ns": 3 * SECOND}))
        .unwrap_err();
    let r = marketlab_dash::refusal::Refused::of(&why);
    assert_eq!(
        (r.code, r.data.unwrap()["field"].clone()),
        ("out_of_range", json!("qty"))
    );
    assert_eq!(e.unschedule(2 * SECOND, "liquidity_withdrawal").unwrap(), 1);
    assert!(e.unschedule(2 * SECOND, "liquidity_withdrawal").is_err());
    assert!(e.unschedule(SECOND, "perp_shock").is_err());
    run_to_end(&mut e);
    assert_eq!(e.actions().len(), 1);
    assert_eq!(
        e.actions()[0]["boundary_ns"],
        1_100_000_000,
        "the first boundary at or after at_ns"
    );
}

#[test]
fn a_session_with_desk_twin_and_the_three_injections_replays_from_its_recording() {
    let dir = tmp("lab-e2e");
    let desc = synthetic(30.0, 1, 0);
    let s = Session::start(desc, deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(20)).unwrap();
    // the first order of a pure session: rebuilt with a seat, checked, swapped, then applied
    let rec = s
        .call(Op::Inject(
            json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 500000}),
        ))
        .unwrap();
    assert_eq!(rec["cid"], "desk-0-1");
    assert_eq!(rec["boundary_ns"], 2 * SECOND);
    assert_eq!(hello_of(&s)["session"]["spec"]["seats"].as_array().unwrap().len(), 1);
    let last = s.info().last_rebuild.unwrap();
    assert_eq!(last["kind"], "seat");
    // the twin
    s.call(Op::Step(10)).unwrap();
    s.call(Op::Fork(true)).unwrap();
    assert_eq!(s.info().feeds, 2);
    // a shock as soon as possible (paused: now), then a withdrawal; a paused session shows a new world at
    // once, with one quantum, so every swap moves it by 100 ms
    assert_eq!(s.info().now_ns, 31 * SECOND / 10);
    s.call(Op::Step(10)).unwrap();
    let shock = s
        .call(Op::Inject(
            json!({"kind": "perp_shock", "bp": -20, "duration_ns": 5 * SECOND, "ramp_ns": SECOND}),
        ))
        .unwrap();
    assert_eq!(shock["at_ns"], 41 * SECOND / 10, "{shock}");
    let h = hello_of(&s);
    assert_eq!(h["session"]["caveats"], json!(["intensity_fixed", "stress"]));
    assert_eq!(h["session"]["feeds"][1]["spec"]["actions_prefix"], 1);
    s.call(Op::Step(10)).unwrap();
    s.call(Op::Inject(
        json!({"kind": "liquidity_withdrawal", "groups": ["mm"], "fraction": 1, "duration_ns": 3 * SECOND}),
    ))
    .unwrap();
    // busy refusals do not happen outside a rebuild; an invalid respec is refused field by field
    let why = s
        .call(Op::Respec {
            overrides: Some(obj(json!({"mm.gain_fast": 0.99, "population.zi": 10}))),
            seats: None,
            seed: None,
            twin: false,
        })
        .unwrap_err();
    assert_eq!(why.code, "invalid_overrides");
    assert_eq!(why.data.as_ref().unwrap()["errors"].as_array().unwrap().len(), 2);
    // a respec keeps the log and the twin
    s.call(Op::Step(10)).unwrap();
    let r = s
        .call(Op::Respec {
            overrides: Some(obj(json!({"population.zi": 200}))),
            seats: None,
            seed: None,
            twin: false,
        })
        .unwrap();
    assert_eq!(r["swapped"], true);
    let h = hello_of(&s);
    assert_eq!(h["session"]["spec"]["overrides"], json!({"population.zi": 200}));
    assert_eq!(h["session"]["feeds"].as_array().unwrap().len(), 2);
    assert_eq!(
        s.info().now_ns,
        63 * SECOND / 10,
        "a paused session shows the new world at once"
    );
    let feeds = &hello_of(&s)["session"]["feeds"];
    assert_eq!(
        (feeds[0]["since_q"].clone(), feeds[1]["since_q"].clone()),
        (json!(62), json!(31))
    );
    s.call(Op::Speed(0.0)).unwrap();
    s.call(Op::Play).unwrap();
    assert!(s.wait(Duration::from_secs(120)));
    assert_eq!(s.info().state, State::Finished);
    let out = dir.join("lab.mlrec");
    s.save_blocking(&out).unwrap();
    let v = s.info().verify.unwrap();
    assert!(v["twin"]["log_hash"].is_string());
    s.close();
    // the recording carries what reproduces it: A and B give the same hashes again
    let report = verify_recording(&out, presets(), &deps()).unwrap();
    assert_eq!(report["ok"], true, "{report:#}");
    assert_eq!(report["feeds"], 2);
    assert_eq!(report["actions"], 3);
    assert_eq!(report["rows"].as_array().unwrap().len(), 6);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_respec_with_twin_keeps_the_replaced_world_as_b_and_a_log_starts_a_session() {
    let dir = tmp("lab-respec");
    let desc = synthetic(12.0, 1, 1);
    let s = Session::start(desc.clone(), deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(15)).unwrap();
    s.call(Op::Inject(
        json!({"kind": "large_order", "seat": 0, "side": -1, "qty": 200000}),
    ))
    .unwrap();
    s.call(Op::Step(15)).unwrap();
    s.call(Op::Respec {
        overrides: Some(obj(json!({"mm.d_ticks": 200}))),
        seats: None,
        seed: Some(9),
        twin: true,
    })
    .unwrap();
    let h = hello_of(&s);
    assert_eq!(h["session"]["spec"]["seed"], 9);
    assert_eq!(h["session"]["feeds"][1]["spec"]["seed"], 1);
    assert_eq!(h["session"]["feeds"][1]["spec"]["actions_prefix"], 1);
    s.call(Op::Speed(0.0)).unwrap();
    s.call(Op::Play).unwrap();
    assert!(s.wait(Duration::from_secs(120)));
    let out = dir.join("respec.mlrec");
    s.save_blocking(&out).unwrap();
    let v = s.info().verify.unwrap();
    s.close();
    let report = verify_recording(&out, presets(), &deps()).unwrap();
    assert_eq!(report["ok"], true, "{report:#}");
    // B is the session as it was, without the respec
    let mut pure = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    while !pure.finished() {
        if pure.now_ns() == 1_500_000_000 {
            pure.inject(&json!({"kind": "large_order", "seat": 0, "side": -1, "qty": 200000}))
                .unwrap();
        }
        pure.step().unwrap();
    }
    assert_eq!(v["twin"]["log_hash"], Value::from(pure.world().log_hash()));
    // a session created with the log of A starts at its last action and ends as A did
    let reader = marketlab_dash::recording::Reader::open(&out).unwrap();
    let spec = reader.hello()["session"]["spec"].clone();
    let a = marketlab_dash::rerun::desc_of(presets(), &spec, 12 * SECOND, "s-again").unwrap();
    let actions = spec["actions"].as_array().unwrap().clone();
    let again = Session::start_with(a, actions, deps(), options(&dir.join("t"), false)).unwrap();
    assert!(again.info().now_ns >= 1_500_000_000);
    again.call(Op::Speed(0.0)).unwrap();
    assert!(again.wait(Duration::from_secs(120)));
    assert_eq!(again.info().verify.unwrap()["log_hash"], v["log_hash"]);
    again.close();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Keeps the session type in use for the helper above.
#[allow(dead_code)]
fn _session(s: Arc<Session>) -> Arc<Session> {
    s
}
