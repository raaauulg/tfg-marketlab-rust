//! The extension seams of protocol draft 7 (instruments, market phases, calendars) and what must not change with
//! their defaults.
//!
//! * The recordings written by earlier drafts (`protocol/fixtures/legacy/`) are those this server writes for the
//!   same sessions, message by message: every frame and every event byte for byte; `hello` (in the header) only
//!   gains the keys of draft 7 (`feeds[].instruments`, `spec.model`). `MLF_BEFORE` and `MLF_AFTER` (two
//!   directories of recordings with the same names) compare any other pair the same way, in a test run by hand
//!   (`--ignored`).
//! * A synthetic recording with two instruments of their own book and a change of phase (auction → continuous
//!   → closed) and a calendar (`protocol/fixtures/seams/two-instruments-phases.mlrec`) is regenerated and
//!   compared with the file, like the other fixtures (`MLF_UPDATE_FIXTURES=1` writes it), and reads back
//!   without a fault: contiguous frames per instrument, the phases in order.

mod common;

use marketlab_dash::instrument::{self, Calendar, PHASE_AUCTION, PHASE_CLOSED, PHASE_CONTINUOUS};
use marketlab_dash::recording::{self, ChunkRow, Reader};
use marketlab_dash::wire::{self, bin, BookRows, Envelope, Frame, Trades, EMPTY_PRICE, L1, NO_GROUP};
use marketlab_live::Model;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures")
}

/// `hello` without what draft 7 added, to compare with a `hello` of an earlier draft.
fn without_draft7(hello: &Value) -> Value {
    let mut h = hello.clone();
    if let Some(spec) = h["session"]["spec"].as_object_mut() {
        spec.remove("model");
    }
    for feed in h["session"]["feeds"].as_array_mut().into_iter().flatten() {
        if let Some(f) = feed.as_object_mut() {
            f.remove("instruments");
            if let Some(spec) = f.get_mut("spec").and_then(Value::as_object_mut) {
                spec.remove("model");
            }
        }
    }
    h
}

/// Compares two recordings of the same session: the header with `hello` modulo draft 7, the index, and every
/// message of every chunk byte for byte. Returns the number of messages compared.
fn same_recording(before: &Path, after: &Path) -> usize {
    let (a, b) = (Reader::open(before).unwrap(), Reader::open(after).unwrap());
    let name = after.display();
    assert_eq!(without_draft7(a.hello()), without_draft7(b.hello()), "{name}: hello");
    assert!(b.hello()["session"]["feeds"]
        .as_array()
        .unwrap()
        .iter()
        .all(|f| f["instruments"].is_array()));
    let (ha, hb) = (
        recording::read_header(before).unwrap(),
        recording::read_header(after).unwrap(),
    );
    for key in ["index", "end_q", "end_qs", "stats", "track"] {
        assert_eq!(ha.get(key), hb.get(key), "{name}: header {key}");
    }
    let (ma, mb) = (a.messages_from(0).unwrap(), b.messages_from(0).unwrap());
    assert_eq!(ma.len(), mb.len(), "{name}: number of messages");
    for (i, (x, y)) in ma.iter().zip(&mb).enumerate() {
        assert!(x == y, "{name}: message {i} differs ({:?})", wire::peek(y));
    }
    ma.len()
}

