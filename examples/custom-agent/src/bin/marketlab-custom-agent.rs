//! The `marketlab` command line plus the example agent type of this crate: same options, one extra
//! registration (step 4 of the tutorial in the crate documentation).

fn main() -> anyhow::Result<()> {
    let mut registry = marketlab_host::AgentRegistry::new();
    marketlab_example_custom_agent::register(&mut registry)?;
    marketlab_host::cli::main_with(registry)
}
