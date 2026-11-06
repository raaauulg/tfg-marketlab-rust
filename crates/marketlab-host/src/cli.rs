//! The `marketlab` command line (`sim run`, `sim dump-agents`) as a library function, so that any
//! binary can run it with its own [`AgentRegistry`] (built-ins plus custom agent types) and its own
//! sidecar behaviours.
//!
//! ```no_run
//! use marketlab_host::AgentRegistry;
//!
//! fn main() -> anyhow::Result<()> {
//!     let registry = AgentRegistry::new(); // + registry.register("MyAgent", Box::new(MyBuilder))?
//!     marketlab_host::cli::main_with(registry)
//! }
//! ```
//!
//! The `marketlab` binary of the `marketlab-cli` crate is exactly this with the reference-model
//! behaviours registered through [`main_with_ext`].

use crate::{factory_with, run_simulation, AgentRegistry, EventLogMode, RunOptions};
use clap::{Args, Parser, Subcommand, ValueEnum};
use marketlab_config::{parse_duration_ns, RunMode};
use std::io::Write;
use std::path::PathBuf;

/// MarketLab: an agent-based market microstructure simulator with a Binance-spot-like exchange.
#[derive(Parser)]
#[command(
    name = "marketlab",
    version,
    about = "MarketLab: agent-based market microstructure simulator",
    long_about = "MarketLab simulates a Binance-spot-like exchange (integer-tick matching engine, accounts, \
fees, latency) populated by heterogeneous agents, driven by a deterministic event kernel. The same \
configuration and seed always produce the same event-log hash.\n\n\
Example:\n  marketlab sim run --config configs/sim/default.yaml --duration 10m --seed 1 --out runs\n\n\
Options not given (--seed, --duration, --mode, --speed) take the `run` section of the YAML."
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Simulation commands.
    Sim {
        #[command(subcommand)]
        cmd: SimCmd,
    },
}