#[test]
fn the_recordings_of_earlier_drafts_are_written_again_byte_for_byte() {
    let legacy = fixtures().join("legacy");
    let mut compared = 0;
    for name in [
        "synthetic-2s-seed1.mlrec",
        "synthetic-25s-seed1-per-quantum.mlrec",
        "real/real-600s-3s.mlrec",
    ] {
        let (before, after) = (legacy.join(name), fixtures().join(name));
        if !after.is_file() {
            eprintln!("{name}: not written on this machine");
            continue;
        }
        compared += same_recording(&before, &after);
    }
    assert!(compared > 0);
    // and the single `hello` messages of draft 6
    for name in ["hello.msgpack", "hello-twin.msgpack"] {
        let old = wire::decode_value(&std::fs::read(legacy.join(name)).unwrap()).unwrap();
        let new = wire::decode_value(&std::fs::read(fixtures().join(name)).unwrap()).unwrap();
        assert_eq!(without_draft7(&new), old, "{name}");
        assert_eq!(new["session"]["spec"]["model"], "c99h1");
        let inst = &new["session"]["feeds"][0]["instruments"];
        assert_eq!(inst[0]["book"], "own");
        assert_eq!(inst[1]["role"], "reference");
        assert_eq!(inst[1]["symbol"], "BTCUSDT-PERP");
    }
}

/// `MLF_BEFORE=<dir> MLF_AFTER=<dir>`: every recording of `before` against the one of the same name in `after`.
/// Ignored in a plain `cargo test`, which has no recordings of two builds; run by hand with `--ignored`, it fails
/// without the two directories rather than pass with nothing compared.
#[test]
#[ignore = "needs MLF_BEFORE and MLF_AFTER, two directories of recordings of two builds"]
fn recordings_of_two_builds_compare_equal() {
    let (Some(before), Some(after)) = (std::env::var_os("MLF_BEFORE"), std::env::var_os("MLF_AFTER")) else {
        panic!("set MLF_BEFORE and MLF_AFTER to two directories of recordings: there is nothing to compare");
    };
    let mut names: Vec<PathBuf> = std::fs::read_dir(&before)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "mlrec"))
        .collect();
    names.sort();
    assert!(!names.is_empty());
    for b in names {
        let a = Path::new(&after).join(b.file_name().unwrap());
        let n = same_recording(&b, &a);
        eprintln!("{}: {n} messages identical", a.display());
    }
}

// ---- the synthetic recording of the seams -------------------------------------------------------------------

const QUANTUM_NS: i64 = 100_000_000;
const QUANTA: u64 = 40;
/// Key frames of both instruments, every 2 s.
const KEY_EVERY: u64 = 20;

/// Levels of one side of a book: (price offset, quantity).
type Side = Vec<(i32, f64)>;
/// A book: bids and asks.
type Book = (Side, Side);
/// A message of the stream, with the quantum whose chunk it opens (a key frame of instrument 0).
type Message = (Option<u64>, Vec<u8>);

/// The book of one instrument at the end of quantum `q`: five levels a side around a mid that drifts.
fn book_at(inst: u8, q: u64) -> Book {
    // closed from 3 s on: the book stays as it was at the close
    let q = q.min(29) as i32;
    let mid = if inst == 0 { q / 4 } else { 2 + q / 5 };
    let size = |level: i32| f64::from(100 + 10 * level + (q % 7) + i32::from(inst) * 5);
    let bids = (1..=5).map(|l| (mid - l, size(l))).collect();
    let asks = (1..=5).map(|l| (mid + l, size(l))).collect();
    (bids, asks)
}

