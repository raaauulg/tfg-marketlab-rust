//! Recordings: what the hub writes, read back, from any chunk, and after a crash.

mod common;

use bytes::Bytes;
use common::{run, synthetic, tmp, Framing};
use marketlab_dash::cli::record_engine;
use marketlab_dash::engine::{per_quantum, Engine, EngineConfig};
use marketlab_dash::hub::{Hub, HubOptions, Msg, RecState};
use marketlab_dash::recording::{self, Reader};
use marketlab_dash::wire::{self, Envelope, Frame};
use std::collections::VecDeque;

fn frames_of(msgs: &[Bytes]) -> Vec<Frame> {
    msgs.iter()
        .filter(|m| matches!(wire::peek(m), Ok(Envelope::Frame { .. })))
        .map(|m| wire::decode_frame(m).unwrap())
        .collect()
}

fn msg(f: &Frame) -> Msg {
    Msg {
        bytes: Bytes::from(wire::encode_frame(f).unwrap()),
        env: Envelope::Frame {
            feed: f.feed,
            q0: f.q0,
            n: f.n,
            key: f.is_key(),
        },
    }
}

#[test]
fn a_recording_reads_back_from_every_chunk() {
    let dir = tmp("rec-roundtrip");
    let desc = synthetic(25.0, 3, 0);
    let out = dir.join("a.mlrec");
    let summary = record_engine(&desc, &mut VecDeque::new(), &out, &common::deps()).unwrap();
    assert_eq!(summary["quanta"], 250);
    let r = Reader::open(&out).unwrap();
    assert!(!r.truncated);
    assert_eq!(r.hello()["t"], "hello");
    assert_eq!(r.header["proto"], 1);
    assert_eq!(r.header["end_q"], 250);
    // a chunk is about 10 s: it is cut at the first key frame 100 quanta or more after its start
    let starts: Vec<u64> = r.chunks.iter().map(|c| c.q0).collect();
    assert_eq!(starts, vec![0, 100, 200]);
    for i in 0..r.chunks.len() {
        let frames = frames_of(&r.chunk(i).unwrap());
        assert!(frames[0].is_key(), "chunk {i} starts with a key frame");
        assert_eq!(frames[0].q0, r.chunks[i].q0);
        for w in frames.windows(2) {
            assert_eq!(w[1].q0, w[0].q0 + u64::from(w[0].n), "frames are contiguous");
        }
        // playback from this chunk on covers everything after it
        let rest = frames_of(&r.messages_from(i).unwrap());
        assert_eq!(rest.iter().map(|f| u64::from(f.n)).sum::<u64>(), 250 - r.chunks[i].q0);
        assert_eq!(r.chunk_of(r.chunks[i].q0 + 5), i);
    }
    // the content is the engine's
    let (_, direct) = run(&desc, EngineConfig::default(), Framing::Engine);
    let q = EngineConfig::default().quantum_ns;
    let all = frames_of(&r.messages_from(0).unwrap());
    assert_eq!(per_quantum(&all, q).unwrap(), per_quantum(&direct, q).unwrap());
    // and the verify event closes it
    let last = r.messages_from(0).unwrap().last().cloned().unwrap();
    let ev = wire::decode_value(&last).unwrap();
    assert_eq!(ev["kind"], "verify");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn recording_twice_gives_the_same_file() {
    let dir = tmp("rec-twice");
    let desc = synthetic(4.0, 9, 0);
    record_engine(&desc, &mut VecDeque::new(), &dir.join("a.mlrec"), &common::deps()).unwrap();
    record_engine(&desc, &mut VecDeque::new(), &dir.join("b.mlrec"), &common::deps()).unwrap();
    let (a, b) = (
        std::fs::read(dir.join("a.mlrec")).unwrap(),
        std::fs::read(dir.join("b.mlrec")).unwrap(),
    );
    assert_eq!(a, b);
    assert!(
        !dir.join(".a.mlrec.parts").exists(),
        "the temporary directory is removed"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_action_log_replays_into_the_same_session() {
    let dir = tmp("rec-actions");
    let desc = synthetic(4.0, 1, 1);
    let mut e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    for _ in 0..12 {
        e.step().unwrap();
    }
    let base = e.hello()["session"]["feeds"][0]["price_base"].as_i64().unwrap();
    e.inject(
        &serde_json::json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 30000, "limit_price": base - 3000}),
    )
    .unwrap();
    while !e.finished() {
        e.step().unwrap();
    }
    let log: VecDeque<_> = e.actions().iter().cloned().collect();
    let hash = e.world().log_hash();
    let out = dir.join("replay.mlrec");
    let summary = record_engine(&desc, &mut log.clone(), &out, &common::deps()).unwrap();
    assert_eq!(
        summary["verify"]["log_hash"], hash,
        "spec + action log reproduce the session"
    );
    let r = Reader::open(&out).unwrap();
    assert_eq!(r.hello()["session"]["spec"]["actions"].as_array().unwrap().len(), 1);
    // an action past the horizon is an error
    let mut late = log.clone();
    late[0]["boundary_ns"] = serde_json::json!(9_000_000_000i64);
    assert!(record_engine(&desc, &mut late, &dir.join("late.mlrec"), &common::deps()).is_err());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_truncated_recording_keeps_its_complete_chunks() {
    let dir = tmp("rec-truncated");
    let desc = synthetic(25.0, 2, 0);
    let (e, frames) = run(&desc, EngineConfig::default(), Framing::Engine);
    let hello = e.hello().clone();
    let live = dir.join("live");
    {
        let hub = Hub::new(
            &live,
            hello.clone(),
            Bytes::from(wire::encode_value(&hello).unwrap()),
            HubOptions::default(),
        )
        .unwrap();
        for f in &frames {
            hub.publish(msg(f));
        }
        // the process dies here: no finish, no save; two chunks are on disk, the third is in memory
        assert_eq!(hub.stats().chunks, 2);
    }
    // a crash in the middle of writing the second chunk
    let data = live.join(recording::DATA_FILE);
    let len = std::fs::metadata(&data).unwrap().len();
    let f = std::fs::OpenOptions::new().write(true).open(&data).unwrap();
    f.set_len(len - 100).unwrap();
    drop(f);
    let out = dir.join("recovered.mlrec");
    let rec = recording::recover(&live, &out).unwrap();
    assert_eq!(rec.chunks, 1);
    assert_eq!(rec.end_q, 100);
    assert!(rec.dropped_bytes > 0);
    let r = Reader::open(&out).unwrap();
    assert_eq!(r.chunks.len(), 1);
    assert_eq!(r.header["recovered"], true);
    assert!(frames_of(&r.chunk(0).unwrap())[0].is_key());

    // a downloaded file cut short: the chunks before the cut still play
    let saved = dir.join("full.mlrec");
    let hub = Hub::new(
        &dir.join("live2"),
        hello.clone(),
        Bytes::from(wire::encode_value(&hello).unwrap()),
        HubOptions::default(),
    )
    .unwrap();
    for f in &frames {
        hub.publish(msg(f));
    }
    hub.finish();
    hub.save(&saved, &hello, serde_json::Map::new()).unwrap();
    let mut bytes = std::fs::read(&saved).unwrap();
    let r = Reader::from_bytes(bytes.clone()).unwrap();
    assert_eq!(r.chunks.len(), 3);
    let keep = bytes.len() - (r.chunks[2].length as usize) / 2;
    bytes.truncate(keep);
    let r = Reader::from_bytes(bytes).unwrap();
    assert!(r.truncated);
    assert_eq!(r.chunks.len(), 2);
    assert_eq!(
        frames_of(&r.messages_from(0).unwrap())
            .iter()
            .map(|f| u64::from(f.n))
            .sum::<u64>(),
        200
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_full_recording_stops_but_the_broadcast_goes_on() {
    let dir = tmp("rec-full");
    let desc = synthetic(25.0, 2, 0);
    let (e, frames) = run(&desc, EngineConfig::default(), Framing::Engine);
    let hello = e.hello().clone();
    let opts = HubOptions {
        max_bytes: 20_000,
        ..HubOptions::default()
    };
    let hub = Hub::new(
        &dir.join("live"),
        hello.clone(),
        Bytes::from(wire::encode_value(&hello).unwrap()),
        opts,
    )
    .unwrap();
    let mut rx = hub.receiver();
    for f in &frames {
        hub.publish(msg(f));
    }
    assert_eq!(hub.rec_state(), RecState::Full);
    assert!(hub.stats().recorded_bytes <= 20_000);
    let mut n = 0;
    while rx.try_recv().is_ok() {
        n += 1;
    }
    assert_eq!(n, frames.len(), "every frame was broadcast");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_slow_receiver_lags_without_holding_the_publisher() {
    let dir = tmp("rec-lag");
    let desc = synthetic(10.0, 2, 0);
    let (e, frames) = run(&desc, EngineConfig::default(), Framing::EveryQuantum);
    let hello = e.hello().clone();
    let opts = HubOptions {
        capacity: 8,
        ..HubOptions::default()
    };
    let hub = Hub::new(
        &dir.join("live"),
        hello.clone(),
        Bytes::from(wire::encode_value(&hello).unwrap()),
        opts,
    )
    .unwrap();
    let mut slow = hub.receiver();
    let mut fast = hub.receiver();
    let mut got_fast = 0;
    for f in &frames {
        hub.publish(msg(f));
        while fast.try_recv().is_ok() {
            got_fast += 1;
        }
    }
    assert_eq!(got_fast, 100);
    // the slow one lost frames and is told so
    assert!(matches!(
        slow.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))
    ));
    let _ = std::fs::remove_dir_all(&dir);
}