#[derive(Subcommand)]
enum SimCmd {
    /// Run a simulation and write a run directory (events, trades, samples, balances, manifest).
    Run(RunArgs),
    /// Print, as JSON, the deterministic parameters of every agent as the factory would build
    /// them, without running anything. The behaviour sidecar (`<config>.ext.yaml`) is not
    /// applied: groups whose strategy a sidecar replaces or wraps show their built-in
    /// parameters.
    DumpAgents {
        /// Simulation YAML.
        #[arg(short, long)]
        config: PathBuf,
        /// Global seed recorded in the dump.
        #[arg(long, default_value_t = 42)]
        seed: u64,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum EventLogArg {
    Parquet,
    HashOnly,
    None,
}

#[derive(Clone, Copy, ValueEnum)]
enum Mode {
    Fast,
    Realtime,
}

#[derive(Args)]
struct RunArgs {
    /// Simulation YAML. A behaviour sidecar `<config>.ext.yaml` next to it (or the file named by
    /// `$MARKETLAB_EXT`) is applied automatically.
    #[arg(short, long)]
    config: PathBuf,
    /// `fast` runs as quickly as possible; `realtime` paces simulated time against the wall clock.
    /// Default: `run.mode` of the YAML.
    #[arg(long, value_enum)]
    mode: Option<Mode>,
    /// Simulated duration, for example 90s, 30m or 6h. Default: `run.duration` of the YAML.
    #[arg(long)]
    duration: Option<String>,
    /// Global seed. Same configuration and seed give the same event-log hash. Default: `run.seed`
    /// of the YAML.
    #[arg(long)]
    seed: Option<u64>,
    /// Parent directory; each run creates a fresh sub-directory in it.
    #[arg(long, default_value = "runs")]
    out: PathBuf,
    /// Pacing factor of `--mode realtime` (1 = simulated time equals wall time). Default:
    /// `run.speed` of the YAML.
    #[arg(long)]
    speed: Option<f64>,
    /// Also write `l1_changes.parquet`: one row per change of the best bid/ask and their sizes.
    #[arg(long)]
    l1_change_log: bool,
    /// Also write `depth_samples.parquet`: book depth once per simulated second.
    #[arg(long)]
    depth_samples: bool,
    /// Depth cut of `--depth-samples`, in ticks from each best price.
    #[arg(long, default_value_t = 500)]
    depth_samples_max_ticks: i64,
    /// Directory with the aggTrades zips of a `replay` fundamental (overrides
    /// `$MARKETLAB_REPLAY_DIR`; default `data/replay/binance-um-aggtrades`).
    #[arg(long)]
    replay_dir: Option<PathBuf>,
    /// What to do with the event log: `parquet` (default) writes the `events-NNNNN.parquet`
    /// chunks and the hash; `hash-only` keeps the hash but writes no chunks; `none` only counts
    /// events (no hash). Non-default modes are recorded as `event_log` in the manifest.
    #[arg(long, value_enum, default_value = "parquet")]
    event_log: EventLogArg,
}

/// Parses `std::env::args` and runs the command with the agent types of `registry`.
///
/// # Errors
/// Fails on invalid arguments, an invalid configuration, or any error of the run.
pub fn main_with(registry: AgentRegistry) -> anyhow::Result<()> {
    main_with_ext(registry, crate::ext::ExtRegistry::new())
}

/// [`main_with`] plus the sidecar behaviours (for example those of `marketlab-c99h1`): when a
/// sidecar exists for the config (`$MARKETLAB_EXT` or `<config>.ext.yaml`) the factory is wrapped
/// in an [`crate::ext::ExtFactory`]; otherwise nothing changes.
///
/// # Errors
/// Fails on invalid arguments, an invalid configuration or sidecar, or any error of the run.
pub fn main_with_ext(registry: AgentRegistry, ext_registry: crate::ext::ExtRegistry) -> anyhow::Result<()> {
    let Cli { cmd } = Cli::parse();
    let Cmd::Sim { cmd } = cmd;
    let a = match cmd {
        SimCmd::Run(a) => a,
        SimCmd::DumpAgents { config, seed } => {
            let v = crate::dump_agents::dump_agents_with(&config, seed, Some(&registry))?;
            // A closed pipe (for example `| head`) ends the output quietly instead of panicking.
            let _ = writeln!(std::io::stdout(), "{}", serde_json::to_string(&v)?);
            return Ok(());
        }
    };
    if a.depth_samples_max_ticks < 0 {
        anyhow::bail!("--depth-samples-max-ticks must be >= 0");
    }
    let mut factory = factory_with(registry);
    // The `run` section of the YAML supplies every option that was not given on the command line.
    let yaml_run = marketlab_config::Config::from_yaml_with(&a.config, factory.custom_agent_types())?.run;
    let speed = a.speed.unwrap_or(yaml_run.speed);
    if speed.is_nan() || speed <= 0.0 {
        anyhow::bail!("--speed must be > 0");
    }
    let mode = match a.mode {
        Some(Mode::Fast) => RunMode::Fast,
        Some(Mode::Realtime) => RunMode::Realtime,
        None => yaml_run.mode,
    };
    let duration_ns = match &a.duration {
        Some(d) => parse_duration_ns(d)?,
        None => yaml_run.duration_ns,
    };
    let seed = a.seed.unwrap_or(yaml_run.seed);
    println!(
        "effective options: seed {seed} ({}), duration {} ns ({}), mode {} ({})",
        if a.seed.is_some() {
            "--seed"
        } else {
            "run.seed of the YAML"
        },
        duration_ns,
        if a.duration.is_some() {
            "--duration"
        } else {
            "run.duration of the YAML"
        },
        match mode {
            RunMode::Fast => "fast",
            RunMode::Realtime => "realtime",
        },
        if a.mode.is_some() {
            "--mode"
        } else {
            "run.mode of the YAML"
        },
    );
    let opts = RunOptions {
        config: a.config,
        mode,
        duration_ns,
        seed,
        out_dir: a.out,
        speed,
        l1_change_log: a.l1_change_log,
        depth_samples: a.depth_samples,
        depth_samples_max_ticks: a.depth_samples_max_ticks,
        replay_dir: a.replay_dir,
        event_log: match a.event_log {
            EventLogArg::Parquet => EventLogMode::Parquet,
            EventLogArg::HashOnly => EventLogMode::HashOnly,
            EventLogArg::None => EventLogMode::None,
        },
    };
    if let Some(path) = crate::ext::find_ext_path(&opts.config)? {
        let ext = crate::ext::load_ext(&path)?;
        factory = Box::new(crate::ext::ExtFactory::new(factory, ext, ext_registry)?);
    }
    let dir = run_simulation(&opts, factory.as_mut())?;
    println!("run directory: {}", dir.display());
    let manifest: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.join("manifest.json"))?)?;
    println!(
        "speed factor: {:.1}x (simulated time / wall time)",
        manifest["speed_factor"].as_f64().unwrap_or(0.0)
    );
    Ok(())
}