fn frame(inst: u8, q: u64, previous: Option<&Book>) -> Frame {
    let (bids, asks) = book_at(inst, q);
    let key = q.is_multiple_of(KEY_EVERY);
    let mut rows: Vec<(i8, i32, f64)> = Vec::new();
    let as_map = |v: &[(i32, f64)]| v.iter().copied().collect::<BTreeMap<i32, f64>>();
    for (side, now, before) in [
        (1i8, &bids, previous.map(|p| &p.0)),
        (-1i8, &asks, previous.map(|p| &p.1)),
    ] {
        let now_m = as_map(now);
        match before {
            Some(b) if !key => {
                let before_m = as_map(b);
                for (p, _) in before_m.iter().filter(|(p, _)| !now_m.contains_key(p)) {
                    rows.push((side, *p, 0.0));
                }
                for (p, q) in now_m.iter().filter(|(p, q)| before_m.get(p) != Some(q)) {
                    rows.push((side, *p, *q));
                }
            }
            _ => rows.extend(now_m.iter().map(|(p, q)| (side, *p, *q))),
        }
    }
    let n = rows.len();
    let book = (key || n > 0).then(|| BookRows {
        key: key.then_some(true),
        k_u16: bin(std::iter::repeat_n(0u16, n)),
        s_i8: bin(rows.iter().map(|r| r.0)),
        p_i32: bin(rows.iter().map(|r| r.1)),
        q_f64: bin(rows.iter().map(|r| r.2)),
    });
    // trades: the uncross of the opening auction at 1 s, then one every 3 quanta of continuous trading
    let (bb, ba) = (bids[0].0, asks[0].0);
    let trades: Vec<(i32, f64, i8)> = match q {
        10 if inst == 0 => vec![(1, 260.0, 1)],
        10 => vec![(2, 40.0, 1)],
        11..=29 if q.is_multiple_of(3) => vec![(ba, 1.0 + (q % 4) as f64, 1)],
        _ => Vec::new(),
    };
    let t0 = q as i64 * QUANTUM_NS;
    let tr = (!trades.is_empty()).then(|| Trades {
        ts_f64: bin(trades.iter().map(|_| (t0 + QUANTUM_NS / 2) as f64)),
        p_i32: bin(trades.iter().map(|t| t.0)),
        q_f64: bin(trades.iter().map(|t| t.1)),
        a_i8: bin(trades.iter().map(|t| t.2)),
        tg_u8: bin(trades.iter().map(|_| NO_GROUP)),
        mg_u8: bin(trades.iter().map(|_| NO_GROUP)),
        pb_i32: bin(trades.iter().map(|_| bb)),
        pa_i32: bin(trades.iter().map(|_| ba)),
        fl_u8: bin(trades.iter().map(|_| 0u8)),
    });
    Frame {
        t: "f".into(),
        feed: 0,
        inst: (inst != 0).then_some(inst),
        q0: q,
        n: 1,
        l1: L1 {
            bb_i32: bin([bb]),
            bq_f64: bin([bids[0].1]),
            ba_i32: bin([ba]),
            aq_f64: bin([asks[0].1]),
        },
        book,
        tr,
        ..Frame::default()
    }
}

/// The `hello` of the synthetic recording: one feed, two instruments with a book of their own (a spot market
/// and a perpetual on it), and a calendar: open from 0 to 3 s with an opening auction of 1 s, closed after.
fn seams_hello() -> Value {
    let calendar = Calendar {
        sessions: vec![(0, 3_000_000_000)],
        auctions: vec![(0, 1_000_000_000)],
    };
    let feed = json!({
        "feed": 0, "label": "sim", "source": "sim", "symbol": "SYNUSD", "base": "SYN", "quote": "USD",
        "tick_size": 0.01, "lot_size": 0.001, "price_base": 100_000,
        "caps": {"interactive": false, "groups": false, "order_counts": false, "l3": false, "accounts": false,
                 "reference": false, "hashes": false},
        "groups": [],
        "window": {"label": "synthetic seams"},
        "instruments": [
            {"inst": 0, "symbol": "SYNUSD", "kind": "spot", "role": "traded", "book": "own",
             "tick_size": 0.01, "lot_size": 0.001, "price_base": 100_000, "calendar": calendar.to_json()},
            {"inst": 1, "symbol": "SYNUSD-PERP", "kind": "perp", "role": "traded", "book": "own", "of": 0,
             "tick_size": 0.01, "lot_size": 0.001, "price_base": 100_050, "calendar": calendar.to_json()},
        ],
    });
    json!({
        "t": "hello", "proto": wire::PROTO, "server": "synthetic fixture",
        "session": {
            "id": "seams", "name": "Two instruments, phases and a calendar", "kind": "recording",
            "quantum_ns": QUANTUM_NS, "horizon_ns": QUANTA as i64 * QUANTUM_NS, "warmup_ns": 0,
            "spec": {"preset": "synthetic-seams", "model": "none", "window": "synthetic", "seed": Value::Null,
                     "seats": [], "overrides": {}, "probes": false, "actions": []},
            "feeds": [feed],
        }
    })
}

