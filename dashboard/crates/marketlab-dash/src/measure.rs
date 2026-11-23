//! `marketlab-dash measure`: the measurements the design of the terminal depends on.
//!
//! Sections (all on one world: the reference model on the synthetic perpetual, or the 600 s window of
//! real data when its inputs are present):
//!
//! * `build`: wall time of building a world, the first time in the process and again with warm caches;
//! * `speed`: events per second and multiple of real time of the official command line and of the
//!   world with no observer, with the observer, with probes, and with the book sampled every quantum;
//! * `flow`: sizes of the book and of the flow per quantum, order messages by group, measured
//!   latencies, and the volume of the feed in bytes per simulated minute;
//! * `fork`: time and memory of cloning the world at an instant.

use anyhow::{bail, Context, Result};
use clap::{Args, ValueEnum};
use marketlab_core::kernel::CallKind;
use marketlab_core::types::Side;
use marketlab_live::reference::{self, RealWindowPaths};
use marketlab_live::tap::{call_kind_index, CALL_KINDS};
use marketlab_live::{merge_deltas, BuildDeps, LatencyHist, ProbeMode, TapMode, TapeCache, World, WorldSpec};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Instant;

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000_000_000;

/// The world the measurements run on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
enum Target {
    /// The reference model on the bundled synthetic perpetual.
    Synthetic,
    /// The research 1.0 configuration of 26 September 2026, 00 UTC, on real perpetual data.
    Real,
}

/// One block of measurements.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
enum Section {
    Build,
    Speed,
    Flow,
    Fork,
}

/// Options of `measure`.
#[derive(Args)]
pub struct MeasureArgs {
    /// The world to measure.
    #[arg(long, value_enum, default_value = "synthetic")]
    target: Target,
    /// Simulated seconds of each run.
    #[arg(long, default_value_t = 600)]
    seconds: i64,
    /// Seed (default: 1 for the synthetic world, 101 for the real window).
    #[arg(long)]
    seed: Option<u64>,
    /// Sections to run, comma separated (default: all). `build` always runs first, so that its first
    /// build is the first of the process.
    #[arg(long, value_enum, value_delimiter = ',')]
    only: Vec<Section>,
    /// Repetitions of each speed run (the minimum and the median wall time are reported).
    #[arg(long, default_value_t = 3)]
    repeat: usize,
    /// The official `marketlab` binary to compare with (default: the one next to this binary).
    #[arg(long)]
    official_bin: Option<PathBuf>,
    /// Instant of the `fork` section, in simulated seconds. One instant per process, so that the
    /// memory reading is not blurred by memory freed by an earlier fork.
    #[arg(long, default_value_t = 60)]
    fork_at: i64,
}

// ---- helpers --------------------------------------------------------------------------------------

/// `(VmRSS, VmHWM)` of this process in kB, from `/proc/self/status`.
fn rss_kb() -> (u64, u64) {
    let text = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let field = |name: &str| {
        text.lines()
            .find_map(|l| l.strip_prefix(name))
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0)
    };
    (field("VmRSS:"), field("VmHWM:"))
}

/// Seconds this thread has spent on a CPU so far (`/proc/thread-self/schedstat`; 0 when unavailable).
/// Unlike the wall clock it does not grow while the thread waits for a busy machine.
fn thread_cpu_s() -> f64 {
    std::fs::read_to_string("/proc/thread-self/schedstat")
        .ok()
        .and_then(|t| t.split_whitespace().next()?.parse::<u64>().ok())
        .map_or(0.0, |ns| ns as f64 / 1e9)
}

fn mb(kb: u64) -> f64 {
    kb as f64 / 1024.0
}

/// Mean, 95th percentile and maximum of a series.
#[derive(Clone, Copy, Debug, Default)]
struct Summary {
    mean: f64,
    p50: f64,
    p95: f64,
    max: f64,
}

fn summarize(values: &[f64]) -> Summary {
    if values.is_empty() {
        return Summary::default();
    }
    let mut v = values.to_vec();
    v.sort_by(f64::total_cmp);
    let at = |q: f64| v[((q * v.len() as f64).ceil() as usize).clamp(1, v.len()) - 1];
    Summary {
        mean: v.iter().sum::<f64>() / v.len() as f64,
        p50: at(0.5),
        p95: at(0.95),
        max: v[v.len() - 1],
    }
}

fn row(label: &str, s: Summary) {
    println!(
        "  {label:<44} {:>10.1} {:>10.1} {:>10.1} {:>10.1}",
        s.mean, s.p50, s.p95, s.max
    );
}

