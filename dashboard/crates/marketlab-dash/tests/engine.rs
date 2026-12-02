//! The engine and its framer against the world they observe.

mod common;

use common::{run, synthetic, Framing};
use marketlab_core::kernel::CallKind;
use marketlab_core::types::Side;
use marketlab_dash::engine::{per_quantum, Engine, EngineConfig};
use marketlab_dash::wire::{self, col, FLOW_AMEND, FLOW_CANCEL, FLOW_REJECT, FLOW_SUBMIT, SEEDED_GROUP};
use marketlab_live::tap::call_kind_index;
use std::collections::BTreeMap;

const SYNTH_LOG: &str = "891287889f4230c360e6223b104f2ca94a286a22cd28bdccdab8538a554167f7";
const SYNTH_ECON: &str = "31ca2f2a3b5e40b5536099fc8743a7987d4d106adad432a4847cdb7d1220a5ec";

#[test]
fn the_synthetic_preset_passes_its_sidecar_and_reproduces_the_reference() {
    let desc = synthetic(2.0, 1, 0);
    let sidecar = desc
        .spec
        .base_sidecar
        .as_ref()
        .expect("the preset names its sidecar explicitly");
    assert!(
        sidecar.to_string_lossy().ends_with("configs/c99h1/c99h1.yaml.ext.yaml"),
        "{}",
        sidecar.display()
    );
    assert_eq!(
        desc.reference.as_ref().map(|r| r.name.as_str()),
        Some("c99h1-synthetic-2s-seed1")
    );
    let (e, frames) = run(&desc, EngineConfig::default(), Framing::EveryQuantum);
    let v = e.verify_fields().unwrap();
    assert_eq!(v["log_hash"], SYNTH_LOG);
    assert_eq!(v["econ_hash"], SYNTH_ECON);
    assert_eq!(v["events"], 127_754);
    assert_eq!(v["match"], true);
    assert_eq!(frames.len(), 20);
    assert!(frames[0].is_key());
}

#[test]
fn a_session_with_seats_is_not_called_a_reference() {
    let desc = synthetic(2.0, 1, 1);
    assert!(desc.reference.is_none());
}