/// The messages of the synthetic recording, in stream order, and the quanta that open its chunks.
fn seams_messages() -> Vec<Message> {
    let mut out: Vec<Message> = Vec::new();
    let ev = |v: Value| (None, wire::encode_value(&v).unwrap());
    let mut events: BTreeMap<u64, Vec<Message>> = BTreeMap::new();
    // the auction of both instruments opens at 0 with an indicative price, which moves at 0.5 s
    events.entry(0).or_default().extend([
        ev(instrument::phase_event(
            0,
            0,
            0,
            PHASE_AUCTION,
            Some((0, 250.0)),
            Some(1_000_000_000),
        )),
        ev(instrument::phase_event(
            0,
            0,
            1,
            PHASE_AUCTION,
            Some((2, 40.0)),
            Some(1_000_000_000),
        )),
    ]);
    events.entry(5).or_default().push(ev(instrument::phase_event(
        500_000_000,
        0,
        0,
        PHASE_AUCTION,
        Some((1, 260.0)),
        Some(1_000_000_000),
    )));
    events.entry(10).or_default().extend([
        ev(instrument::phase_event(
            1_000_000_000,
            0,
            0,
            PHASE_CONTINUOUS,
            None,
            None,
        )),
        ev(instrument::phase_event(
            1_000_000_000,
            0,
            1,
            PHASE_CONTINUOUS,
            None,
            None,
        )),
    ]);
    events.entry(30).or_default().extend([
        ev(instrument::phase_event(3_000_000_000, 0, 0, PHASE_CLOSED, None, None)),
        ev(instrument::phase_event(3_000_000_000, 0, 1, PHASE_CLOSED, None, None)),
    ]);
    let mut previous: [Option<Book>; 2] = [None, None];
    for q in 0..QUANTA {
        if let Some(e) = events.remove(&q) {
            out.extend(e);
        }
        for inst in [0u8, 1] {
            let f = frame(inst, q, previous[usize::from(inst)].as_ref());
            previous[usize::from(inst)] = Some(book_at(inst, q));
            let opens = (inst == 0 && q % KEY_EVERY == 0).then_some(q);
            out.push((opens, wire::encode_frame(&f).unwrap()));
        }
    }
    out
}

/// The bytes of the synthetic recording: one chunk per key frame of instrument 0 (2 s), the frames of
/// instrument 1 after those of instrument 0 for the same quanta, as feed 1 follows feed 0.
fn seams_recording(path: &Path) -> Vec<u8> {
    let messages = seams_messages();
    let mut chunks: Vec<(u64, Vec<&[u8]>)> = Vec::new();
    // the events before the first key frame open the first chunk
    let mut lead: Vec<&[u8]> = Vec::new();
    for (opens, bytes) in &messages {
        if let Some(q) = opens {
            chunks.push((*q, std::mem::take(&mut lead)));
        }
        match chunks.last_mut() {
            Some(c) => c.1.push(bytes),
            None => lead.push(bytes),
        }
    }
    let mut rows = Vec::new();
    let mut gz = Vec::new();
    let mut offset = 0u64;
    for (i, (q0, msgs)) in chunks.iter().enumerate() {
        let c = recording::encode_chunk(msgs.iter().copied()).unwrap();
        let end_q = chunks.get(i + 1).map_or(QUANTA, |n| n.0);
        rows.push(ChunkRow {
            q0: *q0,
            offset,
            length: c.len() as u64,
            end_q,
        });
        offset += c.len() as u64;
        gz.push(c);
    }
    let header = recording::header(&seams_hello(), &rows, Map::new());
    let refs: Vec<&[u8]> = gz.iter().map(Vec::as_slice).collect();
    recording::write_file(path, &header, &refs).unwrap();
    std::fs::read(path).unwrap()
}

