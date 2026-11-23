//! The `marketlab-dash` command line (see `dashboard/README.md`).
//!
//! ```text
//! marketlab-dash verify     # run the reference worlds and compare their hashes with the pinned ones
//! marketlab-dash measure    # speed, book and flow sizes, fork cost, build time, feed volume
//! ```

mod measure;
mod verify;

use clap::{Parser, Subcommand};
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
}

/// Root of the simulator repository this binary was built from (`<root>/dashboard/crates/marketlab-dash`).
fn built_repo_root() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    root.canonicalize().unwrap_or(root)
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let repo_root = cli.repo_root.unwrap_or_else(built_repo_root);
    let outcome = match cli.cmd {
        Cmd::Verify(args) => verify::run(&repo_root, &args),
        Cmd::Measure(args) => measure::run(&repo_root, &args).map(|()| true),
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
