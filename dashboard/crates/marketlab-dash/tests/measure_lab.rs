//! Measurements of «tocar el modelo» (ignored; run one at a time with `--ignored --nocapture
//! --test-threads 1`): the speed of a rebuild with and without probes, the processor time of a session
//! with a twin at 1x, and the wall time from an `as soon as possible` shock to its swap.

mod common;

use common::{deps, presets, tmp};
use marketlab_dash::engine::{Engine, EngineConfig, SessionDesc, Twin};
use marketlab_dash::hub::HubOptions;
use marketlab_dash::session::{Op, Options, Session, State};
use marketlab_dash::settings::SessionRequest;
use serde_json::{json, Map};
use std::time::{Duration, Instant};

const SECOND: i64 = 1_000_000_000;
const REAL: &str = "ventana-20260921T12Z";

fn desc(preset: &str, duration_s: f64, warmup_s: f64, probes: bool) -> SessionDesc {
    let req = SessionRequest {
        preset: Some(preset.into()),
        duration_s: Some(duration_s),
        warmup_s: Some(warmup_s),
        seats: Some(0),
        overrides: Some(Map::new()),
        probes: Some(probes),
        ..SessionRequest::default()
    };
    presets().resolve(&req, "s-measure").unwrap()
}

/// User and system time of this process, in seconds.
fn cpu_s() -> f64 {
    let stat = std::fs::read_to_string("/proc/self/stat").unwrap();
    let rest = &stat[stat.rfind(')').unwrap() + 2..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    // fields 14 and 15 of proc(5), counted from the state (field 3)
    let ticks: f64 = f[11].parse::<f64>().unwrap() + f[12].parse::<f64>().unwrap();
    ticks / 100.0
}

fn options(paused: bool, speed: f64, name: &str) -> Options {
    Options {
        engine: EngineConfig::default(),
        hub: HubOptions::default(),
        speed,
        start_paused: paused,
        dir: tmp(name).join("s"),
        fault_at_q: None,
        keep_pace_stats: false,
    }
}

#[test]
#[ignore = "measurement"]
fn rebuild_speed() {
    let until = 300 * SECOND;
    println!("| world | probes | worlds | framed | simulated s per wall s |");
    println!("|---|---|---:|---|---:|");
    for preset in ["sintetico", REAL] {
        for probes in [false, true] {
            let d = desc(preset, 600.0, 0.0, probes);
            for twin in [false, true] {
                let t = twin.then(|| Twin {
                    desc: d.clone(),
                    prefix: 0,
                });
                let began = Instant::now();
                let e = Engine::replay(&d, Vec::new(), t, until, &deps(), EngineConfig::default()).unwrap();
                let wall = began.elapsed().as_secs_f64();
                assert_eq!(e.now_ns(), until);
                println!(
                    "| {preset} | {probes} | {} | no (rebuild) | {:.1} |",
                    1 + usize::from(twin),
                    until as f64 / 1e9 / wall
                );
            }
            // the same span stepped as a live session steps it, with every frame built
            let mut e = Engine::build(&d, &deps(), EngineConfig::default()).unwrap();
            let began = Instant::now();
            while e.now_ns() < until {
                e.step().unwrap();
                e.flush();
            }
            let wall = began.elapsed().as_secs_f64();
            println!(
                "| {preset} | {probes} | 1 | every quantum | {:.1} |",
                until as f64 / 1e9 / wall
            );
        }
    }
}

#[test]
#[ignore = "measurement"]
fn cpu_of_a_twin_session_at_1x() {
    for twin in [false, true] {
        let s = Session::start(desc(REAL, 3600.0, 0.0, true), deps(), options(false, 1.0, "cpu")).unwrap();
        if twin {
            s.call(Op::Fork(true)).unwrap();
        }
        std::thread::sleep(Duration::from_secs(5));
        let (c0, w0, t0) = (cpu_s(), Instant::now(), s.info().now_ns);
        std::thread::sleep(Duration::from_secs(60));
        let (c1, wall, t1) = (cpu_s(), w0.elapsed().as_secs_f64(), s.info().now_ns);
        println!(
            "twin {twin}: {:.2} cores over {wall:.0} s of wall time, {:.2}x achieved",
            (c1 - c0) / wall,
            (t1 - t0) as f64 / 1e9 / wall
        );
        s.close();
    }
}

#[test]
#[ignore = "measurement"]
fn time_to_swap_of_an_asap_shock() {
    for at_s in [600.0, 1800.0] {
        for preset in ["sintetico", REAL] {
            let s = Session::start(desc(preset, 3600.0, at_s, true), deps(), options(false, 1.0, "swap")).unwrap();
            let began = Instant::now();
            while s.info().state == State::WarmingUp || s.info().state == State::Building {
                std::thread::sleep(Duration::from_millis(50));
            }
            let warm = began.elapsed().as_secs_f64();
            std::thread::sleep(Duration::from_secs(2));
            let now = s.info().now_ns;
            let asked = Instant::now();
            let r = s
                .call(Op::Inject(
                    json!({"kind": "perp_shock", "bp": -20, "duration_ns": 60 * SECOND}),
                ))
                .unwrap();
            let to_swap = asked.elapsed().as_secs_f64();
            let info = s.info();
            println!(
                "{preset} at {at_s} s (warm-up {warm:.0} s, {:.1}x): swap after {to_swap:.1} s; shock at +{:.1} s of \
                 sim; figures {}",
                at_s / warm,
                (r["at_ns"].as_i64().unwrap() - now) as f64 / 1e9,
                info.last_rebuild.unwrap()
            );
            s.close();
        }
    }
}