#[test]
fn mirror_trades_flow_and_owners_follow_the_observer() {
    let desc = synthetic(20.0, 3, 0);
    let cfg = EngineConfig {
        check_every_quantum: true,
        ..EngineConfig::default()
    };
    let mut e = Engine::build(&desc, &common::deps(), cfg).unwrap();
    e.retain_batches(true);
    let layout = e.framer().layout().clone();
    let mut flow_sum = [0u64; 4];
    let (mut trades, mut prints) = (0u64, 0u64);
    let mut lat_dirs = [0u64; 2];
    while !e.finished() {
        let mut frames = e.step().unwrap();
        frames.extend(e.flush());
        assert_eq!(frames.len(), 1, "one quantum per frame");
        let f = &frames[0];
        let batch = e.last_batch().unwrap();
        // trades: one row per trade of the observer, in order, with its touch and groups
        let n = batch.trades.len();
        trades += n as u64;
        if n > 0 {
            let t = f.tr.as_ref().expect("trades");
            let (ts, p, q, a) = (
                col::<f64>(&t.ts_f64).unwrap(),
                col::<i32>(&t.p_i32).unwrap(),
                col::<f64>(&t.q_f64).unwrap(),
                col::<i8>(&t.a_i8).unwrap(),
            );
            let (tg, mg, pb) = (
                col::<u8>(&t.tg_u8).unwrap(),
                col::<u8>(&t.mg_u8).unwrap(),
                col::<i32>(&t.pb_i32).unwrap(),
            );
            assert_eq!(ts.len(), n);
            for (i, x) in batch.trades.iter().enumerate() {
                assert_eq!(ts[i], x.time_ns as f64);
                assert_eq!(i64::from(p[i]) + layout.price_base, x.price);
                assert_eq!(q[i], x.qty as f64);
                assert_eq!(a[i], if x.aggressor == Side::Buy { 1 } else { -1 });
                assert_eq!(tg[i], layout.group(x.taker_agent));
                assert_eq!(mg[i], layout.group(x.maker_agent));
                let want = x.pre.bid.map_or(wire::EMPTY_PRICE, |b| (b - layout.price_base) as i32);
                assert_eq!(pb[i], want);
            }
        } else {
            assert!(f.tr.is_none());
        }
        prints += batch.prints.iter().filter(|p| p.feed == 0).count() as u64;
        // flow: the cells of the frame against a count made here from the observer's batch
        let mut want: BTreeMap<(u8, u8), u32> = BTreeMap::new();
        for (agent, c) in batch.flow.by_agent.iter().enumerate() {
            let g = layout.group(agent as i64);
            for (kind, code) in [
                (CallKind::Submit, FLOW_SUBMIT),
                (CallKind::Cancel, FLOW_CANCEL),
                (CallKind::Amend, FLOW_AMEND),
            ] {
                *want.entry((g, code)).or_insert(0) += c[call_kind_index(kind)] as u32;
            }
        }
        for (kind, code) in [
            (CallKind::Submit, FLOW_SUBMIT),
            (CallKind::Cancel, FLOW_CANCEL),
            (CallKind::Amend, FLOW_AMEND),
        ] {
            *want.entry((SEEDED_GROUP, code)).or_insert(0) += batch.flow.other[call_kind_index(kind)] as u32;
        }
        for r in &batch.rejections {
            *want.entry((layout.group(r.agent), FLOW_REJECT)).or_insert(0) += 1;
        }
        want.retain(|_, c| *c > 0);
        let mut got: BTreeMap<(u8, u8), u32> = BTreeMap::new();
        if let Some(fl) = &f.flow {
            let (g, k, c) = (
                col::<u8>(&fl.g_u8).unwrap(),
                col::<u8>(&fl.kind_u8).unwrap(),
                col::<u32>(&fl.c_u32).unwrap(),
            );
            for i in 0..g.len() {
                assert!(c[i] > 0, "rows with c = 0 are omitted");
                *got.entry((g[i], k[i])).or_insert(0) += c[i];
                flow_sum[usize::from(k[i])] += u64::from(c[i]);
            }
        }
        assert_eq!(got, want, "flow of quantum {}", f.q0);
        // owners: the rows of a level add up to its quantity, at most 20 levels per side
        if let Some(own) = f.slow.as_ref().and_then(|s| s.own.as_ref()) {
            let (s, p, q) = (
                col::<i8>(&own.s_i8).unwrap(),
                col::<i32>(&own.p_i32).unwrap(),
                col::<f64>(&own.q_f64).unwrap(),
            );
            let mut levels: BTreeMap<(i8, i32), f64> = BTreeMap::new();
            for i in 0..s.len() {
                *levels.entry((s[i], p[i])).or_insert(0.0) += q[i];
            }
            let book = e.world().book();
            for (side, code) in [(Side::Buy, 1i8), (Side::Sell, -1i8)] {
                let n = levels.keys().filter(|(s, _)| *s == code).count();
                assert!(n <= 20);
                let best: Vec<_> = if side == Side::Buy {
                    book.bid_levels()
                } else {
                    book.ask_levels()
                };
                assert_eq!(n, best.len().min(20));
                for l in best.iter().take(20) {
                    let key = (code, (l.price - layout.price_base) as i32);
                    assert_eq!(levels[&key], l.quantity as f64, "owners of level {key:?}");
                }
            }
            let slow = f.slow.as_ref().unwrap();
            if let Some(lat) = &slow.lat {
                let (d, c) = (col::<u8>(&lat.dir_u8).unwrap(), col::<u32>(&lat.c_u32).unwrap());
                for i in 0..d.len() {
                    lat_dirs[usize::from(d[i])] += u64::from(c[i]);
                }
            }
            let acct = slow.acct.as_ref().unwrap();
            assert_eq!(col::<f64>(&acct.quote_f64).unwrap().len(), e.world().meta().n_agents);
            let h = slow.hash.as_ref().unwrap();
            assert_eq!(h.log, e.world().log_hash());
            assert_eq!(h.log.len(), 64);
            assert_eq!(h.events, e.world().event_count());
        }
    }
    assert_eq!(
        e.framer().checks,
        e.n_quanta(),
        "the mirror was compared with the book at every quantum"
    );
    let totals = e.world().tap_totals().unwrap();
    assert_eq!(trades, totals.trades);
    assert_eq!(prints, totals.prints);
    let calls = totals.flow.totals();
    assert_eq!(flow_sum[0], calls[call_kind_index(CallKind::Submit)]);
    assert_eq!(flow_sum[1], calls[call_kind_index(CallKind::Cancel)]);
    assert_eq!(flow_sum[2], calls[call_kind_index(CallKind::Amend)]);
    assert_eq!(flow_sum[3], totals.rejections.values().sum::<u64>());
    assert!(trades > 100 && flow_sum[0] > 1000, "the run traded ({trades} trades)");
    assert!(
        lat_dirs[0] > 0 && lat_dirs[1] > 0,
        "latency samples both ways: {lat_dirs:?}"
    );
}

