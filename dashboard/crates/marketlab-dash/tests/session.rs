//! Live sessions: determinism under the controls, verification, injections, failures.

mod common;

use common::{synthetic, tmp};
use marketlab_dash::engine::{per_quantum, EngineConfig, SessionDesc};
use marketlab_dash::hub::HubOptions;
use marketlab_dash::recording::Reader;
use marketlab_dash::session::{Op, Options, Session, State};
use marketlab_dash::wire::{self, Envelope, Frame};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

fn options(dir: &Path, speed: f64, paused: bool) -> Options {
    Options {
        engine: EngineConfig::default(),
        hub: HubOptions::default(),
        speed,
        start_paused: paused,
        dir: dir.to_path_buf(),
        fault_at_q: None,
        keep_pace_stats: false,
    }
}

fn start(desc: &SessionDesc, opts: Options) -> Arc<Session> {
    Session::start(desc.clone(), common::deps(), opts).expect("session")
}

/// The frames and events of a finished session, read back from its saved recording.
fn content(s: &Session, out: &Path) -> (Vec<Frame>, Vec<Value>, Value) {
    assert!(s.wait(Duration::from_secs(120)), "the session finished");
    s.save_blocking(out).unwrap();
    let r = Reader::open(out).unwrap();
    let mut frames = Vec::new();
    let mut events = Vec::new();
    for m in r.messages_from(0).unwrap() {
        match wire::peek(&m).unwrap() {
            Envelope::Frame { .. } => frames.push(wire::decode_frame(&m).unwrap()),
            _ => events.push(wire::decode_value(&m).unwrap()),
        }
    }
    (frames, events, r.hello().clone())
}

fn verify_of(events: &[Value]) -> &Value {
    events.iter().find(|e| e["kind"] == "verify").expect("a verify event")
}

