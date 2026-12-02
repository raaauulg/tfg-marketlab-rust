//! The `serve`, `record` and `pace` commands.

use crate::engine::{Engine, EngineConfig, SECOND_NS};
use crate::hub::{Hub, HubOptions, Msg};
use crate::server::{self, ServeOptions};
use crate::session::{Op, Options, Session, State};
use crate::settings::{SessionRequest, Settings};
use crate::wire::{self, Envelope};
use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use clap::Args;
use marketlab_live::{BuildDeps, TapeCache};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Options of `serve`.
#[derive(Args, Debug)]
pub struct ServeArgs {
    /// Address to listen on; only loopback addresses are accepted.
    #[arg(long, default_value = "127.0.0.1:8501")]
    pub addr: SocketAddr,
    /// Directory of the compiled front end (default: `web/dist` of the workspace, if it exists).
    #[arg(long)]
    pub web: Option<PathBuf>,
    /// Settings file (`dashboard.toml`); without it, the defaults of this machine.
    #[arg(long)]
    pub data: Option<PathBuf>,
    /// Serve only the recordings: no simulation is started.
    #[arg(long)]
    pub offline: bool,
    /// Most live sessions at a time.
    #[arg(long, default_value_t = 1)]
    pub max_live: usize,
    /// Accept a non-loopback address (not a supported way of reaching the server).
    #[arg(long, hide = true)]
    pub allow_remote: bool,
    /// Also serve the test routes (the book of the kernel of a session, for the end-to-end tests).
    #[arg(long)]
    pub debug_api: bool,
    /// Another origin allowed to call the server and open its WebSockets, as `http://127.0.0.1:8502`
    /// (the development server of the front end); repeatable. Only the server's own by default.
    #[arg(long = "allow-origin", value_name = "ORIGIN")]
    pub allow_origins: Vec<String>,
}

/// `serve`.
///
/// # Errors
/// See [`server::serve`].
pub fn serve(args: &ServeArgs) -> Result<()> {
    // the configurations of a session carry absolute paths; nothing may be picked up implicitly
    std::env::remove_var("MARKETLAB_EXT");
    std::env::remove_var("MARKETLAB_REPLAY_DIR");
    let settings = Settings::load(args.data.as_deref())?;
    if settings.repo_root.is_dir() {
        std::env::set_current_dir(&settings.repo_root)
            .with_context(|| format!("changing to {}", settings.repo_root.display()))?;
    }
    let web = args
        .web
        .clone()
        .or_else(|| Some(settings.repo_root.join("dashboard/web/dist")))
        .filter(|d| d.join("index.html").is_file());
    server::serve(
        settings,
        ServeOptions {
            addr: args.addr,
            web_dir: web,
            offline: args.offline,
            max_live: args.max_live.max(1),
            allow_remote: args.allow_remote,
            debug_api: args.debug_api,
            allow_origins: args.allow_origins.clone(),
        },
    )
}

/// `30`, `30s`, `10m`, `1h`, `1.5s` → nanoseconds.
///
/// # Errors
/// Fails if the text is not a positive duration.
pub fn parse_duration(text: &str) -> Result<i64> {
    let t = text.trim();
    let (num, unit) = match t.find(|c: char| c.is_ascii_alphabetic()) {
        Some(i) => (&t[..i], &t[i..]),
        None => (t, "s"),
    };
    let v: f64 = num
        .trim()
        .parse()
        .with_context(|| format!("{text:?} is not a duration"))?;
    let scale = match unit {
        "ms" => 1e6,
        "s" => 1e9,
        "m" | "min" => 60e9,
        "h" => 3600e9,
        _ => bail!("{text:?}: unknown unit {unit:?} (ms, s, m, h)"),
    };
    ensure!(v.is_finite() && v > 0.0, "{text:?} is not a positive duration");
    Ok((v * scale).round() as i64)
}

