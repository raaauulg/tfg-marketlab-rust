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
    let params = marketlab_dash::params::params_json(p.model, &presets().defaults(p));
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
    // the hashes of both feeds and the accepted action events of the stream against the log
    assert_eq!(report["rows"].as_array().unwrap().len(), 7);
    assert_eq!(report["rows"][0]["field"], "actions");
    assert_eq!(report["rows"][0]["recorded"], 3);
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

/// The records of the accepted `action` events of a saved recording, in order.
fn accepted_events(path: &Path) -> Vec<Value> {
    let r = marketlab_dash::recording::Reader::open(path).unwrap();
    let mut out = Vec::new();
    for m in r.messages_from(0).unwrap() {
        if wire::peek(&m).unwrap() == wire::Envelope::Event {
            let v = wire::decode_value(&m).unwrap();
            if v["kind"] == "action" && v["ok"] == true {
                out.push(v["action"].clone());
            }
        }
    }
    out
}

/// Runs a session to its horizon at full speed, saves it and replays the recording.
fn finish_save_and_verify(s: &Session, path: &Path) -> (Value, Value) {
    s.call(Op::Speed(0.0)).unwrap();
    s.call(Op::Play).unwrap();
    assert!(s.wait(Duration::from_secs(180)));
    assert_eq!(s.info().state, State::Finished);
    s.save_blocking(path).unwrap();
    let reader = marketlab_dash::recording::Reader::open(path).unwrap();
    let log = reader.hello()["session"]["spec"]["actions"].clone();
    let report = verify_recording(path, presets(), &deps()).unwrap();
    assert_eq!(report["ok"], true, "{report:#}");
    (log, report)
}

