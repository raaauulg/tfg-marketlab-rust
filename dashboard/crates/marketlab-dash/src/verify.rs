//! `marketlab-dash verify`: the reference worlds against their pinned hashes, or a recording against
//! the replay of its specification and action log (`--recording`).

use anyhow::Result;
use clap::Args;
use marketlab_live::reference::{self, RealWindowPaths, Reference};
use marketlab_live::{BuildDeps, ProbeMode, World};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// Step of the verification runs, in nanoseconds: the quantum of a live session.
const QUANTUM_NS: i64 = 100_000_000;

/// Options of `verify`.
#[derive(Args)]
pub struct VerifyArgs {
    /// Run the worlds without probes (by default every agent is wrapped in a probe, as in a live
    /// session).
    #[arg(long)]
    no_probes: bool,
    /// Do not run the 600 s window of real data even if its inputs are present.
    #[arg(long)]
    skip_real: bool,
    /// Instead of the references: rebuild this recording (`.mlrec`) from the specification and the
    /// action log in its header and compare the hashes it carries (both feeds of a session with a twin).
    #[arg(long, value_name = "FILE")]
    recording: Option<PathBuf>,
    /// Settings file for `--recording` (the presets); without it, the defaults of this machine.
    #[arg(long)]
    data: Option<PathBuf>,
    /// The model whose reference runs are checked (`c99h1`, the reference model, by default; `v11`, the
    /// experimental model 1.1, has one run of 90 s).
    #[arg(long, value_name = "ID")]
    model: Option<String>,
}

/// `--recording`: prints the comparison; returns whether every hash matched.
fn check_recording(path: &Path, data: Option<&Path>) -> Result<bool> {
    let settings = marketlab_dash::settings::Settings::load(data)?;
    let presets = marketlab_dash::settings::Presets::detect(&settings);
    let deps = BuildDeps {
        tape_cache: Some(std::sync::Arc::new(marketlab_live::TapeCache::new())),
        ..BuildDeps::default()
    };
    let out = marketlab_dash::rerun::verify_recording(path, &presets, &deps)?;
    println!(
        "{}  (replayed to {} s of {} s, {} feed(s), {} action(s), {:.1} s of wall time)",
        path.display(),
        out["until_ns"].as_i64().unwrap_or(0) / 1_000_000_000,
        out["horizon_ns"].as_i64().unwrap_or(0) / 1_000_000_000,
        out["feeds"],
        out["actions"],
        out["wall_s"].as_f64().unwrap_or(0.0)
    );
    for r in out["rows"].as_array().into_iter().flatten() {
        println!(
            "  feed {} {:<10} recorded {}  obtained {}  {}",
            r["feed"],
            r["field"].as_str().unwrap_or(""),
            r["recorded"],
            r["obtained"],
            if r["ok"] == true { "OK" } else { "FAIL" }
        );
        if let Some(d) = r["detail"].as_str() {
            println!("    {d}");
        }
    }
    let ok = out["ok"] == true;
    println!("  => {}", if ok { "OK" } else { "FAIL" });
    Ok(ok)
}

/// Runs one reference as a live session would (stepped in quanta, observer drained at every boundary)
/// and prints what it obtained next to what is pinned. Returns whether the three values match.
fn check(run: &Reference, probes: bool) -> Result<bool> {
    let mut spec = run.spec.clone();
    if probes {
        spec.probe = ProbeMode::On;
    }
    let began = Instant::now();
    let mut world = World::build(&spec, &BuildDeps::default())?;
    while !world.finished() {
        world.step_until(world.now() + QUANTUM_NS);
        world.drain();
    }
    let wall_s = began.elapsed().as_secs_f64();
    let (log_hash, economic_hash, events) = (world.log_hash(), world.economic_hash()?, world.event_count());
    let want = &run.expected;
    let rows = [
        ("log_hash", log_hash.clone(), want.log_hash.to_string()),
        ("economic_hash", economic_hash.clone(), want.economic_hash.to_string()),
        ("event_count", events.to_string(), want.event_count.to_string()),
    ];
    let ok = rows.iter().all(|(_, got, expected)| got == expected);
    println!(
        "{}  ({} s simulated, seed {}, probes {}, {wall_s:.1} s of wall time)",
        run.name,
        spec.duration_ns / 1_000_000_000,
        spec.seed,
        if probes { "on" } else { "off" },
    );
    for (what, got, expected) in &rows {
        println!("  {what:<14} obtained {got}");
        println!(
            "  {:<14} expected {expected}  {}",
            "",
            if got == expected { "OK" } else { "FAIL" }
        );
    }
    println!("  => {}", if ok { "OK" } else { "FAIL" });
    Ok(ok)
}

/// Runs every available reference. Returns whether all of them matched.
pub fn run(repo_root: &Path, args: &VerifyArgs) -> Result<bool> {
    if let Some(path) = &args.recording {
        return check_recording(path, args.data.as_deref());
    }
    let probes = !args.no_probes;
    if let Some(id) = args.model.as_deref().filter(|id| *id != marketlab_live::DEFAULT_MODEL) {
        let model = marketlab_live::model::get(id)?;
        let roots = marketlab_live::ReferenceRoots {
            repo_root: repo_root.to_path_buf(),
            real_window: RealWindowPaths::from_env(),
        };
        let runs = model.references(&roots);
        let mut failed = 0;
        for run in &runs {
            if !check(run, probes)? {
                failed += 1;
            }
        }
        println!(
            "{} of {} reference runs of model {id} match{}",
            runs.len() - failed,
            runs.len(),
            if failed == 0 { "" } else { ": FAIL" }
        );
        return Ok(failed == 0);
    }
    let mut runs = vec![reference::synthetic_2s(repo_root), reference::default_5s(repo_root)];
    let real = RealWindowPaths::from_env();
    let mut skipped = None;
    match real.missing() {
        _ if args.skip_real => skipped = Some("--skip-real".to_string()),
        Some(missing) => skipped = Some(missing),
        None => runs.push(reference::real_600s(&real)),
    }
    let mut failed = 0;
    for run in &runs {
        if !check(run, probes)? {
            failed += 1;
        }
    }
    if let Some(why) = skipped {
        println!("c99h1-20260926T00Z-600s-seed101  SKIPPED ({why})");
    }
    println!(
        "{} of {} reference runs match{}",
        runs.len() - failed,
        runs.len(),
        if failed == 0 { "" } else { ": FAIL" }
    );
    Ok(failed == 0)
}
