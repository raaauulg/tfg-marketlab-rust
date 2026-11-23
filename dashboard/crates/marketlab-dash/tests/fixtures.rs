//! The sample messages of `protocol/fixtures/`, written from the synthetic 2 s session of seed 1 (the
//! reference run) and read by the tests of the front end.
//!
//! The test regenerates every file and compares it with the one on disk; with `MLF_UPDATE_FIXTURES=1`
//! (or when a file is missing) it writes it instead. The files are deterministic: the same build of the
//! simulator gives the same bytes.

mod common;

use bytes::Bytes;
use common::{synthetic, Framing};
use marketlab_dash::cli::record_engine;
use marketlab_dash::engine::{Engine, EngineConfig};
use marketlab_dash::hub::{Hub, HubOptions, Msg};
use marketlab_dash::refusal::Refused;
use marketlab_dash::server::{meta_json, ServeOptions};
use marketlab_dash::settings::Settings;
use marketlab_dash::wire::{self, Envelope, Frame};
use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use std::path::PathBuf;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

/// A decoded message as JSON, with every binary column turned into its values (little-endian, element
/// type from the suffix of the key), as the front end reads them.
fn readable(v: &Value) -> Value {
    match v {
        Value::Object(m) => {
            let mut out = Map::new();
            for (k, x) in m {
                let bytes: Option<Vec<u8>> = x.as_array().and_then(|a| {
                    a.iter()
                        .map(|b| b.as_u64().and_then(|b| u8::try_from(b).ok()))
                        .collect()
                });
                let typed = match (k.rsplit_once('_').map(|(_, s)| s), bytes) {
                    (Some(suffix), Some(b)) => decode_column(suffix, &b),
                    _ => None,
                };
                out.insert(k.clone(), typed.unwrap_or_else(|| readable(x)));
            }
            Value::Object(out)
        }
        Value::Array(a) => Value::Array(a.iter().map(readable).collect()),
        other => other.clone(),
    }
}

fn decode_column(suffix: &str, b: &[u8]) -> Option<Value> {
    let size = match suffix {
        "i8" | "u8" => 1,
        "u16" => 2,
        "i32" | "u32" | "f32" => 4,
        "f64" => 8,
        _ => return None,
    };
    if !b.len().is_multiple_of(size) {
        return None;
    }
    let vals = b
        .chunks(size)
        .map(|c| match suffix {
            "i8" => json!(c[0] as i8),
            "u8" => json!(c[0]),
            "u16" => json!(u16::from_le_bytes([c[0], c[1]])),
            "i32" => json!(i32::from_le_bytes(c.try_into().unwrap())),
            "u32" => json!(u32::from_le_bytes(c.try_into().unwrap())),
            "f32" => json!(f32::from_le_bytes(c.try_into().unwrap())),
            _ => json!(f64::from_le_bytes(c.try_into().unwrap())),
        })
        .collect();
    Some(Value::Array(vals))
}

fn frame_bytes(f: &Frame) -> Vec<u8> {
    wire::encode_frame(f).unwrap()
}

