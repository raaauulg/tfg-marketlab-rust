//! `marketlab-v11`: the `marketlab` command (same options, same reference-model behaviours) plus the agent types of
//! MarketLab 1.1 (EXPERIMENTAL, not validated; see docs/MODEL-CARD-v1.1.md).
fn main() -> anyhow::Result<()> {
    let mut behaviours = marketlab_host::ExtRegistry::new();
    marketlab_c99h1::register(&mut behaviours)?;
    let mut registry = marketlab_host::AgentRegistry::new();
    marketlab_v11::register(&mut registry)?;
    marketlab_host::cli::main_with_ext(registry, behaviours)
}
