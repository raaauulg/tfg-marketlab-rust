//! The seal guard against attempts to get round it: sealed windows, tokens that are not windows of the
//! study, other symbols in configurations, links, `..`, ETH markets, the directories that are never read,
//! and tapes whose metadata does not match their name. And the self-test of the real tapes (ignored: it
//! reads every tape).

use marketlab_dash::guard::Guard;
use marketlab_dash::npy::{write, Dtype};
use marketlab_dash::realtape::{self, RealTapes};
use marketlab_dash::settings::{Presets, Settings};
use marketlab_live::WorldSpec;
use serde_json::json;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

fn tmp(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("dash-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

const T: &str = "20260921T12Z";
const T0: i64 = 1_789_992_000_000_000_000;

/// A tape with only its `meta` (all that `open` reads).
fn fake_tape(path: &Path, meta: serde_json::Value) {
    let bytes = meta.to_string().into_bytes();
    let npy = write::npy(
        Dtype::U8,
        &[bytes.len()],
        &bytes.iter().map(|&b| i64::from(b)).collect::<Vec<_>>(),
    );
    write::npz(path, &[("meta", npy)]).unwrap();
}

fn meta(window: &str, t0: i64) -> serde_json::Value {
    json!({"source": "real", "window": window, "n_steps": 216_000, "step_ns": 100_000_000, "t0_abs_ns": t0,
           "provenance": {}})
}

fn refused(r: anyhow::Result<impl std::fmt::Debug>, what: &str) -> String {
    match r {
        Ok(v) => panic!("{what} was let through: {v:?}"),
        Err(e) => {
            let e = format!("{e:#}");
            println!("refused, {what}: {e}");
            e
        }
    }
}

#[test]
fn tokens_outside_the_study_or_after_the_seal_are_refused_before_anything_is_read() {
    let root = tmp("guard-tokens");
    let tapes = RealTapes::new(&root, Guard::new([root.clone()]));
    // a file is there for each token: the refusal must not depend on its contents
    for t in [
        "20261108T00Z",
        "20261108T06Z",
        "20261110T12Z",
        "20260921T13Z",
        "20251001T00Z",
    ] {
        std::fs::write(root.join(format!("{t}.npz")), b"not a tape").unwrap();
    }
    for t in ["20261108T00Z", "20261108T06Z", "20261110T12Z"] {
        let e = refused(tapes.open(t), t);
        assert!(e.contains("2026-11-08") || e.contains("seal"), "{t}: {e}");
    }
    for t in ["20260921T13Z", "20251001T00Z"] {
        let e = refused(tapes.open(t), t);
        assert!(e.contains("not one of the windows"), "{t}: {e}");
    }
    for t in [
        "../20260921T12Z",
        "20260921T12Z/..",
        "2026092T12Z",
        "20260921t12z",
        "20260921T12Z.npz",
        "",
    ] {
        let e = refused(tapes.open(t), t);
        assert!(e.contains("not a window token"), "{t:?}: {e}");
    }
    // the last window of the study ends at the seal and is open; the next one is sealed
    assert!(realtape::check_token("20261107T18Z").is_ok());
    assert!(realtape::check_token("20261108T00Z").is_err());
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_tape_whose_metadata_does_not_match_its_name_is_refused() {
    let root = tmp("guard-meta");
    let tapes = RealTapes::new(&root, Guard::new([root.clone()]));
    let p = root.join(format!("{T}.npz"));
    fake_tape(&p, meta(T, T0));
    let ok = tapes.open(T).unwrap();
    assert_eq!((ok.meta.n_steps, ok.start_ns, ok.campaign_seed), (216_000, T0, 7502));
    let mut bad = Vec::new();
    bad.push(("another window", meta("20260926T00Z", T0)));
    bad.push(("another start", meta(T, T0 + 3_600_000_000_000)));
    let mut m = meta(T, T0);
    m["source"] = json!("sim");
    bad.push(("not real", m));
    let mut m = meta(T, T0);
    m["step_ns"] = json!(1_000_000_000);
    bad.push(("another step", m));
    let mut m = meta(T, T0);
    m["n_steps"] = json!(216_001);
    bad.push(("longer than a window", m));
    let mut m = meta(T, T0);
    m["n_steps"] = json!(0);
    bad.push(("empty", m));
    let mut m = meta(T, T0);
    m.as_object_mut().unwrap().remove("window");
    bad.push(("no window", m));
    for (what, m) in bad {
        fake_tape(&p, m);
        refused(tapes.open(T), what);
    }
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_window_whose_tape_does_not_match_its_name_is_not_offered_for_comparison() {
    let root = tmp("guard-available");
    let s = Settings {
        real_tapes_dir: root.clone(),
        ..Settings::default()
    };
    // the tape of 21 September as it should be; the one of 23 September says it is another window
    fake_tape(&root.join(format!("{T}.npz")), meta(T, T0));
    fake_tape(
        &root.join("20260923T18Z.npz"),
        meta("20260926T06Z", T0 + 2 * 86_400_000_000_000 + 6 * 3_600_000_000_000),
    );
    let presets = Presets::detect(&s);
    let missing = |id: &str| {
        let p = presets.get(id).unwrap();
        assert_eq!(p.missing, None, "the inputs of {id}");
        p.compare_missing.clone()
    };
    assert_eq!(missing("ventana-20260921T12Z"), None);
    let why = missing("ventana-20260923T18Z").expect("a tape of another window is not offered");
    assert!(why.contains("the tape says it is window"), "{why}");
    let why = missing("ventana-20261016T12Z").expect("a window without its tape is not offered");
    assert!(why.contains("there is no tape"), "{why}");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn links_dotdot_eth_and_forbidden_directories_are_refused() {
    let base = tmp("guard-links");
    let root = base.join("real");
    let outside = base.join("outside");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let guard = Guard::new([root.clone()]);
    let tapes = RealTapes::new(&root, guard.clone());
    fake_tape(
        &root.join("20260926T00Z.npz"),
        meta("20260926T00Z", T0 + 5 * 86_400_000_000_000 - 12 * 3_600_000_000_000),
    );
    fake_tape(&outside.join(format!("{T}.npz")), meta(T, T0));
    // a link to a tape outside the directory
    symlink(outside.join(format!("{T}.npz")), root.join(format!("{T}.npz"))).unwrap();
    let e = refused(tapes.open(T), "a link out of the directory");
    assert!(e.contains("outside the allowed data roots"), "{e}");
    std::fs::remove_file(root.join(format!("{T}.npz"))).unwrap();
    // a link to the tape of another window inside the directory
    symlink("20260926T00Z.npz", root.join(format!("{T}.npz"))).unwrap();
    let e = refused(tapes.open(T), "a link to another window");
    assert!(e.contains("not to 20260921T12Z.npz"), "{e}");
    std::fs::remove_file(root.join(format!("{T}.npz"))).unwrap();
    // links into the directories that are never read are refused without being followed
    for target in ["/data/capturer/tapes/20260921T12Z.npz", "/data/pack/20260921T12Z.npz"] {
        symlink(target, root.join(format!("{T}.npz"))).unwrap();
        let e = refused(tapes.open(T), target);
        assert!(e.contains("never read"), "{e}");
        std::fs::remove_file(root.join(format!("{T}.npz"))).unwrap();
    }
    // `..` out of the allowed root, and roots that are forbidden or name another market
    for dir in [
        root.join("../outside"),
        root.join("sub/../../outside"),
        PathBuf::from("/data/capturer/tapes"),
        PathBuf::from("/data/pack"),
        PathBuf::from("/data/capturer/../capturer/x"),
    ] {
        let t = RealTapes::new(&dir, Guard::new([root.clone()]));
        refused(t.open(T), &dir.display().to_string());
    }
    let eth = base.join("ETHUSDT-tapes");
    std::fs::create_dir_all(&eth).unwrap();
    fake_tape(&eth.join(format!("{T}.npz")), meta(T, T0));
    let e = refused(
        RealTapes::new(&eth, Guard::new([eth.clone()])).open(T),
        "an ETH directory",
    );
    assert!(e.contains("market other than BTCUSDT"), "{e}");
    // the directory itself may be a link to an allowed one
    symlink(&root, base.join("alias")).unwrap();
    assert!(RealTapes::new(&base.join("alias"), guard).open("20260926T00Z").is_ok());
    std::fs::remove_dir_all(&base).unwrap();
}

/// A research configuration copied with one change, and the spec of a world built from it.
fn edited_config(dir: &Path, name: &str, edit: impl Fn(&str) -> String) -> WorldSpec {
    let s = Settings::default();
    let src = s.reference_configs_dir.join(format!("cfg_{T}.yaml"));
    let cfg = dir.join(name);
    std::fs::write(&cfg, edit(&std::fs::read_to_string(&src).unwrap())).unwrap();
    let mut side = cfg.as_os_str().to_owned();
    side.push(".ext.yaml");
    let mut src_side = src.as_os_str().to_owned();
    src_side.push(".ext.yaml");
    std::fs::copy(PathBuf::from(&src_side), PathBuf::from(&side)).unwrap();
    let mut spec = WorldSpec::new(cfg, 103, 6 * 3_600_000_000_000);
    spec.base_sidecar = Some(side.into());
    spec.base_dir = Some(s.research_base_dir.clone());
    spec.replay_dir = Some(s.reference_replay_dir.clone());
    spec
}

#[test]
fn configurations_of_other_symbols_or_sealed_windows_are_refused() {
    let dir = tmp("guard-config");
    let mut s = Settings::default();
    s.extra_roots.push(dir.clone());
    let guard = s.guard();
    // the configuration as it is passes
    let same = edited_config(&dir, "cfg_same.yaml", str::to_string);
    guard.check_spec(&same).unwrap();
    type Edit = fn(&str) -> String;
    let cases: Vec<(&str, Edit)> = vec![
        ("run.symbol", |t: &str| {
            t.replacen("  symbol: BTCUSDT\n", "  symbol: XRPUSDT\n", 1)
        }),
        ("fundamental.replay.symbol", |t: &str| {
            t.replace(
                "    symbol: BTCUSDT\n    window_start: '2026-09-21T12:00:00Z'\n    files",
                "    symbol: ETHUSDT\n    window_start: '2026-09-21T12:00:00Z'\n    files",
            )
        }),
        ("a window after the seal", |t: &str| {
            t.replace(
                "window_start: '2026-09-21T12:00:00Z'",
                "window_start: '2026-11-08T00:00:00Z'",
            )
        }),
        ("a window that ends after the seal", |t: &str| {
            t.replace(
                "window_start: '2026-09-21T12:00:00Z'",
                "window_start: '2026-11-07T20:00:00Z'",
            )
        }),
        ("a sealed perpetual file", |t: &str| {
            t.replace("BTCUSDT-aggTrades-2026-09-21.zip", "BTCUSDT-aggTrades-2026-11-08.zip")
        }),
        ("an ETH perpetual file", |t: &str| {
            t.replace("BTCUSDT-aggTrades-2026-09-21.zip", "ETHUSDT-aggTrades-2026-09-21.zip")
        }),
        ("a perpetual file outside the replay directory", |t: &str| {
            t.replace(
                "- name: BTCUSDT-aggTrades-2026-09-21.zip",
                "- name: ../BTCUSDT-aggTrades-2026-09-21.zip",
            )
        }),
    ];
    for (i, (what, edit)) in cases.iter().enumerate() {
        let spec = edited_config(&dir, &format!("cfg_case{i}.yaml"), edit);
        let text = std::fs::read_to_string(&spec.base_config).unwrap();
        assert_ne!(
            text,
            std::fs::read_to_string(&same.base_config).unwrap(),
            "{what}: the edit applied"
        );
        refused(guard.check_spec(&spec), what);
    }
    // a replay directory inside a forbidden one
    let mut spec = edited_config(&dir, "cfg_capturer.yaml", str::to_string);
    spec.replay_dir = Some("/data/capturer/replay".into());
    refused(guard.check_spec(&spec), "a replay directory in /data/capturer");
    spec.replay_dir = Some(dir.join("../../../../../../../data/pack"));
    refused(guard.check_spec(&spec), "a replay directory in /data/pack");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// The criterion of the milestone: in every tape of the study (at least the eight sample windows), after
/// the book rows labelled `<= k`, the best bid and ask and their quantities equal `l1[k]` at every `k`.
/// Slow (every tape is read): `cargo test --release -p marketlab-dash --test guard_real -- --ignored
/// --nocapture`.
#[test]
#[ignore]
fn every_tape_rebuilds_its_l1_at_every_step() {
    let s = Settings::default();
    let tapes = RealTapes::new(&s.real_tapes_dir, s.guard());
    let sample = [
        "20260921T12Z",
        "20260923T18Z",
        "20260926T06Z",
        "20260928T00Z",
        "20261016T12Z",
        "20261025T06Z",
        "20261102T12Z",
        "20260926T00Z",
    ];
    let mut all: Vec<&str> = sample.to_vec();
    all.extend(
        marketlab_dash::windows::WINDOWS
            .iter()
            .map(|w| w.0)
            .filter(|t| !sample.contains(t) && tapes.path_of(t).is_ok()),
    );
    let began = std::time::Instant::now();
    let (mut steps, mut rows, mut bad) = (0u64, 0u64, Vec::new());
    for t in &all {
        let c = realtape::check_l1(&tapes.open(t).unwrap()).unwrap();
        if sample.contains(t) {
            println!(
                "{t}: {} steps, {} rows, {} mismatches, at most {} levels",
                c.steps, c.rows, c.mismatches, c.max_levels
            );
        }
        steps += c.steps;
        rows += c.rows;
        if c.mismatches > 0 {
            bad.push((t.to_string(), c.mismatches, c.first));
        }
    }
    println!(
        "{} tapes, {steps} steps, {rows} rows, {} with mismatches, {:.0} s",
        all.len(),
        bad.len(),
        began.elapsed().as_secs_f64()
    );
    assert!(bad.is_empty(), "{bad:?}");
}