/// Options of `record`.
#[derive(Args, Debug)]
pub struct RecordArgs {
    /// Preset (see `GET /api/meta`; default: the default preset).
    #[arg(long)]
    pub preset: Option<String>,
    /// Seed (default: the preset's).
    #[arg(long)]
    pub seed: Option<u64>,
    /// Horizon: `120s`, `10m`, `1h` (default: the preset's).
    #[arg(long)]
    pub duration: Option<String>,
    /// Desk seats.
    #[arg(long, default_value_t = 0)]
    pub seats: usize,
    /// Action log to replay (JSON array of `{boundary_ns, action}` records, as `hello.session.spec.actions`).
    #[arg(long)]
    pub actions: Option<PathBuf>,
    /// Settings file.
    #[arg(long)]
    pub data: Option<PathBuf>,
    /// Output recording.
    #[arg(long)]
    pub out: PathBuf,
}

/// Writes the recording of a whole session at full speed. Deterministic: the same arguments give the
/// same file (frames close at the slow block, one per simulated second, and the pacing figures are 0).
///
/// # Errors
/// Fails if the session cannot be built, an action is rejected or the file cannot be written.
pub fn record(args: &RecordArgs) -> Result<Value> {
    let settings = Settings::load(args.data.as_deref())?;
    let presets = crate::settings::Presets::detect(&settings);
    let req = SessionRequest {
        preset: args.preset.clone(),
        seed: args.seed,
        duration_s: args
            .duration
            .as_deref()
            .map(parse_duration)
            .transpose()?
            .map(|ns| ns as f64 / 1e9),
        warmup_s: Some(0.0),
        seats: Some(args.seats),
        ..SessionRequest::default()
    };
    let stem = args
        .out
        .file_stem()
        .map_or_else(|| "record".into(), |s| s.to_string_lossy().into_owned());
    let desc = presets.resolve(&req, &stem)?;
    let mut actions: VecDeque<Value> = match &args.actions {
        None => VecDeque::new(),
        Some(p) => {
            let v: Value =
                serde_json::from_slice(&std::fs::read(p).with_context(|| format!("reading {}", p.display()))?)?;
            v.as_array()
                .context("the action log is a JSON array")?
                .iter()
                .cloned()
                .collect()
        }
    };
    let began = Instant::now();
    let rec = record_engine(&desc, &mut actions, &args.out, &BuildDeps::default())?;
    let mut out = rec;
    out["wall_s"] = Value::from(began.elapsed().as_secs_f64());
    Ok(out)
}

