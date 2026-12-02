//! The `marketlab-dash` command line. What the server sends and accepts is described in `protocol/mlf1.md`.
//!
//! ```text
//! marketlab-dash verify     # run the reference worlds and compare their hashes with the pinned ones
//! marketlab-dash measure    # speed, book and flow sizes, fork cost, build time, feed volume
//! marketlab-dash serve      # the terminal: HTTP API, WebSocket and front end on 127.0.0.1:8501
//! marketlab-dash record     # the recording of a whole session, at full speed
//! marketlab-dash pace       # pacing of a live session: lag, CPU, bytes per minute
//! marketlab-dash export-static --out site   # the front end and recordings as a static site
//! ```

mod measure;
mod verify;
#[cfg(test)]
mod withdrawal;

use clap::{Parser, Subcommand};
use marketlab_dash::cli;
use std::path::PathBuf;
use std::process::ExitCode;

/// MarketLab interactive terminal.
#[derive(Parser)]
#[command(name = "marketlab-dash", version, about = "MarketLab interactive terminal")]
struct Cli {
    /// Root of the simulator repository (the configurations and the synthetic perpetual are read from
    /// it). Default: the repository this binary was built from.
    #[arg(long, global = true)]
    repo_root: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the reference worlds available on this machine and compare their event-log hash, economic
    /// hash and event count with the pinned values. Exits with a non-zero status if any differs.
    Verify(verify::VerifyArgs),
    /// Measure what the design decisions of the terminal depend on: simulation speed with and without
    /// the observer and the probes, sizes of the book and of the flow, cost of forking a world, build
    /// time and volume of the feed.
    Measure(measure::MeasureArgs),
    /// Serve the terminal: live sessions, recordings and the front end, on a loopback address.
    Serve(cli::ServeArgs),
    /// Run a session to its horizon at full speed and write its recording (`.mlrec`).
    Record(cli::RecordArgs),
    /// Run a live session in this process and measure its pacing (lag, CPU, bytes per minute).
    Pace(cli::PaceArgs),
    /// Convert a span of a real tape into a recording (`.mlrec`), through the seal guard.
    ConvertReal(cli::ConvertRealArgs),
    /// Check the real tapes: the touch rebuilt from their book rows equals their L1 series at every step.
    CheckReal(cli::CheckRealArgs),
    /// Write a static site: the compiled front end, recordings of the library and their index, to open with any
    /// file server. Nothing is published; only `--out` is written.
    ExportStatic(cli::ExportStaticArgs),
}

/// Root of the simulator repository this binary was built from (`<root>/dashboard/crates/marketlab-dash`).
fn built_repo_root() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    root.canonicalize().unwrap_or(root)
}

/// `verify` and `measure` take the inputs of the real reference window from the environment
/// (`MARKETLAB_LIVE_REF_*`); they pass through the same guard as the inputs of a session (the data roots
/// of the settings, `data` or the defaults, the sealed prefixes and dates) before anything reads them.
fn guard_reference_env(data: Option<&std::path::Path>) -> anyhow::Result<()> {
    use anyhow::Context;
    use marketlab_live::reference::{REAL_BASE_DIR_ENV, REAL_CONFIG_ENV, REAL_REPLAY_DIR_ENV};
    let guard = marketlab_dash::settings::Settings::load(data)?.guard();
    for var in [REAL_CONFIG_ENV, REAL_BASE_DIR_ENV, REAL_REPLAY_DIR_ENV] {
        if let Some(value) = std::env::var_os(var).filter(|v| !v.is_empty()) {
            guard
                .check_path(std::path::Path::new(&value))
                .with_context(|| format!("${var} is refused"))?;
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let repo_root = cli.repo_root.unwrap_or_else(built_repo_root);
    let outcome = match cli.cmd {
        Cmd::Verify(args) => guard_reference_env(args.data.as_deref()).and_then(|()| verify::run(&repo_root, &args)),
        Cmd::Measure(args) => guard_reference_env(None).and_then(|()| measure::run(&repo_root, &args).map(|()| true)),
        Cmd::Serve(args) => cli::serve(&args).map(|()| true),
        Cmd::Record(args) => cli::record(&args).map(|v| {
            println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            v["verify"]["match"].as_bool() != Some(false)
        }),
        Cmd::Pace(args) => cli::pace(&args).map(|v| {
            println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            true
        }),
        Cmd::ConvertReal(args) => cli::convert_real(&args).map(|v| {
            println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            true
        }),
        Cmd::ExportStatic(args) => cli::export_static(&args).map(|v| {
            println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            true
        }),
        Cmd::CheckReal(args) => cli::check_real(&args).map(|(v, ok)| {
            println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            ok
        }),
    };
    match outcome {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("error: {e:#}");
            ExitCode::from(2)
        }
    }
}