#[test]
fn the_synthetic_session_verifies_against_its_reference() {
    let dir = tmp("verify");
    let s = start(&synthetic(2.0, 1, 0), options(&dir.join("s"), 0.0, false));
    let (frames, events, _) = content(&s, &dir.join("out.mlrec"));
    let v = verify_of(&events);
    assert_eq!(
        v["log_hash"],
        "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7"
    );
    assert_eq!(
        v["econ_hash"],
        "31ca2f2a3b5e40b5536099fc8743a7987d4d106adad432a4847cdb7d1220a5ec"
    );
    assert_eq!(v["reference"], "c99h1-synthetic-2s-seed1");
    assert_eq!(v["match"], true);
    assert_eq!(s.info().state, State::Finished);
    assert_eq!(frames.iter().map(|f| u64::from(f.n)).sum::<u64>(), 20);
    s.close();
    assert!(!dir.join("s").exists(), "closing removes the unsaved recording");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pause_step_and_speed_do_not_change_the_content() {
    let dir = tmp("controls");
    let desc = synthetic(6.0, 4, 0);
    let fast = start(&desc, options(&dir.join("a"), 0.0, false));
    let (fa, ea, _) = content(&fast, &dir.join("a.mlrec"));
    fast.close();

    let slow = start(&desc, options(&dir.join("b"), 1.0, true));
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(slow.info().state, State::Paused);
    assert_eq!(slow.call(Op::Step(7)).unwrap()["now_ns"], 700_000_000);
    assert_eq!(slow.call(Op::Step(1)).unwrap()["now_ns"], 800_000_000);
    assert!(slow.call(Op::Step(0)).is_err());
    assert!(slow.call(Op::Speed(25.0)).is_err());
    slow.call(Op::Speed(20.0)).unwrap();
    slow.call(Op::Play).unwrap();
    std::thread::sleep(Duration::from_millis(60));
    slow.call(Op::Pause).unwrap();
    assert!(slow.call(Op::Step(3)).is_ok());
    slow.call(Op::Speed(0.0)).unwrap();
    slow.call(Op::Play).unwrap();
    let (fb, eb, _) = content(&slow, &dir.join("b.mlrec"));
    slow.close();

    let q = EngineConfig::default().quantum_ns;
    let (pa, pb) = (per_quantum(&fa, q).unwrap(), per_quantum(&fb, q).unwrap());
    assert_eq!(pa.len(), 60);
    assert_eq!(pa, pb, "the same quanta whatever the controls");
    assert_eq!(verify_of(&ea)["log_hash"], verify_of(&eb)["log_hash"]);
    // the steps closed their own frames (a step of 7 quanta from the start is one frame of 7)
    assert!(
        fb.iter().any(|f| f.q0 == 0 && f.n == 7),
        "the steps were framed as they ran"
    );
    let states: Vec<&str> = eb
        .iter()
        .filter(|e| e["kind"] == "status")
        .filter_map(|e| e["state"].as_str())
        .collect();
    assert!(
        states.contains(&"paused") && states.contains(&"running") && states.last() == Some(&"finished"),
        "{states:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_pacing_follows_the_wall_clock() {
    let dir = tmp("pacing");
    let s = start(&synthetic(60.0, 1, 0), options(&dir.join("s"), 5.0, false));
    std::thread::sleep(Duration::from_millis(1000));
    let now = s.info().now_ns;
    s.close();
    // 1 s of wall time at 5x: about 5 s of simulated time
    assert!((4_000_000_000..=5_600_000_000).contains(&now), "now = {now}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn desk_orders_are_applied_logged_and_cancelled() {
    let dir = tmp("desk");
    let desc = synthetic(8.0, 1, 1);
    let s = start(&desc, options(&dir.join("s"), 1.0, true));
    s.call(Op::Step(10)).unwrap();
    let why = s
        .call(Op::Inject(
            json!({"kind": "large_order", "seat": 0, "side": "buy", "qty": 3000, "limit_price": 0}),
        ))
        .expect_err("a limit price of 0 ticks is refused");
    assert!(why.contains("limit_price"), "{why}");
    assert!(s
        .call(Op::Inject(
            json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 0})
        ))
        .is_err());
    let mid_bid = {
        // a passive bid well below the touch, so that it rests
        let hello = wire::decode_value(&s.hub().hello()).unwrap();
        let base = hello["session"]["feeds"][0]["price_base"].as_i64().unwrap();
        base - 20_000
    };
    let rec = s
        .call(Op::Inject(
            json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 20000, "limit_price": mid_bid}),
        ))
        .unwrap();
    assert_eq!(rec["action"]["kind"], "large_order");
    assert_eq!(rec["boundary_ns"], 1_000_000_000);
    s.call(Op::Step(10)).unwrap();
    assert!(s
        .call(Op::Inject(
            json!({"kind": "large_order", "seat": 3, "side": 1, "qty": 1000})
        ))
        .is_err());
    let why = s
        .call(Op::Inject(
            json!({"kind": "perp_shock", "at_ns": 3_000_000_000i64, "bp": 500}),
        ))
        .unwrap_err();
    assert!(why.contains("bp"), "{why}");
    assert_eq!(why.code, "out_of_range");
    assert_eq!(why.data.as_ref().unwrap()["field"], "bp");
    let why = s
        .call(Op::Unschedule {
            at_ns: 3_000_000_000,
            kind: "large_order".into(),
        })
        .unwrap_err();
    assert_eq!(why.code, "not_scheduled");
    s.call(Op::Inject(json!({"kind": "cancel_all", "seat": 0}))).unwrap();
    s.call(Op::Speed(0.0)).unwrap();
    s.call(Op::Play).unwrap();
    let (frames, events, hello) = content(&s, &dir.join("out.mlrec"));
    s.close();
    let actions = hello["session"]["spec"]["actions"].as_array().unwrap();
    assert_eq!(actions.len(), 2, "the accepted actions are in the log: {actions:?}");
    let actions: Vec<&Value> = events.iter().filter(|e| e["kind"] == "action").collect();
    assert_eq!(actions.iter().filter(|e| e["ok"] == true).count(), 2);
    // the refused ones are reported too, with their reason
    let refused: Vec<&&Value> = actions.iter().filter(|e| e["ok"] == false).collect();
    assert_eq!(refused.len(), 4, "{refused:?}");
    assert!(refused.iter().all(|e| e["reason"].is_string() && e["q"].is_u64()));
    assert_eq!(actions.iter().find(|e| e["ok"] == true).unwrap()["q"], 10);
    // the order rested for a while and showed in the seat block, then went away
    let open: Vec<usize> = frames
        .iter()
        .filter_map(|f| f.slow.as_ref()?.seats.as_ref())
        .map(|seats| seats[0].open.len())
        .collect();
    assert!(open.contains(&1), "{open:?}");
    assert_eq!(open.last(), Some(&0));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_cancel_by_order_id_reaches_the_order() {
    let dir = tmp("cancel");
    let s = start(&synthetic(6.0, 2, 1), options(&dir.join("s"), 1.0, true));
    s.call(Op::Step(5)).unwrap();
    let hello = wire::decode_value(&s.hub().hello()).unwrap();
    let base = hello["session"]["feeds"][0]["price_base"].as_i64().unwrap();
    s.call(Op::Inject(
        json!({"kind": "large_order", "seat": 0, "side": -1, "qty": 10000, "limit_price": base + 50_000}),
    ))
    .unwrap();
    s.call(Op::Step(10)).unwrap();
    s.save_blocking(&dir.join("mid.mlrec")).unwrap();
    let r = Reader::open(&dir.join("mid.mlrec")).unwrap();
    let mut order_id = None;
    for m in r.messages_from(0).unwrap() {
        if let Ok(f) = wire::decode_frame(&m) {
            if let Some(seats) = f.slow.as_ref().and_then(|s| s.seats.as_ref()) {
                if let Some(o) = seats[0].open.first() {
                    order_id = Some(o.order_id);
                }
            }
        }
    }
    let order_id = order_id.unwrap_or_else(|| {
        let seats: Vec<_> = r
            .messages_from(0)
            .unwrap()
            .iter()
            .filter_map(|m| wire::decode_frame(m).ok()?.slow?.seats)
            .collect();
        panic!("the order is reported open: {seats:?}")
    });
    let rec = s
        .call(Op::Inject(json!({"kind": "cancel", "seat": 0, "order_id": order_id})))
        .unwrap();
    assert_eq!(rec["order_ids"], json!([order_id]));
    s.call(Op::Step(10)).unwrap();
    s.call(Op::Speed(0.0)).unwrap();
    s.call(Op::Play).unwrap();
    let (frames, _, _) = content(&s, &dir.join("out.mlrec"));
    s.close();
    let last = frames
        .iter()
        .rev()
        .find_map(|f| f.slow.as_ref()?.seats.clone())
        .unwrap();
    assert!(last[0].open.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_panic_becomes_an_error_event_and_the_process_lives() {
    let dir = tmp("panic");
    let mut opts = options(&dir.join("s"), 0.0, false);
    opts.fault_at_q = Some(7);
    let s = start(&synthetic(4.0, 1, 0), opts);
    assert!(s.wait(Duration::from_secs(60)));
    let info = s.info();
    assert_eq!(info.state, State::Failed);
    assert!(info.error.as_deref().unwrap_or("").contains("panicked"), "{info:?}");
    assert!(s.call(Op::Play).is_err());
    let (_, events, _) = content(&s, &dir.join("out.mlrec"));
    assert!(events.iter().any(|e| e["kind"] == "error"));
    s.close();
    // another session runs fine in the same process
    let again = start(&synthetic(1.0, 1, 0), options(&dir.join("t"), 0.0, false));
    assert!(again.wait(Duration::from_secs(60)));
    assert_eq!(again.info().state, State::Finished);
    again.close();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_warm_up_runs_fast_and_reports_progress() {
    let dir = tmp("warmup");
    let mut desc = synthetic(20.0, 1, 0);
    desc.warmup_ns = 10_000_000_000;
    let s = start(&desc, options(&dir.join("s"), 1.0, false));
    // 10 s of warm-up take far less than 10 s of wall time
    let began = std::time::Instant::now();
    while s.info().state != State::Running && began.elapsed() < Duration::from_secs(30) {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(s.info().state, State::Running);
    assert!(began.elapsed() < Duration::from_secs(8), "{:?}", began.elapsed());
    assert!(s.info().now_ns >= 10_000_000_000);
    s.call(Op::Speed(0.0)).unwrap();
    let (frames, events, _) = content(&s, &dir.join("out.mlrec"));
    s.close();
    assert!(frames[0].is_key() && frames[0].q0 == 0, "the warm-up is framed too");
    let progress: Vec<f64> = events.iter().filter_map(|e| e["progress"].as_f64()).collect();
    assert_eq!(progress.first(), Some(&0.0));
    assert!(progress.contains(&1.0));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn paced_frames_say_when_they_were_due() {
    let dir = tmp("due");
    let mut desc = synthetic(30.0, 1, 0);
    desc.warmup_ns = 2_000_000_000;
    let s = start(&desc, options(&dir.join("s"), 1.0, false));
    let mut rx = s.hub().receiver();
    let unix_ms = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs_f64()
            * 1e3
    };
    let began = std::time::Instant::now();
    let (mut warm, mut paced) = (0, Vec::new());
    while began.elapsed() < Duration::from_millis(2500) {
        let Ok(m) = rx.try_recv() else {
            std::thread::sleep(Duration::from_millis(2));
            continue;
        };
        if !matches!(m.env, Envelope::Frame { .. }) {
            continue;
        }
        let f = wire::decode_frame(&m.bytes).unwrap();
        match f.due_ms {
            None => {
                assert!(f.q0 + u64::from(f.n) <= 20, "only the warm-up is not paced: {}", f.q0);
                warm += 1;
            }
            Some(due) => paced.push(unix_ms() - due),
        }
    }
    s.close();
    assert!(warm > 0, "the warm-up was received");
    assert!(paced.len() > 3, "paced frames: {}", paced.len());
    // received after it was due, and not long after (a loaded machine may add some)
    assert!(paced.iter().all(|&late| (-5.0..1500.0).contains(&late)), "{paced:?}");
    let _ = std::fs::remove_dir_all(&dir);
}