#[test]
fn the_fixtures_are_up_to_date() {
    let desc = synthetic(2.0, 1, 0);
    assert!(desc.reference.is_some(), "the fixtures come from the reference run");
    // one quantum per frame, as at 1x
    let (engine, frames) = common::run(&desc, EngineConfig::default(), Framing::EveryQuantum);
    let verify = engine.verify_fields().unwrap();
    assert_eq!(verify["match"], true);
    let hello = wire::encode_value(engine.hello()).unwrap();
    let key = &frames[0];
    assert!(key.is_key() && key.q0 == 0);
    // two consecutive ordinary frames, the first with trades
    let i = (1..frames.len() - 1)
        .find(|&i| frames[i].tr.is_some() && frames[i].slow.is_none() && frames[i + 1].slow.is_none())
        .expect("a frame with trades");
    let (f1, f2) = (&frames[i], &frames[i + 1]);
    assert!(!f1.is_key() && !f2.is_key() && f2.q0 == f1.q0 + 1);
    let slow = frames.iter().find(|f| f.slow.is_some()).unwrap();
    assert_eq!(slow.q0, 9);
    let ev = wire::encode_value(&wire::event(engine.now_ns(), "verify", verify)).unwrap();
    let ack = wire::encode_value(&wire::ack(&json!(7), false, Some("step needs a paused session"))).unwrap();
    let refused = Refused::out_of_range(
        "bp",
        json!(1),
        json!(200),
        "bp must be between 1 and 200 in absolute value",
    );
    let ack_refused = wire::encode_value(&wire::refusal_ack(&json!(8), &refused)).unwrap();
    // the same session with a twin from t = 1 s and half of the market makers withdrawn from A
    let mut twin = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    for _ in 0..10 {
        twin.step().unwrap();
    }
    twin.fork_twin().unwrap();
    twin.inject(&json!({"kind": "liquidity_withdrawal", "fraction": 0.5, "duration_ns": 1_000_000_000}))
        .unwrap();
    twin.refresh_hello();
    let hello_twin = wire::encode_value(&twin.hello_with_actions()).unwrap();
    let twin_frames: Vec<Frame> = twin.step().unwrap().into_iter().chain(twin.flush()).collect();
    let key_b = twin_frames
        .iter()
        .find(|f| f.feed == 1 && f.is_key())
        .expect("a key frame of B at the fork");

    // a recording of the same session (at full speed: one frame per simulated second)
    let tmp = common::tmp("fixtures");
    let rec_path = tmp.join("synthetic-2s-seed1.mlrec");
    record_engine(&desc, &mut VecDeque::new(), &rec_path, &common::deps()).unwrap();
    let rec = std::fs::read(&rec_path).unwrap();
    // and one with several chunks, one frame per quantum
    let long = synthetic(25.0, 1, 0);
    let (e25, f25) = common::run(&long, EngineConfig::default(), Framing::EveryQuantum);
    let h25 = e25.hello().clone();
    let hub = Hub::new(
        &tmp.join("hub"),
        h25.clone(),
        Bytes::from(wire::encode_value(&h25).unwrap()),
        HubOptions::default(),
    )
    .unwrap();
    for f in &f25 {
        hub.publish(Msg {
            bytes: Bytes::from(frame_bytes(f)),
            env: Envelope::Frame {
                feed: f.feed,
                q0: f.q0,
                n: f.n,
                key: f.is_key(),
            },
        });
    }
    hub.finish();
    let long_path = tmp.join("synthetic-25s-seed1-per-quantum.mlrec");
    hub.save(&long_path, &h25, Map::new()).unwrap();
    let long_rec = std::fs::read(&long_path).unwrap();
    let _ = std::fs::remove_dir_all(&tmp);

    let messages: Vec<(&str, Vec<u8>)> = vec![
        ("hello.msgpack", hello),
        ("frame-key.msgpack", frame_bytes(key)),
        ("frame-1.msgpack", frame_bytes(f1)),
        ("frame-2.msgpack", frame_bytes(f2)),
        ("frame-slow.msgpack", frame_bytes(slow)),
        ("ev-verify.msgpack", ev),
        ("ack.msgpack", ack),
        ("ack-refused.msgpack", ack_refused),
        ("hello-twin.msgpack", hello_twin),
        ("frame-key-b.msgpack", frame_bytes(key_b)),
    ];
    let mut expected = Map::new();
    expected.insert(
        "source".into(),
        json!({"preset": "sintetico", "seed": 1, "duration_s": 2, "framing": "one quantum per frame",
               "generated_by": "cargo test --release -p marketlab-dash --test fixtures"}),
    );
    for (name, bytes) in &messages {
        expected.insert((*name).into(), readable(&wire::decode_value(bytes).unwrap()));
    }
    let mut files: Vec<(String, Vec<u8>)> = messages.into_iter().map(|(n, b)| (n.to_string(), b)).collect();
    files.push(("synthetic-2s-seed1.mlrec".into(), rec));
    files.push(("synthetic-25s-seed1-per-quantum.mlrec".into(), long_rec));
    let mut text = serde_json::to_string_pretty(&Value::Object(expected)).unwrap();
    text.push('\n');
    files.push(("expected.json".into(), text.into_bytes()));
    // `GET /api/meta` of a server with the default settings, when every preset is available here (the
    // catalogue of each preset is read from its world)
    let presets = common::presets();
    if presets.list.iter().all(|p| p.missing.is_none()) {
        let opts = ServeOptions {
            addr: "127.0.0.1:8530".parse().unwrap(),
            web_dir: None,
            offline: false,
            max_live: 1,
            allow_remote: false,
            debug_api: false,
            allow_origins: Vec::new(),
        };
        let mut meta = serde_json::to_string_pretty(&meta_json(presets, &Settings::default(), &opts)).unwrap();
        meta.push('\n');
        files.push(("meta.json".into(), meta.into_bytes()));
    } else {
        eprintln!("meta.json not checked: a preset is not available on this machine");
    }

    let update = std::env::var("MLF_UPDATE_FIXTURES").is_ok_and(|v| v == "1");
    let d = dir();
    std::fs::create_dir_all(&d).unwrap();
    let mut stale = Vec::new();
    for (name, bytes) in &files {
        let path = d.join(name);
        match std::fs::read(&path) {
            Ok(old) if old == *bytes => {}
            Ok(_) if !update => stale.push(name.clone()),
            _ => std::fs::write(&path, bytes).unwrap(),
        }
    }
    assert!(
        stale.is_empty(),
        "fixtures out of date (rerun with MLF_UPDATE_FIXTURES=1): {stale:?}"
    );
}