#[test]
fn several_quanta_per_frame_are_the_concatenation_of_single_quanta() {
    let desc = synthetic(12.0, 2, 0);
    let (a, grouped) = run(&desc, EngineConfig::default(), Framing::Engine);
    let (b, single) = run(&desc, EngineConfig::default(), Framing::EveryQuantum);
    assert_eq!(single.len(), 120);
    assert_eq!(grouped.len(), 12, "the engine closes a frame at every slow block");
    assert!(grouped.iter().all(|f| f.n == 10 && f.slow.is_some()));
    let q = EngineConfig::default().quantum_ns;
    assert_eq!(per_quantum(&grouped, q).unwrap(), per_quantum(&single, q).unwrap());
    assert_eq!(a.world().log_hash(), b.world().log_hash());
    // key frames at q = 0 and every 5 s, each one starting its frame
    let keys: Vec<u64> = single.iter().filter(|f| f.is_key()).map(|f| f.q0).collect();
    assert_eq!(keys, vec![0, 50, 100]);
}

#[test]
fn the_same_description_gives_the_same_bytes() {
    let desc = synthetic(3.0, 5, 0);
    let enc =
        |frames: &[wire::Frame]| -> Vec<Vec<u8>> { frames.iter().map(|f| wire::encode_frame(f).unwrap()).collect() };
    let (a, fa) = run(&desc, EngineConfig::default(), Framing::Engine);
    let (b, fb) = run(&desc, EngineConfig::default(), Framing::Engine);
    assert_eq!(enc(&fa), enc(&fb));
    assert_eq!(
        wire::encode_value(a.hello()).unwrap(),
        wire::encode_value(b.hello()).unwrap()
    );
    assert_eq!(a.world().log_hash(), b.world().log_hash());
}

#[test]
fn a_key_frame_on_request_starts_its_own_frame() {
    let desc = synthetic(2.0, 1, 0);
    let mut e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    let mut frames = Vec::new();
    for _ in 0..3 {
        frames.extend(e.step().unwrap());
    }
    e.request_key();
    frames.extend(e.step().unwrap());
    frames.extend(e.flush());
    assert_eq!(frames.len(), 2);
    assert_eq!((frames[0].q0, frames[0].n, frames[0].is_key()), (0, 3, true));
    assert_eq!((frames[1].q0, frames[1].n, frames[1].is_key()), (3, 1, true));
}

#[test]
fn hello_describes_the_feed() {
    let desc = synthetic(2.0, 1, 1);
    let e = Engine::build(&desc, &common::deps(), EngineConfig::default()).unwrap();
    let h = e.hello();
    assert_eq!(h["t"], "hello");
    assert_eq!(h["proto"], 1);
    let s = &h["session"];
    assert_eq!(s["quantum_ns"], 100_000_000);
    assert_eq!(s["horizon_ns"], 2_000_000_000i64);
    assert_eq!(s["spec"]["preset"], "sintetico");
    assert_eq!(s["spec"]["seats"].as_array().unwrap().len(), 1);
    let f = &s["feeds"][0];
    assert_eq!(f["symbol"], "BTCUSDT");
    assert_eq!(f["tick_size"], 0.01);
    assert_eq!(f["lot_size"], 0.00001);
    let groups = f["groups"].as_array().unwrap();
    let names: Vec<&str> = groups.iter().map(|g| g["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["zi", "noise", "mm", "fund", "arb", "mmq", "qj", "rs", "tf"]);
    let covered: i64 = groups.iter().map(|g| g["count"].as_i64().unwrap()).sum();
    assert_eq!(covered as usize, e.world().meta().n_agents);
    // the basis of the synthetic perpetual (configs/c99h1/c99h1.yaml, fundamental.replay.base_ticks)
    assert_eq!(f["ref_base_ticks"], -4061);
    // no absolute date anywhere in a synthetic session
    assert!(f["window"].get("t0_abs_ns").is_none());
}
