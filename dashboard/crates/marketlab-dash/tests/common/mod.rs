//! Helpers shared by the integration tests of the server.
#![allow(dead_code)]

use marketlab_dash::engine::{Engine, EngineConfig, SessionDesc};
use marketlab_dash::settings::{Presets, SessionRequest, Settings};
use marketlab_dash::wire::Frame;
use marketlab_live::{BuildDeps, TapeCache};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

/// The presets of the default settings of this machine.
pub fn presets() -> &'static Presets {
    static P: OnceLock<Presets> = OnceLock::new();
    P.get_or_init(|| Presets::detect(&Settings::default()))
}

/// A tape cache shared by the tests of one process.
pub fn deps() -> BuildDeps {
    static C: OnceLock<Arc<TapeCache>> = OnceLock::new();
    BuildDeps {
        tape_cache: Some(C.get_or_init(|| Arc::new(TapeCache::new())).clone()),
        ..BuildDeps::default()
    }
}

/// The synthetic preset with a horizon of `seconds`, no warm-up, `seats` seats.
pub fn synthetic(seconds: f64, seed: u64, seats: usize) -> SessionDesc {
    let req = SessionRequest {
        preset: Some("sintetico".into()),
        seed: Some(seed),
        duration_s: Some(seconds),
        warmup_s: Some(0.0),
        seats: Some(seats),
        ..SessionRequest::default()
    };
    presets().resolve(&req, "s-test").expect("synthetic preset")
}

/// How the frames of a run are closed besides the engine's own points.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Framing {
    /// Only where the engine closes them (key frames, slow block): about one frame per second.
    Engine,
    /// One frame per quantum, as at 1x.
    EveryQuantum,
}

/// Runs an engine to its horizon and returns every frame.
pub fn run(desc: &SessionDesc, cfg: EngineConfig, framing: Framing) -> (Engine, Vec<Frame>) {
    let mut e = Engine::build(desc, &deps(), cfg).expect("engine");
    let mut frames = Vec::new();
    while !e.finished() {
        frames.extend(e.step().expect("step"));
        if framing == Framing::EveryQuantum {
            frames.extend(e.flush());
        }
    }
    frames.extend(e.flush());
    (e, frames)
}

/// A fresh temporary directory for one test.
pub fn tmp(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("dash-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}