fn series_header(what: &str) {
    println!("  {what:<44} {:>10} {:>10} {:>10} {:>10}", "mean", "p50", "p95", "max");
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

fn min(values: &[f64]) -> f64 {
    values.iter().copied().fold(f64::INFINITY, f64::min)
}

/// What a target needs: the specification of its world and how to run the official binary on it.
struct TargetWorld {
    spec: WorldSpec,
    label: String,
    /// Working directory of the official binary (its configuration paths are relative to it).
    official_cwd: PathBuf,
    /// Configuration path handed to the official binary.
    official_config: PathBuf,
    /// Replay directory handed to the official binary.
    official_replay_dir: PathBuf,
    /// Sidecar text the official binary must be pointed at through `$MARKETLAB_EXT` (`None` = the
    /// sidecar next to the configuration is picked up by the binary itself).
    official_sidecar_text: Option<String>,
}

fn target_world(repo_root: &Path, args: &MeasureArgs) -> Result<TargetWorld> {
    if args.seconds <= 0 {
        bail!("--seconds must be positive");
    }
    match args.target {
        Target::Synthetic => {
            let mut spec = reference::synthetic_2s(repo_root).spec;
            spec.seed = args.seed.unwrap_or(1);
            spec.duration_ns = args.seconds * SECOND;
            Ok(TargetWorld {
                label: format!(
                    "reference model, synthetic perpetual, {} s, seed {}",
                    args.seconds, spec.seed
                ),
                official_cwd: repo_root.to_path_buf(),
                official_config: spec.base_config.clone(),
                official_replay_dir: PathBuf::from("data/synthetic-perp"),
                official_sidecar_text: None,
                spec,
            })
        }
        Target::Real => {
            let paths = RealWindowPaths::from_env();
            if let Some(missing) = paths.missing() {
                bail!("the real window cannot be measured here: {missing}");
            }
            let mut spec = reference::real_600s(&paths).spec;
            spec.seed = args.seed.unwrap_or(101);
            spec.duration_ns = args.seconds * SECOND;
            let sidecar = paths.sidecar();
            let text = std::fs::read_to_string(&sidecar).with_context(|| format!("read {}", sidecar.display()))?;
            Ok(TargetWorld {
                label: format!(
                    "research 1.0 configuration, real perpetual, window 2026-09-26T00Z, {} s, seed {}",
                    args.seconds, spec.seed
                ),
                official_cwd: paths.base_dir.clone(),
                official_config: paths.config.clone(),
                official_replay_dir: paths.replay_dir.clone(),
                official_sidecar_text: Some(marketlab_live::config::rename_schema_alias(&text).unwrap_or(text)),
                spec,
            })
        }
    }
}

fn live_deps() -> BuildDeps {
    BuildDeps {
        tap: TapMode::Full,
        ..BuildDeps::default()
    }
}

fn with_probes(spec: &WorldSpec) -> WorldSpec {
    let mut s = spec.clone();
    s.probe = ProbeMode::On;
    s
}

// ---- build ----------------------------------------------------------------------------------------

fn section_build(target: &TargetWorld) -> Result<()> {
    println!("## Build time of a world (probes on, full observer)");
    let spec = with_probes(&target.spec);
    let timed = |deps: &BuildDeps| -> Result<(f64, f64)> {
        let began = Instant::now();
        let world = World::build(&spec, deps)?;
        Ok((began.elapsed().as_secs_f64(), world.meta().tape_load_s))
    };
    let (rss_before, _) = rss_kb();
    let (cold, cold_tape) = timed(&live_deps())?;
    println!("  first build of the process          {cold:>7.3} s   (perpetual tape {cold_tape:.3} s)");
    let mut warm: Vec<(f64, f64)> = Vec::new();
    for _ in 0..3 {
        warm.push(timed(&live_deps())?);
    }
    let (w, wt) = warm
        .iter()
        .copied()
        .fold((f64::INFINITY, 0.0), |a, b| if b.0 < a.0 { b } else { a });
    println!("  again, same process (best of 3)     {w:>7.3} s   (perpetual tape {wt:.3} s)");
    let cached = BuildDeps {
        tape_cache: Some(Arc::new(TapeCache::new())),
        ..live_deps()
    };
    timed(&cached)?; // fills the cache
    let mut hot: Vec<(f64, f64)> = Vec::new();
    for _ in 0..3 {
        hot.push(timed(&cached)?);
    }
    let (h, ht) = hot
        .iter()
        .copied()
        .fold((f64::INFINITY, 0.0), |a, b| if b.0 < a.0 { b } else { a });
    println!("  again, with the tape cache (best of 3) {h:>4.3} s   (perpetual tape {ht:.6} s)");
    let world = World::build(&spec, &cached)?;
    let (rss_after, _) = rss_kb();
    println!(
        "  resident memory: {:.0} MB before the first build, {:.0} MB with one world at t = 0 ({} agents)",
        mb(rss_before),
        mb(rss_after),
        world.meta().n_agents
    );
    println!();
    Ok(())
}

// ---- speed ----------------------------------------------------------------------------------------

struct OfficialRun {
    process_wall_s: f64,
    speed_factor: f64,
    events: u64,
    log_hash: String,
    economic_hash: String,
}

fn run_official(bin: &Path, target: &TargetWorld) -> Result<OfficialRun> {
    let scratch = std::env::temp_dir().join(format!("marketlab-dash-measure-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&scratch);
    std::fs::create_dir_all(&scratch)?;
    let outcome = (|| -> Result<OfficialRun> {
        let mut cmd = Command::new(bin);
        cmd.current_dir(&target.official_cwd)
            .env_remove("MARKETLAB_EXT")
            .env_remove("MARKETLAB_REPLAY_DIR")
            .args(["sim", "run", "--config"])
            .arg(&target.official_config)
            .arg("--replay-dir")
            .arg(&target.official_replay_dir)
            .arg("--duration")
            .arg(format!("{}s", target.spec.duration_ns / SECOND))
            .arg("--seed")
            .arg(target.spec.seed.to_string())
            .args(["--event-log", "hash-only", "--out"])
            .arg(scratch.join("runs"));
        if let Some(text) = &target.official_sidecar_text {
            let sidecar = scratch.join("sidecar.ext.yaml");
            std::fs::write(&sidecar, text)?;
            cmd.env("MARKETLAB_EXT", &sidecar);
        }
        let began = Instant::now();
        let out = cmd.output().with_context(|| format!("run {}", bin.display()))?;
        let process_wall_s = began.elapsed().as_secs_f64();
        if !out.status.success() {
            bail!(
                "{} failed: {}",
                bin.display(),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        let run_dir = std::fs::read_dir(scratch.join("runs"))?
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .find(|p| p.join("manifest.json").is_file())
            .context("the official run left no manifest")?;
        let m: serde_json::Value = serde_json::from_slice(&std::fs::read(run_dir.join("manifest.json"))?)?;
        Ok(OfficialRun {
            process_wall_s,
            speed_factor: m["speed_factor"].as_f64().unwrap_or(0.0),
            events: m["event_count"].as_u64().unwrap_or(0),
            log_hash: m["log_hash"].as_str().unwrap_or_default().to_string(),
            economic_hash: m["economic_hash"].as_str().unwrap_or_default().to_string(),
        })
    })();
    let _ = std::fs::remove_dir_all(&scratch);
    outcome
}

/// Outcome of one timed run of a world to its horizon.
struct TimedRun {
    /// Wall seconds of the stepping loop alone (the build is not included).
    wall_s: f64,
    /// Seconds of CPU the loop used.
    cpu_s: f64,
    events: u64,
    log_hash: String,
}

/// One timed run of a world to its horizon.
fn timed_run(spec: &WorldSpec, deps: &BuildDeps, quantum_ns: Option<i64>, sample_book: bool) -> Result<TimedRun> {
    let mut world = World::build(spec, deps)?;
    let mut sampled_levels = 0usize;
    let cpu0 = thread_cpu_s();
    let began = Instant::now();
    match quantum_ns {
        None => {
            world.step_until(spec.duration_ns);
        }
        Some(q) => {
            while !world.finished() {
                world.step_until(world.now() + q);
                let batch = world.drain();
                std::hint::black_box(&batch);
                if sample_book {
                    let book = world.book();
                    let (bids, asks) = (book.bid_levels(), book.ask_levels());
                    sampled_levels += bids.len() + asks.len();
                    std::hint::black_box((&bids, &asks));
                }
            }
        }
    }
    let wall_s = began.elapsed().as_secs_f64();
    let cpu_s = thread_cpu_s() - cpu0;
    std::hint::black_box(sampled_levels);
    Ok(TimedRun {
        wall_s,
        cpu_s,
        events: world.event_count(),
        log_hash: world.log_hash(),
    })
}

fn section_speed(target: &TargetWorld, args: &MeasureArgs) -> Result<()> {
    let sim_s = target.spec.duration_ns as f64 / 1e9;
    let repeat = args.repeat.max(1);
    println!("## Speed ({repeat} interleaved rounds; time of the run loop, build excluded)");
    println!("  wall: minimum and median over the runs; events/s and x real from the minimum wall time;");
    println!("  cpu: minimum CPU seconds of the loop (not measured for the official binary, a child process)");
    println!(
        "  {:<54} {:>8} {:>8} {:>8} {:>11} {:>8}",
        "variant", "wall min", "wall med", "cpu min", "events/s", "x real"
    );
    let line = |label: &str, walls: &mut [f64], cpus: &[f64], events: u64| {
        let (lo, med) = (min(walls), median(walls));
        let cpu = if cpus.is_empty() {
            "-".to_string()
        } else {
            format!("{:.2}", min(cpus))
        };
        println!(
            "  {label:<54} {lo:>8.2} {med:>8.2} {cpu:>8} {:>11.0} {:>8.1}",
            events as f64 / lo,
            sim_s / lo
        );
    };

    let official_bin = args.official_bin.clone().or_else(|| {
        let sibling = std::env::current_exe().ok()?.parent()?.join("marketlab");
        sibling.is_file().then_some(sibling)
    });

    // the world, from bare to fully observed
    let off = BuildDeps {
        tap: TapMode::Off,
        ..BuildDeps::default()
    };
    let hashes = BuildDeps {
        tap: TapMode::Hashes,
        ..BuildDeps::default()
    };
    let full = live_deps();
    let probed = with_probes(&target.spec);
    let variants: [(&str, &WorldSpec, &BuildDeps, Option<i64>, bool); 9] = [
        ("world, no observer, one step", &target.spec, &off, None, false),
        (
            "world, no observer, 100 ms steps",
            &target.spec,
            &off,
            Some(100 * MS),
            false,
        ),
        (
            "world, trade tape only (hashes), 100 ms steps",
            &target.spec,
            &hashes,
            Some(100 * MS),
            false,
        ),
        (
            "world, full observer drained every 100 ms",
            &target.spec,
            &full,
            Some(100 * MS),
            false,
        ),
        (
            "world, probes, no observer, 100 ms steps",
            &probed,
            &off,
            Some(100 * MS),
            false,
        ),
        (
            "world, full observer + probes, 100 ms steps",
            &probed,
            &full,
            Some(100 * MS),
            false,
        ),
        (
            "  + bid_levels/ask_levels every 100 ms",
            &probed,
            &full,
            Some(100 * MS),
            true,
        ),
        (
            "  + bid_levels/ask_levels every 50 ms",
            &probed,
            &full,
            Some(50 * MS),
            true,
        ),
        (
            "  + bid_levels/ask_levels every 20 ms",
            &probed,
            &full,
            Some(20 * MS),
            true,
        ),
    ];
    // The runs are interleaved: each round runs the official binary and then every variant once, so
    // that a busy spell of the machine hits all of them alike.
    let mut official: Option<OfficialRun> = None;
    let (mut official_loops, mut official_walls) = (Vec::new(), Vec::new());
    let mut walls = vec![Vec::new(); variants.len()];
    let mut cpus = vec![Vec::new(); variants.len()];
    let mut log_hashes: Vec<String> = Vec::new();
    let mut events_seen = 0;
    for _ in 0..repeat {
        if let Some(bin) = &official_bin {
            let run = run_official(bin, target)?;
            official_loops.push(sim_s / run.speed_factor);
            official_walls.push(run.process_wall_s);
            official = Some(run);
        }
        for (i, (_, spec, deps, quantum, sample)) in variants.iter().enumerate() {
            let run = timed_run(spec, deps, *quantum, *sample)?;
            walls[i].push(run.wall_s);
            cpus[i].push(run.cpu_s);
            events_seen = run.events;
            log_hashes.push(run.log_hash);
        }
    }
    match &official {
        None => println!(
            "  official command line: not measured (no `marketlab` binary next to this one; use --official-bin)"
        ),
        Some(o) => {
            line(
                "official `marketlab sim run --event-log hash-only`",
                &mut official_loops,
                &[],
                o.events,
            );
            println!(
                "  {:<54} {:>8.2} {:>8.2}   (whole process: start-up, build, run, outputs)",
                "  the same runs, whole process",
                min(&official_walls),
                median(&mut official_walls)
            );
        }
    }
    for (i, (label, ..)) in variants.iter().enumerate() {
        line(label, &mut walls[i], &cpus[i], events_seen);
    }
    let first = log_hashes[0].clone();
    let consistent = log_hashes.iter().all(|h| *h == first);
    println!(
        "  every world variant ended with the same log_hash: {}",
        if consistent { "yes" } else { "NO" }
    );
    println!("  log_hash {first}, {events_seen} events");
    if let Some(o) = &official {
        println!(
            "  official run: log_hash {}, economic_hash {}, {} events -> log_hash {}",
            o.log_hash,
            o.economic_hash,
            o.events,
            if o.log_hash == first && o.events == events_seen {
                "equal to the world's"
            } else {
                "DIFFERENT from the world's"
            }
        );
    }
    println!();
    if !consistent || official.is_some_and(|o| o.log_hash != first) {
        bail!("the speed runs did not all produce the same event log");
    }
    Ok(())
}

// ---- flow -----------------------------------------------------------------------------------------

/// Bytes of one row of each event table of the feed protocol (`protocol/mlf1.md`, section 2.2): the
/// numeric arrays travel as little-endian binary columns.
mod wire {
    /// `book`: `k_u16`, `s_i8`, `p_i32`, `q_f64`.
    pub const LEVEL_UPDATE: u64 = 2 + 1 + 4 + 8;
    /// `tr`: `ts_f64`, `p_i32`, `q_f64`, `a_i8`, `tg_u8`, `mg_u8`, `pb_i32`, `pa_i32`, `fl_u8`.
    pub const TRADE: u64 = 8 + 4 + 8 + 1 + 1 + 1 + 4 + 4 + 1;
    /// `ref`: `ts_f64`, `p_i32`, `s_i8`.
    pub const REF_PRINT: u64 = 8 + 4 + 1;
    /// `flow`: `k_u16`, `g_u8`, `kind_u8`, `c_u32`.
    pub const FLOW_CELL: u64 = 2 + 1 + 1 + 4;
    /// `l1`: `bb_i32`, `bq_f64`, `ba_i32`, `aq_f64`, one row per quantum.
    pub const L1: u64 = 4 + 8 + 4 + 8;
    /// A full-book level of a key frame: `s_i8`, `p_i32`, `q_f64` (plus `k_u16`).
    pub const KEYFRAME_LEVEL: u64 = 2 + 1 + 4 + 8;
    /// Map headers, keys and binary headers of one frame with every table present (the key strings of
    /// section 2.2 and 26 column headers of 2 to 3 bytes).
    pub const FRAME_OVERHEAD: u64 = 250;
    /// Simulated seconds between key frames.
    pub const KEYFRAME_EVERY_S: f64 = 5.0;
}

fn section_flow(target: &TargetWorld) -> Result<()> {
    const BASE: i64 = 10 * MS;
    const QUANTA: [i64; 3] = [20 * MS, 50 * MS, 100 * MS];
    let spec = with_probes(&target.spec);
    let mut world = World::build(&spec, &live_deps())?;
    let meta = world.meta().clone();
    let n_groups = meta.groups.len();
    let sim_s = spec.duration_ns as f64 / 1e9;

    // per 100 ms quantum
    let (mut bid_levels, mut ask_levels, mut resting) = (Vec::new(), Vec::new(), Vec::new());
    let (mut queue_bid, mut queue_ask, mut spread) = (Vec::new(), Vec::new(), Vec::new());
    let (mut touch_qty_bid, mut touch_qty_ask) = (Vec::new(), Vec::new());
    let mut raw_per_100 = Vec::new();
    let mut flow_cells_per_100 = Vec::new();
    let mut frame_bytes_100 = Vec::new();
    // merged level updates per quantum, for each quantum size
    let mut touched: [HashSet<(Side, i64)>; 3] = Default::default();
    let mut merged: [Vec<f64>; 3] = Default::default();
    // per second
    let (mut trades_per_s, mut prints_per_s) = (Vec::new(), Vec::new());
    let (mut trades_in_s, mut prints_in_s) = (0u64, 0u64);
    // totals
    let mut group_flow = vec![[0u64; CALL_KINDS]; n_groups];
    let mut other_flow = [0u64; CALL_KINDS];
    let mut group_rejects = vec![0u64; n_groups];
    let (mut raw_in_100, mut trades_in_100, mut prints_in_100) = (0u64, 0u64, 0u64);
    let mut cells_in_100: HashSet<(usize, usize)> = HashSet::new();
    let (mut total_raw, mut total_trades, mut total_prints) = (0u64, 0u64, 0u64);
    let mut merge_check = 0u64;
    // wall time of the book reads done at every 100 ms boundary
    let (mut sample_ns, mut queue_ns, mut samples) = (0u64, 0u64, 0u64);

    while !world.finished() {
        let now = world.step_until(world.now() + BASE);
        let batch = world.drain();
        total_raw += batch.deltas.len() as u64;
        total_trades += batch.trades.len() as u64;
        total_prints += batch.prints.len() as u64;
        raw_in_100 += batch.deltas.len() as u64;
        trades_in_100 += batch.trades.len() as u64;
        prints_in_100 += batch.prints.len() as u64;
        trades_in_s += batch.trades.len() as u64;
        prints_in_s += batch.prints.len() as u64;
        merge_check += merge_deltas(&batch.deltas).len() as u64;
        for d in &batch.deltas {
            for set in &mut touched {
                set.insert((d.side, d.price));
            }
        }
        for (id, counts) in batch.flow.by_agent.iter().enumerate() {
            let Some(&g) = meta.group_of_agent.get(id) else {
                continue;
            };
            for k in 0..CALL_KINDS {
                if counts[k] > 0 {
                    group_flow[g][k] += counts[k];
                    cells_in_100.insert((g, k));
                }
            }
        }
        for (total, n) in other_flow.iter_mut().zip(batch.flow.other) {
            *total += n;
        }
        for r in &batch.rejections {
            if let Some(&g) = usize::try_from(r.agent).ok().and_then(|i| meta.group_of_agent.get(i)) {
                group_rejects[g] += 1;
                cells_in_100.insert((g, CALL_KINDS));
            }
        }
        for (i, q) in QUANTA.iter().enumerate() {
            if now % q == 0 {
                merged[i].push(touched[i].len() as f64);
                touched[i].clear();
            }
        }
        if now % (100 * MS) == 0 {
            let book = world.book();
            let began = Instant::now();
            let levels = (book.bid_levels(), book.ask_levels());
            sample_ns += began.elapsed().as_nanos() as u64;
            samples += 1;
            std::hint::black_box(&levels);
            let (nb, na) = (book.n_levels(Side::Buy), book.n_levels(Side::Sell));
            bid_levels.push(nb as f64);
            ask_levels.push(na as f64);
            resting.push(book.n_resting() as f64);
            if let (Some(b), Some(a)) = (book.best_bid(), book.best_ask()) {
                let began = Instant::now();
                let queues = (book.level_orders(Side::Buy, b), book.level_orders(Side::Sell, a));
                queue_ns += began.elapsed().as_nanos() as u64;
                queue_bid.push(queues.0.len() as f64);
                queue_ask.push(queues.1.len() as f64);
                touch_qty_bid.push(book.level_quantity(Side::Buy, b) as f64);
                touch_qty_ask.push(book.level_quantity(Side::Sell, a) as f64);
                spread.push((a - b) as f64);
            }
            raw_per_100.push(raw_in_100 as f64);
            flow_cells_per_100.push(cells_in_100.len() as f64);
            let merged_100 = *merged[2].last().unwrap_or(&0.0) as u64;
            frame_bytes_100.push(
                (wire::FRAME_OVERHEAD
                    + wire::L1
                    + merged_100 * wire::LEVEL_UPDATE
                    + trades_in_100 * wire::TRADE
                    + prints_in_100 * wire::REF_PRINT
                    + cells_in_100.len() as u64 * wire::FLOW_CELL) as f64,
            );
            (raw_in_100, trades_in_100, prints_in_100) = (0, 0, 0);
            cells_in_100.clear();
        }
        if now % SECOND == 0 {
            trades_per_s.push(trades_in_s as f64);
            prints_per_s.push(prints_in_s as f64);
            (trades_in_s, prints_in_s) = (0, 0);
        }
    }

    println!(
        "## Book and flow ({} events, {:.0} events per simulated second)",
        world.event_count(),
        world.event_count() as f64 / sim_s
    );
    series_header("book, sampled every 100 ms");
    row("distinct bid levels", summarize(&bid_levels));
    row("distinct ask levels", summarize(&ask_levels));
    row("resting orders (n_resting)", summarize(&resting));
    row("orders queued at the best bid", summarize(&queue_bid));
    row("orders queued at the best ask", summarize(&queue_ask));
    row("lots at the best bid", summarize(&touch_qty_bid));
    row("lots at the best ask", summarize(&touch_qty_ask));
    row("spread in ticks", summarize(&spread));
    let per_sample_us = sample_ns as f64 / samples.max(1) as f64 / 1e3;
    println!(
        "  bid_levels() + ask_levels(): {per_sample_us:.2} us per sample on average ({samples} samples), i.e. {:.0} / {:.0} / {:.0} us per simulated second when sampled every 100 / 50 / 20 ms",
        per_sample_us * 10.0,
        per_sample_us * 20.0,
        per_sample_us * 50.0
    );
    println!(
        "  level_orders() of both best levels (owners of the touch queue): {:.2} us per sample on average",
        queue_ns as f64 / samples.max(1) as f64 / 1e3
    );
    series_header("level changes (L2 deltas)");
    row("raw, per 100 ms", summarize(&raw_per_100));
    for (i, q) in QUANTA.iter().enumerate().rev() {
        row(
            &format!("merged by (side, price), per {} ms", q / MS),
            summarize(&merged[i]),
        );
    }
    series_header("per simulated second");
    row("trades", summarize(&trades_per_s));
    row("reference (perpetual) prints", summarize(&prints_per_s));
    println!(
        "  totals: {total_raw} raw level changes ({merge_check} after merging per 10 ms), {total_trades} trades, {total_prints} prints"
    );

    println!("  order messages by group (per simulated second; rejections counted for the requester)");
    println!(
        "  {:<8} {:<24} {:>6} {:>10} {:>10} {:>10} {:>10}",
        "group", "type", "agents", "submit/s", "cancel/s", "amend/s", "reject/s"
    );
    let (ks, kc, ka, kw) = (
        call_kind_index(CallKind::Submit),
        call_kind_index(CallKind::Cancel),
        call_kind_index(CallKind::Amend),
        call_kind_index(CallKind::Withdrawal),
    );
    let mut all = [0u64; CALL_KINDS];
    for (g, info) in meta.groups.iter().enumerate() {
        let f = group_flow[g];
        for k in 0..CALL_KINDS {
            all[k] += f[k];
        }
        println!(
            "  {:<8} {:<24} {:>6} {:>10.2} {:>10.2} {:>10.2} {:>10.2}",
            info.name,
            info.type_name,
            info.count,
            f[ks] as f64 / sim_s,
            f[kc] as f64 / sim_s,
            f[ka] as f64 / sim_s,
            group_rejects[g] as f64 / sim_s
        );
    }
    println!(
        "  {:<8} {:<24} {:>6} {:>10.2} {:>10.2} {:>10.2} {:>10.2}",
        "all",
        "",
        meta.n_agents,
        all[ks] as f64 / sim_s,
        all[kc] as f64 / sim_s,
        all[ka] as f64 / sim_s,
        group_rejects.iter().sum::<u64>() as f64 / sim_s
    );
    if other_flow[kw] > 0 {
        println!("  initial-liquidity withdrawal: {} cancels", other_flow[kw]);
    }
    let orders_per_trade = (all[ks] + all[kc] + all[ka]) as f64 / total_trades.max(1) as f64;
    println!("  order messages per trade: {orders_per_trade:.1}");

    println!("  latencies measured by the probes, by group (ms)");
    println!(
        "  {:<8} {:>12} {:>12} {:>12} {:>12} {:>12} {:>12}",
        "group", "in p50", "in p95", "report p50", "report p95", "market p50", "ref p50"
    );
    for info in &meta.groups {
        let (mut inbound, mut reports, mut market, mut refs) = (
            LatencyHist::default(),
            LatencyHist::default(),
            LatencyHist::default(),
            LatencyHist::default(),
        );
        for id in info.first_agent..info.first_agent + info.count {
            if let Some(s) = world.probe_stats(id) {
                inbound.merge(&s.inbound);
                reports.merge(&s.outbound_reports);
                market.merge(&s.outbound_market);
                refs.merge(&s.outbound_reference);
            }
        }
        let ms = |h: &LatencyHist, q: f64| h.quantile_ns(q).map_or("-".to_string(), |v| format!("{:.3}", v / 1e6));
        println!(
            "  {:<8} {:>12} {:>12} {:>12} {:>12} {:>12} {:>12}",
            info.name,
            ms(&inbound, 0.5),
            ms(&inbound, 0.95),
            ms(&reports, 0.5),
            ms(&reports, 0.95),
            ms(&market, 0.5),
            ms(&refs, 0.5)
        );
    }
    println!();

    // volume of the feed
    let minutes = sim_s / 60.0;
    let levels = summarize(&bid_levels).mean + summarize(&ask_levels).mean;
    println!("## Feed volume (MessagePack with binary columns, `protocol/mlf1.md`; bytes per simulated minute)");
    println!(
        "  {:<52} {:>12} {:>10} {:>14}",
        "table", "rows/min", "bytes/row", "bytes/min"
    );
    let table = |label: &str, rows_per_min: f64, bytes: u64| -> f64 {
        let total = rows_per_min * bytes as f64;
        println!("  {label:<52} {rows_per_min:>12.0} {bytes:>10} {total:>14.0}");
        total
    };
    let mut per_quantum_total = [0f64; 3];
    for (i, q) in QUANTA.iter().enumerate().rev() {
        let rows = merged[i].iter().sum::<f64>() / minutes;
        per_quantum_total[i] = table(
            &format!("book: level updates merged per {} ms", q / MS),
            rows,
            wire::LEVEL_UPDATE,
        );
    }
    table(
        "book: level updates, unmerged (for comparison)",
        total_raw as f64 / minutes,
        wire::LEVEL_UPDATE,
    );
    let trades_b = table("tr: trades (never merged)", total_trades as f64 / minutes, wire::TRADE);
    let prints_b = table("ref: perpetual prints", total_prints as f64 / minutes, wire::REF_PRINT);
    let flow_b = table(
        "flow: (group, kind) cells per 100 ms",
        flow_cells_per_100.iter().sum::<f64>() / minutes,
        wire::FLOW_CELL,
    );
    let keyframes = 60.0 / wire::KEYFRAME_EVERY_S;
    let key_b = table(
        &format!("book key frame every {} s ({levels:.0} levels)", wire::KEYFRAME_EVERY_S),
        keyframes * levels,
        wire::KEYFRAME_LEVEL,
    );
    for (i, q) in QUANTA.iter().enumerate().rev() {
        let frames = 60.0 * SECOND as f64 / *q as f64;
        let fixed = frames * (wire::L1 + wire::FRAME_OVERHEAD) as f64;
        let total = per_quantum_total[i] + trades_b + prints_b + flow_b + key_b + fixed;
        println!(
            "  quantum {:>3} ms: {:>6.0} frames/min, l1 + frame overhead {:>9.0} bytes/min -> total {:>10.0} bytes/min ({:.2} MB per simulated hour)",
            q / MS,
            frames,
            fixed,
            total,
            total * 60.0 / 1e6
        );
    }
    let f = summarize(&frame_bytes_100);
    println!(
        "  bytes of one 100 ms frame (without key frame): mean {:.0}, p50 {:.0}, p95 {:.0}, max {:.0}",
        f.mean, f.p50, f.p95, f.max
    );
    println!(
        "  merged deltas + trades + prints only, 100 ms quantum: {:.0} bytes/min",
        per_quantum_total[2] + trades_b + prints_b
    );
    println!();
    Ok(())
}

// ---- fork -----------------------------------------------------------------------------------------

fn section_fork(target: &TargetWorld, args: &MeasureArgs) -> Result<()> {
    let at_ns = (args.fork_at * SECOND).min(target.spec.duration_ns);
    println!(
        "## Fork at t = {} s (full observer + probes, 100 ms steps)",
        at_ns / SECOND
    );
    let spec = with_probes(&target.spec);
    let (rss_start, _) = rss_kb();
    let mut world = World::build(&spec, &live_deps())?;
    let (rss_built, _) = rss_kb();
    while world.now() < at_ns {
        world.step_until((world.now() + 100 * MS).min(at_ns));
        world.drain();
    }
    let (rss_one, _) = rss_kb();

    // memory first, on the first clone of the process
    let began = Instant::now();
    let twin = world.fork()?;
    let first_fork_ms = began.elapsed().as_secs_f64() * 1e3;
    let (rss_two, _) = rss_kb();
    println!(
        "  resident memory: {:.0} MB at start, {:.0} MB with the world built, {:.0} MB with one world at t = {} s, {:.0} MB with two",
        mb(rss_start),
        mb(rss_built),
        mb(rss_one),
        at_ns / SECOND,
        mb(rss_two)
    );
    println!(
        "  the second world costs {:.1} MB of resident memory; the first World::fork took {first_fork_ms:.2} ms",
        mb(rss_two.saturating_sub(rss_one))
    );
    let book = world.book();
    println!(
        "  state at the fork: {} queued messages, {} resting orders, {} + {} levels, {} events logged, trade spool {} bytes",
        world.kernel().queue().len(),
        book.n_resting(),
        book.n_levels(Side::Buy),
        book.n_levels(Side::Sell),
        world.event_count(),
        world.trade_tape_bytes()
    );
    drop(twin);

    // then time, repeated
    let mut kernel_ms = Vec::new();
    let mut fork_ms = Vec::new();
    for _ in 0..9 {
        let began = Instant::now();
        let k = world.kernel().clone();
        kernel_ms.push(began.elapsed().as_secs_f64() * 1e3);
        drop(k);
        // the probes handed their clones' cells over: a fork collects them, so run one in between
        let began = Instant::now();
        let w = world.fork()?;
        fork_ms.push(began.elapsed().as_secs_f64() * 1e3);
        drop(w);
    }
    println!(
        "  Kernel::clone: min {:.2} ms, median {:.2} ms; World::fork (kernel + observer + probe statistics): min {:.2} ms, median {:.2} ms (9 runs)",
        min(&kernel_ms),
        median(&mut kernel_ms),
        min(&fork_ms),
        median(&mut fork_ms)
    );

    // a fork must not disturb the original: both end with the same log
    let mut twin = world.fork()?;
    twin.step_until(spec.duration_ns);
    world.step_until(spec.duration_ns);
    println!(
        "  both worlds run to the horizon end with the same log_hash: {} ({}, {} events)",
        if twin.log_hash() == world.log_hash() {
            "yes"
        } else {
            "NO"
        },
        world.log_hash(),
        world.event_count()
    );
    let (rss_end, hwm) = rss_kb();
    println!(
        "  resident memory at the end: {:.0} MB (peak {:.0} MB)",
        mb(rss_end),
        mb(hwm)
    );
    println!();
    Ok(())
}

/// Runs the selected sections.
pub fn run(repo_root: &Path, args: &MeasureArgs) -> Result<()> {
    let target = target_world(repo_root, args)?;
    let wants = |s: Section| args.only.is_empty() || args.only.contains(&s);
    println!("# MarketLab live measurements: {}", target.label);
    println!();
    if wants(Section::Build) {
        section_build(&target)?;
    }
    if wants(Section::Speed) {
        section_speed(&target, args)?;
    }
    if wants(Section::Flow) {
        section_flow(&target)?;
    }
    if wants(Section::Fork) {
        section_fork(&target, args)?;
    }
    Ok(())
}