#[test]
fn a_frame_decodes_to_what_was_encoded() {
    let desc = synthetic(2.0, 1, 0);
    let mut e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    let mut frames = Vec::new();
    while !e.finished() {
        frames.extend(e.step().unwrap());
    }
    for f in &frames {
        let b = frame_bytes(f);
        let back = wire::decode_frame(&b).unwrap();
        assert_eq!(frame_bytes(&back), b);
    }
}

/// A small real recording: three seconds of the window of 21 September 12Z (from 600 s), converted with the
/// default band. Regenerated and compared like the others; skipped where the tape is not available.
#[test]
fn the_real_fixture_is_up_to_date() {
    use marketlab_dash::realtape::{self, ConvertOptions, RealTapes};
    let s = Settings::default();
    let tapes = RealTapes::new(&s.real_tapes_dir, s.guard());
    let Ok(tape) = tapes.open("20260921T12Z") else {
        eprintln!("real fixture not checked: the tape is not available on this machine");
        return;
    };
    let tmp = common::tmp("fixtures-real");
    let out = tmp.join("real.mlrec");
    let opts = ConvertOptions::span(600.0, 603.0).unwrap();
    let (hello, stats, _) = realtape::convert_to_file(&tape, &opts, &out, &tmp.join("real.part")).unwrap();
    assert_eq!(stats.quanta, 30);
    assert_eq!(hello["session"]["feeds"][0]["source"], "real");
    let bytes = std::fs::read(&out).unwrap();
    let _ = std::fs::remove_dir_all(&tmp);
    // absolute dates only in `hello`: the header has no other mention of the window
    let head = marketlab_dash::recording::parse_header(&bytes).unwrap().0;
    let mut keys: Vec<&str> = head.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["end_q", "end_qs", "hello", "index", "proto", "stats", "track"]);
    assert_eq!(
        head["track"],
        json!({"kind": "real", "converter": realtape::CONVERTER_VERSION})
    );
    // in a directory of its own: the tests of the front end that read every recording of `fixtures/` expect
    // simulated sessions (accounts, groups), which a real feed does not have
    let path = dir().join("real/real-600s-3s.mlrec");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let update = std::env::var("MLF_UPDATE_FIXTURES").is_ok_and(|v| v == "1");
    match std::fs::read(&path) {
        Ok(old) if old == bytes => {}
        Ok(_) if !update => panic!("real/real-600s-3s.mlrec is out of date (rerun with MLF_UPDATE_FIXTURES=1)"),
        _ => std::fs::write(&path, &bytes).unwrap(),
    }
}
