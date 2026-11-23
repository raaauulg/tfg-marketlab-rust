//! `marketlab-dash verify`: the reference worlds against their pinned hashes.

use anyhow::Result;
use clap::Args;
use marketlab_live::reference::{self, RealWindowPaths, Reference};
use marketlab_live::{BuildDeps, ProbeMode, World};
use std::path::Path;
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
    let probes = !args.no_probes;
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