#[test]
fn the_synthetic_recording_of_the_seams_is_up_to_date_and_reads_back() {
    let tmp = common::tmp("seams");
    let bytes = seams_recording(&tmp.join("seams.mlrec"));
    let _ = std::fs::remove_dir_all(&tmp);
    let path = fixtures().join("seams/two-instruments-phases.mlrec");
    let update = std::env::var("MLF_UPDATE_FIXTURES").is_ok_and(|v| v == "1");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    match std::fs::read(&path) {
        Ok(old) if old == bytes => {}
        Ok(_) if !update => {
            panic!("seams/two-instruments-phases.mlrec is out of date (rerun with MLF_UPDATE_FIXTURES=1)")
        }
        _ => std::fs::write(&path, &bytes).unwrap(),
    }

    // it reads back: frames contiguous per instrument, a key frame first in every chunk, the phases in order
    let r = Reader::open(&path).unwrap();
    let instruments = r.hello()["session"]["feeds"][0]["instruments"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(instruments.len(), 2);
    let mut next: BTreeMap<u8, u64> = BTreeMap::new();
    let mut phases: Vec<(i64, u64, String)> = Vec::new();
    let mut trades = [0usize; 2];
    for i in 0..r.chunks.len() {
        let chunk = r.chunk(i).unwrap();
        let first = chunk
            .iter()
            .find(|m| matches!(wire::peek(m), Ok(Envelope::Frame { .. })))
            .unwrap();
        assert!(wire::decode_frame(first).unwrap().is_key() && wire::decode_frame(first).unwrap().inst.is_none());
        for m in &chunk {
            match wire::peek(m).unwrap() {
                Envelope::Frame { feed, q0, n, key, .. } => {
                    assert_eq!(feed, 0);
                    let f = wire::decode_frame(m).unwrap();
                    let inst = f.inst.unwrap_or(0);
                    if let Some(&want) = next.get(&inst) {
                        assert!(key || q0 == want, "instrument {inst}: frame at {q0}, expected {want}");
                    }
                    next.insert(inst, q0 + u64::from(n));
                    trades[usize::from(inst)] += f.tr.map_or(0, |t| t.ts_f64.0.len() / 8);
                    // the touch is never crossed and never empty
                    let (bb, ba) = (
                        wire::col::<i32>(&f.l1.bb_i32).unwrap()[0],
                        wire::col::<i32>(&f.l1.ba_i32).unwrap()[0],
                    );
                    assert!(bb != EMPTY_PRICE && ba != EMPTY_PRICE && bb < ba);
                }
                Envelope::Event => {
                    let v = wire::decode_value(m).unwrap();
                    assert_eq!(v["kind"], "phase");
                    phases.push((
                        v["ts"].as_i64().unwrap(),
                        v["inst"].as_u64().unwrap_or(0),
                        v["phase"].as_str().unwrap().to_string(),
                    ));
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    }
    assert_eq!(next, BTreeMap::from([(0, QUANTA), (1, QUANTA)]));
    assert!(trades[0] > 0 && trades[1] > 0);
    let of = |inst: u64| -> Vec<String> {
        let mut seq: Vec<String> = phases.iter().filter(|p| p.1 == inst).map(|p| p.2.clone()).collect();
        seq.dedup();
        seq
    };
    assert_eq!(of(0), ["auction", "continuous", "closed"]);
    assert_eq!(of(1), ["auction", "continuous", "closed"]);
    assert!(phases.windows(2).all(|w| w[0].0 <= w[1].0), "events in time order");
}

// ---- the registry of models through the server ---------------------------------------------------------------

#[test]
fn the_second_model_is_offered_only_when_asked() {
    use marketlab_dash::engine::{Engine, EngineConfig};
    use marketlab_dash::settings::{Presets, SessionRequest, Settings};
    // by default only the validated model: its presets, and nothing of 1.1
    let plain = common::presets();
    assert!(plain.get("v11-sintetico").is_none());
    let models = plain.models_json();
    assert_eq!(models.as_array().unwrap().len(), 1);
    assert_eq!(models[0]["id"], "c99h1");
    assert!(plain.list.iter().all(|p| p.model.id() == "c99h1"));
    assert!(plain
        .resolve(
            &SessionRequest {
                preset: Some("v11-sintetico".into()),
                ..SessionRequest::default()
            },
            "x"
        )
        .is_err());

    // with the indicator, model 1.1 and its preset
    let settings = Settings {
        experimental_models: vec!["v11".into()],
        ..Settings::default()
    };
    let presets = Presets::detect(&settings);
    let p = presets.get("v11-sintetico").expect("the preset of 1.1");
    assert!(p.missing.is_none(), "{:?}", p.missing);
    assert_eq!(p.model.id(), "v11");
    assert_eq!(presets.models_json()[1]["presets"], json!(["v11-sintetico"]));
    let ids: Vec<String> = marketlab_dash::params::params_json(p.model, &presets.defaults(p))
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids, ["seed", "desk.latency"]);
    // its preset at its defaults is its reference run
    let req = SessionRequest {
        preset: Some("v11-sintetico".into()),
        ..SessionRequest::default()
    };
    let desc = presets.resolve(&req, "v11").unwrap();
    assert_eq!(
        desc.base_reference.as_ref().map(|r| r.name.as_str()),
        Some("v11-synthetic-90s-seed1")
    );
    // a parameter of 1.0 is not one of 1.1
    let bad = SessionRequest {
        overrides: Some(json!({"population.zi": 120}).as_object().unwrap().clone()),
        ..req.clone()
    };
    let Err(err) = presets.resolve(&bad, "v11") else {
        panic!("a parameter of another model must be refused")
    };
    assert!(format!("{err:#}").contains("population.zi"), "{err:#}");
    // a short session runs, says its model and has the arbitrageurs among its groups
    let short = SessionRequest {
        duration_s: Some(2.0),
        warmup_s: Some(0.0),
        ..req
    };
    let desc = presets.resolve(&short, "v11-short").unwrap();
    let mut engine = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    let mut frames = 0;
    while !engine.finished() {
        frames += engine.step().unwrap().len();
    }
    assert!(frames > 0);
    let hello = engine.hello();
    assert_eq!(hello["session"]["spec"]["model"], "v11");
    assert!(hello["session"]["feeds"][0]["groups"]
        .as_array()
        .unwrap()
        .iter()
        .any(|g| g["kind"] == "V11HftArb"));
    // it says that it is experimental, in `hello` and in `verify`, which names its model
    assert_eq!(hello["session"]["experimental"], true);
    assert_eq!(presets.models_json()[1]["experimental"], true);
    let v = engine.verify_fields().unwrap();
    assert_eq!(
        (v["model"].as_str(), v["experimental"].as_bool()),
        (Some("v11"), Some(true))
    );
    // the reference model writes none of these keys
    assert_eq!(presets.models_json()[0]["experimental"], false);
    let mut plain = Engine::build(&common::synthetic(1.0, 1, 0), &common::deps(), EngineConfig::default()).unwrap();
    while !plain.finished() {
        plain.step().unwrap();
    }
    assert!(plain.hello()["session"].get("experimental").is_none());
    let v = plain.verify_fields().unwrap();
    assert!(v.get("model").is_none() && v.get("experimental").is_none(), "{v:?}");
}

// ---- the catalogue of the session's model, not the fixed one of 1.0 -------------------------------------------

/// A model whose catalogue is not a subset of the reference model's: the seed, the desk and a parameter of its
/// own (`own.depth`, a key of the configuration, validated between 5 and 20).
#[derive(Debug)]
struct OwnParam;

static OWN_CATALOG: std::sync::LazyLock<Vec<marketlab_live::params::ParamDef>> = std::sync::LazyLock::new(|| {
    use marketlab_live::params::{Domain, Kind, ParamDef, Target};
    let c99h1 = marketlab_live::model::C99h1;
    vec![
        *c99h1.param("seed").unwrap(),
        ParamDef {
            id: "own.depth",
            group: "market_makers",
            kind: Kind::Int,
            unit: "",
            ui: (1.0, 50.0),
            step: 1.0,
            domain: Domain::Range(5.0, 20.0),
            fixed: None,
            target: Target::Config,
        },
        *c99h1.param("desk.latency").unwrap(),
    ]
});

impl marketlab_live::Model for OwnParam {
    fn id(&self) -> &'static str {
        "own-param"
    }
    fn label(&self) -> &'static str {
        "A model with a parameter of its own"
    }
    fn register(
        &self,
        _agents: &mut marketlab_host::AgentRegistry,
        _behaviours: &mut marketlab_host::ext::ExtRegistry,
    ) -> anyhow::Result<()> {
        Ok(())
    }
    fn catalog(&self) -> &'static [marketlab_live::params::ParamDef] {
        OWN_CATALOG.as_slice()
    }
    fn check(&self, id: &str, value: f64) -> Result<(), String> {
        let d = self
            .param(id)
            .ok_or_else(|| format!("unknown parameter {id:?} of model own-param"))?;
        if value < d.ui.0 || value > d.ui.1 || (d.kind == marketlab_live::params::Kind::Int && value.fract() != 0.0) {
            return Err(format!("{id} is out of range"));
        }
        Ok(())
    }
    fn read(&self, _id: &str, _config: &Value, _sidecar: Option<&Value>) -> Option<f64> {
        None
    }
    fn patch_config(&self, id: &str, value: f64, config: &mut Value) -> anyhow::Result<()> {
        anyhow::ensure!(id == "own.depth", "unknown parameter {id}");
        config["own"] = json!({"depth": value});
        Ok(())
    }
    fn patch_sidecar(&self, id: &str, _value: f64, _doc: &mut Value) -> anyhow::Result<()> {
        anyhow::bail!("parameter {id} is not a key of the sidecar")
    }
    fn presets(&self) -> Vec<marketlab_live::PresetDef> {
        Vec::new()
    }
    fn references(&self, _roots: &marketlab_live::ReferenceRoots) -> Vec<marketlab_live::reference::Reference> {
        Vec::new()
    }
}

