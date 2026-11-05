//! The manifest dump and the exact conversions equal the outputs recorded from the reference
//! prototype, for the fixtures stored in `tests/fixtures`.

mod common;

use marketlab_config::{dump_manifest_config, reference::resolve_json, Config};
use serde_json::Value;
use std::path::Path;

fn fixture_dir() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn fixture_name(cfg: &str) -> String {
    format!("{}.json", cfg.replace('/', "__").trim_end_matches(".yaml"))
}

fn fixture_configs() -> Vec<String> {
    std::fs::read_to_string(fixture_dir().join("fixture_configs.txt"))
        .unwrap()
        .split_whitespace()
        .map(String::from)
        .collect()
}

#[test]
fn dump_matches_reference_for_fixture_configs() {
    common::enter_repo();
    let cfgs = fixture_configs();
    assert!(cfgs.len() >= 2);
    for f in cfgs {
        let reference: Value =
            serde_json::from_str(&std::fs::read_to_string(fixture_dir().join(fixture_name(&f))).unwrap()).unwrap();
        let cfg = Config::from_yaml(Path::new(&f)).unwrap_or_else(|e| panic!("{f}: {e:#}"));
        assert_eq!(
            dump_manifest_config(&cfg),
            reference["config"],
            "{f}: manifest config differs from the reference"
        );
        let sym = cfg.load_symbol().unwrap();
        assert_eq!(
            marketlab_config::yamlx::sort_keys(sym.dump()),
            reference["symbol_config"],
            "{f}: symbol_config differs"
        );
    }
}

#[test]
fn resolve_matches_reference_for_fixture_configs() {
    common::enter_repo();
    let reference: Value =
        serde_json::from_str(&std::fs::read_to_string(fixture_dir().join("resolve_ref.json")).unwrap()).unwrap();
    for f in fixture_configs() {
        let cfg = Config::from_yaml(Path::new(&f)).unwrap();
        let got = resolve_json(&cfg).unwrap_or_else(|e| panic!("{f}: {e:#}"));
        assert_eq!(
            got, reference[&f],
            "{f}: resolved conversions differ from the reference"
        );
    }
}

#[test]
fn default_config_known_values() {
    common::enter_repo();
    let cfg = Config::from_yaml(Path::new("configs/sim/default.yaml")).unwrap();
    let sym = cfg.load_symbol().unwrap();
    let sp = marketlab_config::start_price(&cfg, &sym).unwrap();
    assert_eq!(sp.ticks, 8_000_000);
    assert_eq!(sp.manifest_value()["value"], "80000.00000000");
    assert_eq!(sp.manifest_value()["requested"], "80000");
    assert_eq!(sp.source, "fallback");
    let r = marketlab_config::resolve(&cfg, &sym, sp.ticks).unwrap();
    assert_eq!(r.liquidity.spacing_ticks, 50);
    assert_eq!(r.base_units_per_lot, 1000);
    assert_eq!(r.quote_units_per_notional, 10);
    assert_eq!(cfg.total_agents(), 5 + 150 + 40 + 30 + 10);
}
