//! The `marketlab` command line.
//!
//! A thin binary over [`marketlab_host::cli`]: it registers the reference-model behaviours of
//! `marketlab-c99h1` in the behaviour registry and hands control to the host, which parses the
//! arguments (`marketlab --help`) and runs the command.
//!
//! ```text
//! marketlab sim run --config configs/sim/default.yaml --duration 10m --seed 1 --out runs
//! marketlab sim dump-agents --config configs/sim/default.yaml
//! ```
//!
//! Options not given on the command line (`--seed`, `--duration`, `--mode`, `--speed`) take the
//! `run` section of the YAML; the effective values are printed at the start.
//!
//! `sim run` writes a run directory under `--out` (events, trades, market samples, final balances
//! and `manifest.json` with the log and economic hashes). A `<config>.ext.yaml` next to the
//! configuration assigns the reference-model behaviours to population groups. To run your own agent
//! types, build a binary like this one around [`marketlab_host::AgentRegistry`] (see
//! `examples/custom-agent`).

fn main() -> anyhow::Result<()> {
    let mut behaviours = marketlab_host::ExtRegistry::new();
    marketlab_c99h1::register(&mut behaviours)?;
    marketlab_host::cli::main_with_ext(marketlab_host::AgentRegistry::new(), behaviours)
}