static OWN: OwnParam = OwnParam;

#[test]
fn a_parameter_of_another_model_reaches_the_world_and_its_warnings() {
    use marketlab_dash::params;
    let mut desc = common::synthetic(1.0, 1, 0);
    desc.model = &OWN;
    desc.defaults.insert("own.depth".into(), 10.0);
    let raw = |v: Value| v.as_object().unwrap().clone();

    // the checks: its own parameter is taken (outside the validated domain at 30), one of 1.0 and an unknown id
    // are refused
    let c = params::check_overrides(&OWN, &desc.defaults, &raw(json!({"own.depth": 30})));
    assert!(c.errors.is_empty(), "{:?}", c.errors);
    assert_eq!(c.values, BTreeMap::from([("own.depth".to_string(), 30.0)]));
    assert_eq!(c.outside, ["own.depth"]);
    for refused in ["population.zi", "nope.param"] {
        let c = params::check_overrides(&OWN, &desc.defaults, &raw(json!({refused: 120})));
        assert_eq!(c.errors.len(), 1, "{refused}");
        assert_eq!(c.errors[0].0.as_deref(), Some(refused));
        assert!(c.values.is_empty());
    }
    // the fixed catalogue of 1.0 does not know it: before, it was dropped here without a word
    assert!(marketlab_live::params::def("own.depth").is_none());
    assert_eq!(params::world_patches(&OWN, &c_values(30.0)), c_values(30.0));
    assert!(params::world_patches(&marketlab_live::model::C99h1, &c_values(30.0)).is_empty());

    // through the description of the session: in the world it is built with, in `spec.overrides` (a whole number,
    // as its kind says) and in the warnings
    let d = desc.derive(&c_values(30.0), 0, false).unwrap();
    assert_eq!(d.spec.overrides.values, c_values(30.0));
    assert_eq!(d.spec_json()["overrides"], json!({"own.depth": 30}));
    assert_eq!(d.caveats(&[]), ["outside_domain", "stress"]);
    // inside the validated domain: a stress test still, no longer outside the domain
    let d = desc.derive(&c_values(12.0), 0, false).unwrap();
    assert_eq!(d.caveats(&[]), ["stress"]);
    // the seed and the desk are no keys of the world
    let mut v = BTreeMap::from([("seed".to_string(), 7.0), ("desk.latency".to_string(), 5.0)]);
    let d = desc.derive(&v, 1, false).unwrap();
    assert!(d.spec.overrides.values.is_empty() && d.caveats(&[]).is_empty());
    v.insert("own.depth".into(), 10.0);
    assert_eq!(params::world_patches(&OWN, &v).len(), 1);
}