#[test]
fn a_held_action_due_during_a_respec_is_applied_by_the_world_that_stays() {
    let dir = tmp("lab-held-respec");
    let s = Session::start(synthetic(20.0, 1, 0), deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(100)).unwrap();
    let at = 10 * SECOND + 300_000_000;
    let held = s
        .call(Op::Inject(
            json!({"kind": "liquidity_withdrawal", "groups": ["mm"], "fraction": 1,
                                "duration_ns": 2 * SECOND, "at_ns": at}),
        ))
        .unwrap();
    assert_eq!(held["scheduled"], true);
    // a respec, and while it rebuilds the session is asked to go past the instant of the withdrawal
    let rebuilt = s.send(Op::Respec {
        overrides: Some(obj(json!({"population.zi": 200}))),
        seats: None,
        seed: None,
        twin: false,
    });
    let stepped = s.call(Op::Step(10)).unwrap();
    assert_eq!(
        stepped["now_ns"], at,
        "the session stops where the held action falls due"
    );
    let swapped = rebuilt.blocking_recv().unwrap().unwrap();
    assert_eq!(swapped["swapped"], true);
    let (log, report) = finish_save_and_verify(&s, &dir.join("held-respec.mlrec"));
    s.close();
    // the withdrawal is in the log, at its boundary, and in the world after the swap
    let log = log.as_array().unwrap().clone();
    assert_eq!(log.len(), 1, "{log:?}");
    assert_eq!(log[0]["boundary_ns"], at);
    assert_eq!(log[0]["held_ns"], 10 * SECOND);
    assert_eq!(log[0]["action"]["kind"], "liquidity_withdrawal");
    assert_eq!(accepted_events(&dir.join("held-respec.mlrec")), log);
    assert_eq!(report["rows"][0]["field"], "actions");
    assert_eq!(report["rows"][0]["ok"], true);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_held_action_due_before_a_pending_shock_is_kept_and_the_shock_accepted() {
    let dir = tmp("lab-held-shock");
    let s = Session::start(synthetic(20.0, 1, 0), deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(100)).unwrap();
    let at = 10 * SECOND + 300_000_000;
    s.call(Op::Inject(
        json!({"kind": "liquidity_withdrawal", "groups": ["mm"], "fraction": 1,
                             "duration_ns": 2 * SECOND, "at_ns": at}),
    ))
    .unwrap();
    let shocked = s.send(Op::Inject(
        json!({"kind": "perp_shock", "at_ns": 12 * SECOND, "bp": -20, "duration_ns": 5 * SECOND}),
    ));
    let stepped = s.call(Op::Step(10)).unwrap();
    assert_eq!(stepped["now_ns"], at);
    // the market up to the swap is the same: the shock is accepted, the withdrawal applied after it
    let shock = shocked.blocking_recv().unwrap().unwrap();
    assert_eq!(shock["at_ns"], 12 * SECOND, "{shock}");
    let (log, _) = finish_save_and_verify(&s, &dir.join("held-shock.mlrec"));
    s.close();
    let kinds: Vec<_> = log
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["action"]["kind"].clone())
        .collect();
    assert_eq!(kinds, [json!("perp_shock"), json!("liquidity_withdrawal")]);
    assert_eq!(log[1]["boundary_ns"], at);
    assert_eq!(&accepted_events(&dir.join("held-shock.mlrec")), log.as_array().unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_session_with_the_three_injections_a_twin_a_held_action_through_a_respec_and_one_withdrawn_replays() {
    let dir = tmp("lab-all");
    let s = Session::start(synthetic(40.0, 1, 0), deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(20)).unwrap();
    // a seat, the twin, a passive limit and a shock
    s.call(Op::Inject(
        json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 500000}),
    ))
    .unwrap();
    s.call(Op::Step(10)).unwrap();
    s.call(Op::Fork(true)).unwrap();
    let book = s.call(Op::Book).unwrap();
    let base = hello_of(&s)["session"]["feeds"][0]["price_base"].as_i64().unwrap();
    let bid = base + book["bids"][0][0].as_i64().unwrap();
    s.call(Op::Inject(
        json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100000,
                             "limit_price": bid - 5, "post_only": true}),
    ))
    .unwrap();
    s.call(Op::Inject(
        json!({"kind": "perp_shock", "bp": 30, "duration_ns": 5 * SECOND}),
    ))
    .unwrap();
    // one held action withdrawn, one that falls due while a respec rebuilds
    let now = s.info().now_ns;
    let gone = now + 5 * SECOND;
    s.call(Op::Inject(
        json!({"kind": "liquidity_withdrawal", "fraction": 0.5, "duration_ns": SECOND,
                             "at_ns": gone}),
    ))
    .unwrap();
    assert_eq!(
        s.call(Op::Unschedule {
            at_ns: gone,
            kind: "liquidity_withdrawal".into()
        })
        .unwrap()["withdrawn"],
        1
    );
    let at = now + 500_000_000;
    s.call(Op::Inject(
        json!({"kind": "liquidity_withdrawal", "groups": ["mm"], "fraction": 1,
                             "duration_ns": 2 * SECOND, "at_ns": at}),
    ))
    .unwrap();
    let rebuilt = s.send(Op::Respec {
        overrides: Some(obj(json!({"mm.d_ticks": 200}))),
        seats: None,
        seed: None,
        twin: false,
    });
    assert_eq!(s.call(Op::Step(20)).unwrap()["now_ns"], at);
    assert_eq!(rebuilt.blocking_recv().unwrap().unwrap()["swapped"], true);
    let path = dir.join("all.mlrec");
    let (log, report) = finish_save_and_verify(&s, &path);
    s.close();
    let kinds: Vec<_> = log
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["action"]["kind"].clone())
        .collect();
    assert_eq!(
        kinds,
        [
            json!("large_order"),
            json!("large_order"),
            json!("perp_shock"),
            json!("liquidity_withdrawal")
        ]
    );
    assert_eq!(log[3]["boundary_ns"], at);
    assert_eq!(report["feeds"], 2);
    assert_eq!(report["rows"][0]["recorded"], 4);
    assert_eq!(&accepted_events(&path), log.as_array().unwrap());
    // the command line says the same (when the binary is built next to the tests)
    if let Some(bin) = option_env!("CARGO_BIN_EXE_marketlab-dash") {
        let out = std::process::Command::new(bin)
            .args(["verify", "--recording"])
            .arg(&path)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{text}");
        assert!(text.contains("actions") && text.contains("=> OK"), "{text}");
        eprintln!("{text}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn withdrawals_of_a_group_must_not_overlap() {
    let desc = synthetic(30.0, 1, 0);
    let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    e.step().unwrap();
    let w = |at: i64, groups: Value| {
        json!({"kind": "liquidity_withdrawal", "groups": groups, "fraction": 1, "duration_ns": 3 * SECOND,
               "at_ns": at})
    };
    // applied now (0.1 s to 3.1 s) and held (10 s to 13 s)
    e.inject(&w(0, json!(["mm"]))).unwrap();
    e.inject(&w(10 * SECOND, json!(["mm", "mmq"]))).unwrap();
    for (at, groups) in [
        (2 * SECOND, json!(["mm"])),
        (3_100_000_000, json!(["mm"])),
        (8 * SECOND, json!(["mmq"])),
        (12 * SECOND, json!(["mm"])),
    ] {
        let why = e.inject(&w(at, groups.clone())).unwrap_err();
        let r = marketlab_dash::refusal::Refused::of(&why);
        assert_eq!(r.code, "overlap", "{at} {groups}: {}", r.reason);
        assert_eq!(r.data.as_ref().unwrap()["field"], "at_ns");
    }
    // another group, or after the end
    e.inject(&w(2 * SECOND, json!(["mmq"]))).unwrap();
    e.inject(&w(3_200_000_000, json!(["mm"]))).unwrap();
    assert!(e.unschedule(10 * SECOND, "liquidity_withdrawal").is_ok());
    e.inject(&w(12 * SECOND, json!(["mm"]))).unwrap();
}

#[test]
fn a_post_only_limit_does_not_take_liquidity() {
    let desc = synthetic(10.0, 1, 1);
    let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    for _ in 0..20 {
        e.step().unwrap();
    }
    let (bid, ask) = (
        e.world().book().best_bid().unwrap(),
        e.world().book().best_ask().unwrap(),
    );
    let order = |side: i64, price: Option<i64>, post_only: Value| {
        json!({"kind": "large_order", "seat": 0, "side": side, "qty": 100000, "limit_price": price,
               "post_only": post_only})
    };
    for (side, price, touch) in [(1, ask, ask), (1, ask + 3, ask), (-1, bid, bid), (-1, bid - 3, bid)] {
        let why = e.inject(&order(side, Some(price), json!(true))).unwrap_err();
        let r = marketlab_dash::refusal::Refused::of(&why);
        assert_eq!(r.code, "would_cross", "{}", r.reason);
        assert_eq!(r.data.unwrap(), json!({"field": "limit_price", "touch": touch}));
    }
    let why = e.inject(&order(1, None, json!(true))).unwrap_err();
    assert_eq!(
        marketlab_dash::refusal::Refused::of(&why).data.unwrap()["field"],
        "post_only"
    );
    assert!(e.inject(&order(1, Some(bid), json!("yes"))).is_err());
    assert!(e.actions().is_empty());
    // a passive buy at the bid rests in the book; without post_only, a buy at the ask takes
    let rec = e.inject(&order(1, Some(bid), json!(true))).unwrap();
    assert_eq!(rec["action"]["post_only"], true);
    e.inject(&order(1, Some(ask), Value::Null)).unwrap();
    let mut statuses = Vec::new();
    let mut frames = Vec::new();
    for _ in 0..10 {
        frames.extend(e.step().unwrap());
    }
    frames.extend(e.flush());
    for f in &frames {
        for seat in f.slow.as_ref().and_then(|s| s.seats.as_ref()).into_iter().flatten() {
            for r in &seat.reports {
                statuses.push((r.cid.clone(), r.status.clone()));
            }
        }
    }
    assert!(
        statuses.contains(&("desk-0-1".to_string(), "ACCEPTED".to_string())),
        "{statuses:?}"
    );
    assert!(
        !statuses.iter().any(|(c, s)| c == "desk-0-1" && s.contains("FILLED")),
        "the passive order took liquidity at once: {statuses:?}"
    );
    assert!(
        statuses.iter().any(|(c, s)| c == "desk-0-2" && s.contains("FILLED")),
        "{statuses:?}"
    );
}

#[test]
fn a_crossing_passive_limit_in_a_pure_session_is_refused_before_any_rebuild() {
    let dir = tmp("lab-cross-pure");
    let s = Session::start(synthetic(10.0, 1, 0), deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(20)).unwrap();
    let book = s.call(Op::Book).unwrap();
    let base = hello_of(&s)["session"]["feeds"][0]["price_base"].as_i64().unwrap();
    let ask = base + book["asks"][0][0].as_i64().unwrap();
    let why = s
        .call(Op::Inject(
            json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100000,
                                "limit_price": ask, "post_only": true}),
        ))
        .unwrap_err();
    assert_eq!(why.code, "would_cross", "{}", why.reason);
    assert!(s.info().last_rebuild.is_none(), "nothing was rebuilt");
    assert_eq!(hello_of(&s)["session"]["spec"]["seats"].as_array().unwrap().len(), 0);
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_held_first_order_of_a_pure_session_stops_the_session_at_its_instant_while_the_seat_is_built() {
    let dir = tmp("lab-held-seat");
    let s = Session::start(synthetic(20.0, 1, 0), deps(), options(&dir.join("s"), true)).unwrap();
    s.call(Op::Step(100)).unwrap();
    let at = 10 * SECOND + 300_000_000;
    let ordered = s.send(Op::Inject(
        json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100000, "at_ns": at}),
    ));
    // while the seat is built, the session is asked to go past the instant of the order
    let stepped = s.call(Op::Step(10)).unwrap();
    assert_eq!(stepped["now_ns"], at, "the session stops at the instant of the order");
    let rec = ordered.blocking_recv().unwrap().unwrap();
    assert_eq!(
        (rec["boundary_ns"].clone(), rec["held_ns"].clone()),
        (json!(at), json!(10 * SECOND)),
        "{rec}"
    );
    let path = dir.join("held-seat.mlrec");
    let (log, report) = finish_save_and_verify(&s, &path);
    s.close();
    assert_eq!(log.as_array().unwrap().len(), 1);
    assert_eq!(log[0], rec);
    assert_eq!(report["rows"][0]["ok"], true);
    assert_eq!(&accepted_events(&path), log.as_array().unwrap());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_held_action_due_during_a_rebuild_that_fails_is_applied_by_the_old_world_at_its_boundary() {
    let dir = tmp("lab-held-failed");
    let mut opts = options(&dir.join("s"), true);
    // a session started from a log at 1 s; a rebuild must replay quantum 5 and fails before the swap
    opts.fault_at_q = Some(5);
    let first = json!({"boundary_ns": SECOND, "at_ns": SECOND, "action": {"kind": "liquidity_withdrawal",
                       "groups": ["mmq"], "fraction": 1, "duration_ns": SECOND}});
    let s = Session::start_with(synthetic(10.0, 1, 0), vec![first.clone()], deps(), opts).unwrap();
    s.call(Op::Step(10)).unwrap();
    let at = 2 * SECOND + 300_000_000;
    s.call(Op::Inject(
        json!({"kind": "liquidity_withdrawal", "groups": ["mm"], "fraction": 1,
                             "duration_ns": SECOND, "at_ns": at}),
    ))
    .unwrap();
    let rebuilt = s.send(Op::Respec {
        overrides: Some(obj(json!({"population.zi": 200}))),
        seats: None,
        seed: None,
        twin: false,
    });
    assert_eq!(
        s.call(Op::Step(10)).unwrap()["now_ns"],
        at,
        "held while the rebuild runs"
    );
    let why = rebuilt.blocking_recv().unwrap().unwrap_err();
    assert!(why.contains("fault injected in the replay"), "{}", why.reason);
    assert!(s.info().rebuild.is_none());
    // the world the session had applies it at that boundary
    s.call(Op::Step(1)).unwrap();
    let path = dir.join("held-failed.mlrec");
    let (log, report) = finish_save_and_verify(&s, &path);
    s.close();
    let log = log.as_array().unwrap().clone();
    assert_eq!(log.len(), 2, "{log:?}");
    assert_eq!(log[0], first);
    assert_eq!(
        (log[1]["boundary_ns"].clone(), log[1]["held_ns"].clone()),
        (json!(at), json!(2 * SECOND))
    );
    assert_eq!(report["rows"][0]["ok"], true, "{report:#}");
    assert_eq!(accepted_events(&path), log[1..]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_action_held_before_a_fork_goes_to_a_only_and_its_record_says_when_it_was_held() {
    let desc = synthetic(6.0, 1, 0);
    let mut e = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    e.step().unwrap();
    e.inject(
        &json!({"kind": "liquidity_withdrawal", "groups": ["mm"], "fraction": 1, "duration_ns": SECOND,
                     "at_ns": 2 * SECOND}),
    )
    .unwrap();
    for _ in 0..5 {
        e.step().unwrap();
    }
    e.fork_twin().unwrap();
    run_to_end(&mut e);
    assert_eq!(e.twin().unwrap().prefix, 0, "B has none of what A got after the fork");
    assert_eq!(e.actions().len(), 1);
    assert_eq!(e.actions()[0]["held_ns"], 100_000_000);
    assert_eq!(e.actions()[0]["boundary_ns"], 2 * SECOND);
    // B is the world without it
    let mut pure = Engine::build(&desc, &deps(), EngineConfig::default()).unwrap();
    run_to_end(&mut pure);
    assert_eq!(e.twin_world().unwrap().log_hash(), pure.world().log_hash());
    assert_ne!(e.world().log_hash(), pure.world().log_hash());
}

#[test]
fn a_takeover_that_fails_ends_the_session_with_an_error() {
    let dir = tmp("lab-takeover");
    let mut opts = options(&dir.join("s"), true);
    // the engine panics at quantum 20, the one the rebuild swaps at
    opts.fault_at_q = Some(20);
    let s = Session::start(synthetic(10.0, 1, 0), deps(), opts).unwrap();
    s.call(Op::Step(20)).unwrap();
    let why = s
        .call(Op::Respec {
            overrides: Some(obj(json!({"population.zi": 200}))),
            seats: None,
            seed: None,
            twin: false,
        })
        .unwrap_err();
    assert!(why.contains("could not take over"), "{}", why.reason);
    let info = s.info();
    assert_eq!(info.state, State::Failed);
    assert!(info
        .error
        .as_deref()
        .unwrap_or("")
        .contains("fault injected at the swap"));
    assert!(info.rebuild.is_none());
    // the error is in the stream, stamped at the swap, and the session still answers
    let ev = wire::decode_value(&s.status_event().unwrap()).unwrap();
    assert_eq!(
        (ev["kind"].clone(), ev["ts"].clone()),
        (json!("error"), json!(2 * SECOND))
    );
    assert!(s.call(Op::Play).is_err());
    s.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn every_preset_validates_with_its_own_values() {
    let p = presets();
    for preset in p.list.iter().filter(|x| x.missing.is_none()) {
        let defaults = p.defaults(preset);
        let overrides: Map<String, Value> = defaults.iter().map(|(k, &v)| (k.clone(), json!(v))).collect();
        let req = ValidateRequest {
            preset: Some(preset.id.clone()),
            overrides,
        };
        let out = p.validate(&req, &marketlab_live::BuildDeps::default());
        assert_eq!(out["ok"], true, "{}: {out}", preset.id);
    }
}

/// A duration of the configuration (`2ms`, `2000us`, ...) in ns, or `None`.
fn duration_ns(text: &str) -> Option<f64> {
    let units = [("ns", 1.0), ("us", 1e3), ("ms", 1e6), ("s", 1e9)];
    units
        .iter()
        .find_map(|(u, k)| text.strip_suffix(u).and_then(|n| n.parse::<f64>().ok()).map(|n| n * k))
}

/// The paths where two documents differ, numbers compared as numbers and durations in ns.
fn differences(path: &str, a: &Value, b: &Value, out: &mut Vec<String>) {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for k in x.keys().chain(y.keys().filter(|k| !x.contains_key(*k))) {
                let (va, vb) = (x.get(k).unwrap_or(&Value::Null), y.get(k).unwrap_or(&Value::Null));
                differences(&format!("{path}.{k}"), va, vb, out);
            }
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            for (i, (va, vb)) in x.iter().zip(y).enumerate() {
                differences(&format!("{path}[{i}]"), va, vb, out);
            }
        }
        (Value::Number(x), Value::Number(y)) if x.as_f64() == y.as_f64() => {}
        (Value::String(x), Value::String(y)) if duration_ns(x).is_some() && duration_ns(x) == duration_ns(y) => {}
        _ if a == b => {}
        _ => out.push(format!("{path}: {a} against {b}")),
    }
}

#[test]
fn patching_every_parameter_with_its_preset_value_changes_nothing() {
    use marketlab_live::config::{effective_config_value, load_sidecar, resolve_path};
    use marketlab_live::params::{patch_sidecar, preset_values};
    use marketlab_live::{BuildDeps, Overrides, World};
    let p = presets();
    let wanted = ["sintetico", "referencia-26sep", "ventana-20260921T12Z"];
    let mut checked = 0;
    for preset in p
        .list
        .iter()
        .filter(|x| x.missing.is_none() && wanted.contains(&x.id.as_str()))
    {
        let req = SessionRequest {
            preset: Some(preset.id.clone()),
            duration_s: Some(10.0),
            warmup_s: Some(0.0),
            probes: Some(false),
            ..SessionRequest::default()
        };
        let base = p.resolve(&req, "s-neutral").unwrap().spec;
        // every editable parameter of the world (a fixed one has no patch: it is never applied)
        let mut values = preset_values(&base).unwrap();
        values.retain(|id, _| marketlab_live::params::def(id).is_some_and(|d| d.fixed.is_none()));
        assert!(!values.is_empty());
        let mut patched = base.clone();
        patched.overrides = Overrides { values: values.clone() };
        // the configuration and the sidecar, key by key (a duration may be written in another unit)
        let mut diffs = Vec::new();
        differences(
            "",
            &effective_config_value(&patched).unwrap(),
            &effective_config_value(&base).unwrap(),
            &mut diffs,
        );
        assert!(diffs.is_empty(), "{}: {diffs:?}", preset.id);
        if let Some(path) = &base.base_sidecar {
            let ext = load_sidecar(&resolve_path(&base, path).unwrap()).unwrap();
            let mut doc = ext.doc.clone();
            for (id, &v) in &values {
                patch_sidecar(id, v, &mut doc).unwrap();
            }
            let mut diffs = Vec::new();
            differences("", &doc, &ext.doc, &mut diffs);
            assert!(diffs.is_empty(), "{}: the sidecar: {diffs:?}", preset.id);
        }
        // and the world
        let run = |spec: &marketlab_live::WorldSpec| {
            let mut w = World::build(spec, &BuildDeps::default()).unwrap();
            w.step_until(w.horizon());
            (w.log_hash(), w.event_count())
        };
        assert_eq!(run(&patched), run(&base), "{}: {} parameters", preset.id, values.len());
        checked += 1;
    }
    assert!(checked >= 1);
}

/// Keeps the session type in use for the helper above.
#[allow(dead_code)]
fn _session(s: Arc<Session>) -> Arc<Session> {
    s
}
