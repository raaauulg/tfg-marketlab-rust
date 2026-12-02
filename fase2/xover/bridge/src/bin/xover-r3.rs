//! `xover-r3`: the `marketlab-v11` command (same CLI, same reference-model behaviours, same v1.1 agent types) plus
//! the `XoverBridge` agent type. A configuration without an `XoverBridge` group runs exactly as with `marketlab` or
//! `marketlab-v11` (checked by `fase2/xover/tools/regress_v10.sh` against the v1.0 reference hashes).
fn main() -> anyhow::Result<()> {
    let mut behaviours = marketlab_host::ExtRegistry::new();
    marketlab_c99h1::register(&mut behaviours)?;
    let mut registry = marketlab_host::AgentRegistry::new();
    marketlab_v11::register(&mut registry)?;
    xover_bridge::register(&mut registry)?;
    marketlab_host::cli::main_with_ext(registry, behaviours)
}