/// Runs an engine to its horizon, publishing into a hub that records into a temporary directory next
/// to `out`, and saves the recording as `out`. Returns a summary.
///
/// # Errors
/// See [`record`].
pub fn record_engine(
    desc: &crate::engine::SessionDesc,
    actions: &mut VecDeque<Value>,
    out: &Path,
    deps: &BuildDeps,
) -> Result<Value> {
    let log: Vec<Value> = actions.iter().cloned().collect();
    let mut engine = Engine::for_log(desc, &log, deps, EngineConfig::default())?;
    let hello = Bytes::from(wire::encode_value(engine.hello())?);
    let parent = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let tmp = parent.join(format!(
        ".{}.parts",
        out.file_name()
            .map_or_else(|| "record".into(), |s| s.to_string_lossy().into_owned())
    ));
    let hub = Hub::new(&tmp, engine.hello().clone(), hello, HubOptions::default())?;
    let publish_frame = |hub: &Hub, f: &wire::Frame| -> Result<()> {
        hub.publish(Msg {
            bytes: Bytes::from(wire::encode_frame(f)?),
            env: f.envelope(),
        });
        Ok(())
    };
    let result = (|| -> Result<Value> {
        while !engine.finished() {
            if !actions.is_empty() {
                let before = engine.actions().len();
                engine.apply_due(actions)?;
                if engine.actions().len() > before {
                    for f in engine.flush() {
                        publish_frame(&hub, &f)?;
                    }
                    for r in &engine.actions()[before..] {
                        let m = crate::engine::action_fields(r.clone(), engine.next_q(), None);
                        let ev = wire::event(engine.now_ns(), "action", m);
                        hub.publish(Msg {
                            bytes: Bytes::from(wire::encode_value(&ev)?),
                            env: Envelope::Event,
                        });
                    }
                }
            }
            for f in engine.step()? {
                publish_frame(&hub, &f)?;
            }
        }
        ensure!(actions.is_empty(), "{} action(s) lie beyond the horizon", actions.len());
        for f in engine.flush() {
            publish_frame(&hub, &f)?;
        }
        let verify = engine.verify_fields()?;
        let ev = wire::event(engine.now_ns(), "verify", verify.clone());
        hub.publish(Msg {
            bytes: Bytes::from(wire::encode_value(&ev)?),
            env: Envelope::Event,
        });
        hub.finish();
        let size = hub.save(out, &engine.hello_with_actions(), Map::new())?;
        let stats = hub.stats();
        Ok(serde_json::json!({
            "out": out.display().to_string(), "bytes": size, "frames": stats.frames, "messages": stats.messages,
            "uncompressed_bytes": stats.bytes, "chunks": stats.chunks, "quanta": stats.end_q,
            "verify": Value::Object(verify),
        }))
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    result
}

/// Options of `pace`.
#[derive(Args, Debug)]
pub struct PaceArgs {
    /// Preset.
    #[arg(long, default_value = "sintetico")]
    pub preset: String,
    /// Seed.
    #[arg(long)]
    pub seed: Option<u64>,
    /// Pacing factor (0 = as fast as possible).
    #[arg(long, default_value_t = 1.0)]
    pub speed: f64,
    /// Wall seconds to measure after the warm-up.
    #[arg(long, default_value_t = 60.0)]
    pub seconds: f64,
    /// Warm-up in simulated seconds before the measurement.
    #[arg(long, default_value_t = 0.0)]
    pub warmup: f64,
    /// Horizon in simulated seconds (default: the preset's).
    #[arg(long)]
    pub duration: Option<f64>,
    /// Settings file.
    #[arg(long)]
    pub data: Option<PathBuf>,
}

/// `(utime + stime)` of this process in seconds, from `/proc/self/stat` (clock ticks of 10 ms).
fn cpu_s() -> f64 {
    let text = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    let rest = text.rsplit_once(')').map_or("", |(_, r)| r);
    let f: Vec<&str> = rest.split_whitespace().collect();
    let tick = |i: usize| f.get(i).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    // fields 14 and 15 of the file; after the command name they are the 12th and 13th
    (tick(11) + tick(12)) / 100.0
}

fn quantile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let i = ((sorted.len() - 1) as f64 * q).round() as usize;
    sorted[i]
}

/// Runs a live session in this process (the same code as `serve`) and measures its pacing: lag of
/// each frame behind the instant it was due, quanta per frame, CPU of the process, bytes per simulated
/// minute and achieved speed.
///
/// # Errors
/// Fails if the session cannot be started.
pub fn pace(args: &PaceArgs) -> Result<Value> {
    let settings = Settings::load(args.data.as_deref())?;
    let presets = crate::settings::Presets::detect(&settings);
    let req = SessionRequest {
        preset: Some(args.preset.clone()),
        seed: args.seed,
        duration_s: args.duration,
        warmup_s: Some(args.warmup),
        speed: Some(args.speed),
        ..SessionRequest::default()
    };
    let id = format!("s-pace-{}", std::process::id());
    let desc = presets.resolve(&req, &id)?;
    // a name nobody can guess, created here and not before: a directory planted in the shared
    // temporary directory (or a link with that name) makes the run fail instead of writing through it
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.subsec_nanos());
    let dir = std::env::temp_dir().join(format!("marketlab-pace-{}-{nanos:08x}", std::process::id()));
    std::fs::create_dir(&dir).with_context(|| format!("creating {}", dir.display()))?;
    let opts = Options {
        engine: EngineConfig::default(),
        hub: HubOptions::default(),
        speed: args.speed,
        start_paused: false,
        dir: dir.clone(),
        fault_at_q: None,
        keep_pace_stats: true,
    };
    let deps = BuildDeps {
        tape_cache: Some(Arc::new(TapeCache::new())),
        ..BuildDeps::default()
    };
    let s = Session::start(desc, deps, opts)?;
    // a subscriber drains the stream as a client would
    let mut rx = s.hub().receiver();
    let drain = std::thread::spawn(move || {
        let mut n = 0u64;
        while let Ok(m) = rx.blocking_recv() {
            n += m.bytes.len() as u64;
        }
        n
    });
    while s.info().state == State::WarmingUp || s.info().state == State::Building {
        std::thread::sleep(Duration::from_millis(20));
    }
    let st0 = s.hub().stats();
    let (cpu0, wall0, sim0, bytes0, lags0) = (
        cpu_s(),
        Instant::now(),
        s.info().now_ns,
        st0.bytes,
        s.pace_stats().lags_ms.len(),
    );
    while wall0.elapsed().as_secs_f64() < args.seconds && s.info().state == State::Running {
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = s.call(Op::Pause);
    let st1 = s.hub().stats();
    let (cpu1, wall1, sim1, bytes1) = (cpu_s(), wall0.elapsed().as_secs_f64(), s.info().now_ns, st1.bytes);
    let pace = s.pace_stats();
    s.close();
    // the receiver ends when the last owner of the hub is gone
    drop(s);
    let _ = drain.join();
    let _ = std::fs::remove_dir_all(&dir);
    let mut lags: Vec<f64> = pace.lags_ms[lags0..].to_vec();
    lags.sort_by(f64::total_cmp);
    let quanta = &pace.quanta[lags0..];
    let sim_s = (sim1 - sim0) as f64 / SECOND_NS as f64;
    Ok(serde_json::json!({
        "preset": args.preset, "speed": args.speed, "wall_s": wall1, "simulated_s": sim_s,
        "achieved_speed": sim_s / wall1,
        "frames": lags.len(),
        "quanta_per_frame_mean": if quanta.is_empty() { 0.0 } else { quanta.iter().map(|&q| f64::from(q)).sum::<f64>() / quanta.len() as f64 },
        "lag_ms": {"p50": quantile(&lags, 0.5), "p95": quantile(&lags, 0.95), "p99": quantile(&lags, 0.99),
                   "max": lags.last().copied().unwrap_or(f64::NAN), "min": lags.first().copied().unwrap_or(f64::NAN)},
        "cpu_cores": (cpu1 - cpu0) / wall1,
        "bytes_per_sim_minute": (bytes1 - bytes0) as f64 / sim_s.max(1e-9) * 60.0,
        "frames_per_sim_minute": (st1.frames - st0.frames) as f64 / sim_s.max(1e-9) * 60.0,
        "recorded_bytes_per_sim_minute": (st1.recorded_bytes - st0.recorded_bytes) as f64 / sim_s.max(1e-9) * 60.0,
    }))
}

/// Options of `convert-real`.
#[derive(Args, Debug)]
pub struct ConvertRealArgs {
    /// Window token, as `20260921T12Z` (one of the 180 windows of the study; never one from 8 November 2026).
    #[arg(long)]
    pub window: String,
    /// Start of the span inside the window (`600s`, `10m`; default the start of the window).
    #[arg(long)]
    pub from: Option<String>,
    /// End of the span (default the end of the window).
    #[arg(long)]
    pub to: Option<String>,
    /// Depth of the book: `full`, or `band:<bp>` (the levels within that many basis points of the touch).
    #[arg(long, default_value = "band:25")]
    pub depth: String,
    /// Settings file (the directory of the tapes and the data roots of the guard).
    #[arg(long)]
    pub data: Option<PathBuf>,
    /// Output recording; without it the span is converted and measured but nothing is written.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

/// `full` or `band:<bp>`.
///
/// # Errors
/// Fails for any other text.
pub fn parse_depth(text: &str) -> Result<crate::realtape::Depth> {
    use crate::realtape::Depth;
    if text == "full" {
        return Ok(Depth::Full);
    }
    let bp: f64 = text
        .strip_prefix("band:")
        .and_then(|b| b.parse().ok())
        .with_context(|| format!("{text:?} is not a depth: `full` or `band:<bp>`"))?;
    ensure!(bp.is_finite() && bp > 0.0, "the band must be positive");
    Ok(Depth::Band { bp })
}

/// Peak resident memory of this process, in MiB (`VmHWM` of `/proc/self/status`).
pub fn peak_rss_mib() -> f64 {
    std::fs::read_to_string("/proc/self/status")
        .unwrap_or_default()
        .lines()
        .find_map(|l| l.strip_prefix("VmHWM:"))
        .and_then(|v| v.trim().trim_end_matches("kB").trim().parse::<f64>().ok())
        .map_or(0.0, |kb| kb / 1024.0)
}

/// Converts a span of a real tape into a recording (or only measures the conversion). Everything goes
/// through the seal guard first.
///
/// # Errors
/// Fails if the window or the tape is refused, the span is not inside the window, or the conversion fails.
pub fn convert_real(args: &ConvertRealArgs) -> Result<Value> {
    use crate::realtape::{self, ConvertOptions, RealTapes};
    let settings = Settings::load(args.data.as_deref())?;
    let tapes = RealTapes::new(&settings.real_tapes_dir, settings.guard());
    let began = Instant::now();
    let tape = tapes.open(&args.window)?;
    let window_s = (tape.meta.n_steps as i64 * realtape::STEP_NS) as f64 / 1e9;
    let secs = |t: &Option<String>, default: f64| -> Result<f64> {
        t.as_deref()
            .map(|s| if s.trim() == "0" { Ok(0) } else { parse_duration(s) })
            .transpose()
            .map(|v| v.map_or(default, |ns| ns as f64 / 1e9))
    };
    let mut opts = ConvertOptions::span(secs(&args.from, 0.0)?, secs(&args.to, window_s)?)?;
    opts.depth = parse_depth(&args.depth)?;
    let (stats, bytes, frames_bytes) = match &args.out {
        Some(out) => {
            let name = out
                .file_name()
                .map_or_else(|| "real".into(), |s| s.to_string_lossy().into_owned());
            let part = out.with_file_name(format!(".{name}.part"));
            let (_, stats, size) = realtape::convert_to_file(&tape, &opts, out, &part)?;
            (stats, size, None)
        }
        None => {
            let mut raw = 0u64;
            let (_, stats) = realtape::convert(&tape, &opts, &mut |f| {
                raw += wire::encode_frame(&f)?.len() as u64;
                Ok(())
            })?;
            (stats, 0, Some(raw))
        }
    };
    let wall = began.elapsed().as_secs_f64();
    let span_s = (opts.to_q - opts.from_q) as f64 / 10.0;
    Ok(serde_json::json!({
        "window": tape.token, "from_s": opts.from_q as f64 / 10.0, "to_s": opts.to_q as f64 / 10.0,
        "depth": args.depth, "out": args.out.as_ref().map(|p| p.display().to_string()),
        "bytes": bytes, "bytes_per_minute": bytes as f64 / span_s * 60.0,
        "uncompressed_frame_bytes": frames_bytes,
        "wall_s": wall, "peak_rss_mib": peak_rss_mib(),
        "quanta": stats.quanta, "rows_read": stats.rows_read, "rows_sent": stats.rows_sent,
        "key_frames": stats.key_frames, "key_rows": stats.key_rows, "recentres": stats.recentres,
        "max_book_levels": stats.max_book_levels, "mean_sent_levels": stats.mean_sent_levels,
        "max_sent_levels": stats.max_sent_levels, "trades": stats.trades, "prints": stats.prints,
        "band_ticks": stats.band_ticks, "recentre_ticks": stats.recentre_ticks,
        "l1_mismatches": stats.l1_mismatches,
    }))
}

/// Options of `check-real`.
#[derive(Args, Debug)]
pub struct CheckRealArgs {
    /// Window tokens (default: every window of the study whose tape exists).
    #[arg(long = "window")]
    pub windows: Vec<String>,
    /// Settings file.
    #[arg(long)]
    pub data: Option<PathBuf>,
}

/// The self-test of the tapes: the touch rebuilt from the book rows equals `l1` at every step
/// ([`crate::realtape::check_l1`]). Returns one row per window and whether all of them passed.
///
/// # Errors
/// Fails if a tape is refused by the guard or cannot be read.
pub fn check_real(args: &CheckRealArgs) -> Result<(Value, bool)> {
    use crate::realtape::{self, RealTapes};
    let settings = Settings::load(args.data.as_deref())?;
    let tapes = RealTapes::new(&settings.real_tapes_dir, settings.guard());
    let tokens: Vec<String> = if args.windows.is_empty() {
        crate::windows::WINDOWS
            .iter()
            .map(|w| w.0.to_string())
            .filter(|t| tapes.path_of(t).is_ok())
            .collect()
    } else {
        args.windows.clone()
    };
    let mut rows = Vec::new();
    let mut ok = true;
    for t in &tokens {
        let began = Instant::now();
        let tape = tapes.open(t)?;
        let c = realtape::check_l1(&tape)?;
        ok &= c.mismatches == 0;
        rows.push(serde_json::json!({
            "window": t, "steps": c.steps, "rows": c.rows, "mismatches": c.mismatches,
            "first": c.first.map(|(k, got, want)| serde_json::json!({"step": k, "rebuilt": got, "tape": want})),
            "max_levels": c.max_levels, "wall_s": began.elapsed().as_secs_f64(),
        }));
    }
    Ok((
        serde_json::json!({"windows": rows.len(), "all_match": ok, "rows": rows, "peak_rss_mib": peak_rss_mib()}),
        ok,
    ))
}

/// Options of `export-static`.
#[derive(Args, Debug)]
pub struct ExportStaticArgs {
    /// Directory to write the site into (new or empty).
    #[arg(long)]
    pub out: PathBuf,
    /// Recordings of the library to include, by name, separated by commas.
    #[arg(long, value_delimiter = ',', conflicts_with = "all")]
    pub recordings: Vec<String>,
    /// Include every readable recording of the library.
    #[arg(long)]
    pub all: bool,
    /// The compiled front end (default: `web/dist` of the workspace).
    #[arg(long)]
    pub web: Option<PathBuf>,
    /// Settings file (the library directory).
    #[arg(long)]
    pub data: Option<PathBuf>,
}

/// Writes the static site ([`crate::export::export_static`]). Nothing is published: only `--out` is written.
///
/// # Errors
/// See [`crate::export::export_static`].
pub fn export_static(args: &ExportStaticArgs) -> Result<Value> {
    use crate::export::{self, Selection};
    let settings = Settings::load(args.data.as_deref())?;
    let presets = crate::settings::Presets::detect(&settings);
    let lib = crate::library::Library::new(&settings.library_dir);
    let web = args
        .web
        .clone()
        .unwrap_or_else(|| export::default_web(&settings.repo_root));
    let selection = if args.all {
        Selection::All
    } else if args.recordings.is_empty() {
        Selection::None
    } else {
        Selection::Names(args.recordings.clone())
    };
    export::export_static(&lib, Some(&presets), &web, &args.out, &selection)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_parse() {
        assert_eq!(parse_duration("2s").unwrap(), 2 * SECOND_NS);
        assert_eq!(parse_duration("10m").unwrap(), 600 * SECOND_NS);
        assert_eq!(parse_duration("1h").unwrap(), 3600 * SECOND_NS);
        assert_eq!(parse_duration("30").unwrap(), 30 * SECOND_NS);
        assert_eq!(parse_duration("1.5s").unwrap(), 1_500_000_000);
        assert!(parse_duration("0s").is_err());
        assert!(parse_duration("3d").is_err());
    }
}
