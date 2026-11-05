//! Every simulation YAML under `configs/` loads and resolves.

mod common;

use marketlab_config::{resolve, start_price, Config};

/// Configs that `Config::from_yaml` without a registry must reject: the example with a custom agent type.
const REJECTED_WITHOUT_REGISTRY: &[&str] = &["configs/examples/custom-agent.yaml"];

#[test]
fn all_repo_simulation_configs_load_and_resolve() {
    let files = common::simulation_yaml_files();
    assert!(
        files.len() >= 6,
        "expected at least 6 simulation configs, found {}: {files:?}",
        files.len()
    );
    let mut failures = Vec::new();
    for f in &files {
        let loaded = Config::from_yaml(std::path::Path::new(f));
        if REJECTED_WITHOUT_REGISTRY.contains(&f.as_str()) {
            assert!(
                loaded.is_err(),
                "{f}: this config needs a registered custom agent type but was accepted"
            );
            continue;
        }
        match loaded {
            Err(e) => failures.push(format!("{f}: {e:#}")),
            Ok(cfg) => {
                let r = cfg.load_symbol().and_then(|s| {
                    let sp = start_price(&cfg, &s)?;
                    resolve(&cfg, &s, sp.ticks).map(|_| ())
                });
                if let Err(e) = r {
                    failures.push(format!("{f} (resolve): {e:#}"));
                }
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} configs failed:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