fn c_values(x: f64) -> BTreeMap<String, f64> {
    BTreeMap::from([("own.depth".to_string(), x)])
}

// ---- `inst` of an action: the instrument it acts on ------------------------------------------------------------

#[test]
fn the_inst_of_an_action_is_the_instrument_it_acts_on() {
    use marketlab_dash::engine::{Engine, EngineConfig};
    const SECOND: i64 = 1_000_000_000;
    let desc = common::synthetic(3.0, 1, 1);
    // a shock shifts the reference tape, instrument 1: with `inst: 1` it is the shock without `inst`
    let shock = |inst: Option<i64>| {
        let mut a = json!({"kind": "perp_shock", "bp": -20, "duration_ns": SECOND});
        if let Some(i) = inst {
            a["inst"] = json!(i);
        }
        json!({"boundary_ns": SECOND, "at_ns": SECOND, "action": a})
    };
    let run = |inst: Option<i64>| {
        Engine::replay(
            &desc,
            vec![shock(inst)],
            None,
            desc.spec.duration_ns,
            &common::deps(),
            EngineConfig::default(),
        )
        .map(|e| e.verify_fields().unwrap()["log_hash"].clone())
    };
    let plain = run(None).unwrap();
    assert_eq!(run(Some(1)).unwrap(), plain);
    let pure = Engine::replay(
        &desc,
        Vec::new(),
        None,
        desc.spec.duration_ns,
        &common::deps(),
        EngineConfig::default(),
    )
    .unwrap();
    assert_ne!(
        pure.verify_fields().unwrap()["log_hash"],
        plain,
        "the shock changed the world"
    );
    for inst in [0, 2] {
        let err = run(Some(inst)).unwrap_err();
        assert!(format!("{err:#}").contains("reference tape, instrument 1"), "{err:#}");
    }

    // an order, a cancel and a withdrawal act on the book, instrument 0
    let mut e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    e.step().unwrap();
    let ok = e
        .inject(&json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100_000, "inst": 0}))
        .unwrap();
    assert_eq!(ok["action"]["inst"], 0, "the record keeps `inst` as it was sent");
    for a in [
        json!({"kind": "large_order", "seat": 0, "side": 1, "qty": 100_000, "inst": 1}),
        json!({"kind": "cancel_all", "seat": 0, "inst": 1}),
        json!({"kind": "liquidity_withdrawal", "fraction": 0.5, "duration_ns": SECOND, "inst": 1}),
    ] {
        let err = e.inject(&a).unwrap_err();
        let r = marketlab_dash::refusal::Refused::of(&err);
        assert_eq!(r.code, "bad_request", "{a}");
        assert!(r.reason.contains("one book, instrument 0"), "{}", r.reason);
    }
    assert_eq!(e.actions().len(), 1);
}
