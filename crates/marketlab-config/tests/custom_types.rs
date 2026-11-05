//! Custom (registered) agent types in the reader: accepted only when registered, validated by
//! the registrant, dumped as written; built-in groups are unaffected.

mod common;

use anyhow::{bail, Result};
use marketlab_config::{dump_manifest_config, AgentKind, Config, CustomAgentTypes, CustomGroupInfo, GroupParams};
use serde_json::Value;

struct Fake;

impl CustomAgentTypes for Fake {
    fn is_custom_type(&self, t: &str) -> bool {
        t == "MyAgent"
    }
    fn custom_type_names(&self) -> Vec<String> {
        vec!["MyAgent".into()]
    }
    fn validate_custom_params(&self, _t: &str, _g: &str, p: &Value) -> Result<CustomGroupInfo> {
        if p.get("alpha").and_then(Value::as_f64).is_none() {
            bail!("params.alpha is required");
        }
        Ok(CustomGroupInfo::default())
    }
}

fn with_group(ty: &str, params: &str) -> String {
    let text = std::fs::read_to_string("configs/sim/default.yaml").unwrap();
    let group = format!(
        "  - name: mine\n    type: {ty}\n    count: 2\n    latency: default\n    initial_balance: {{quote: 1000, base_notional: 1000}}\n    params: {params}\n\n"
    );
    let i = text.find("\nhealth:").unwrap() + 1;
    format!("{}{}{}", &text[..i], group, &text[i..])
}

#[test]
fn custom_type_needs_registration() {
    common::enter_repo();
    let y = with_group("MyAgent", "{alpha: 1.5, size: 3}");
    // without a registry: the built-in behaviour and message order (retired keys first, then type)
    let e = format!("{:#}", Config::from_yaml_str(&y).unwrap_err());
    assert!(e.contains("params.size was replaced by params.size_notional"), "{e}");
    let e = format!(
        "{:#}",
        Config::from_yaml_str(&with_group("MyAgent", "{alpha: 1.5}")).unwrap_err()
    );
    assert!(e.contains(r#"unknown agent type "MyAgent"; valid types: ["Chartist", "Fundamentalist", "MarketMaker", "NoiseTrader", "RestingPopulation", "ZeroIntelligenceAgent", "event_taker"]"#), "{e}");
    let e = format!(
        "{:#}",
        Config::from_yaml_str_with(&with_group("Other", "{}"), Some(&Fake)).unwrap_err()
    );
    assert!(
        e.contains(
            r#"unknown agent type "Other"; valid types: ["Chartist", "Fundamentalist", "MarketMaker", "MyAgent","#
        ),
        "{e}"
    );
    let e = format!(
        "{:#}",
        Config::from_yaml_str_with(&with_group("MyAgent", "{beta: 1}"), Some(&Fake)).unwrap_err()
    );
    assert!(
        e.contains(r#"population group "mine" (type "MyAgent"): params.alpha is required"#),
        "{e}"
    );

    // registered: raw params kept (retired built-in keys such as `size` are the type's business)
    let cfg = Config::from_yaml_str_with(&y, Some(&Fake)).unwrap();
    let g = cfg.population.last().unwrap();
    assert_eq!((g.kind, g.type_name.as_str()), (AgentKind::Custom, "MyAgent"));
    let GroupParams::Custom(c) = &g.params else { panic!() };
    assert_eq!(c.params["alpha"], 1.5);
    let sym = cfg.load_symbol().unwrap();
    let sp = marketlab_config::start_price(&cfg, &sym).unwrap();
    let r = marketlab_config::resolve(&cfg, &sym, sp.ticks).unwrap();
    assert_eq!(r.groups.last().unwrap().type_name, "MyAgent");

    // the built-in part of the dump is the one of default.yaml
    let base = dump_manifest_config(&Config::from_yaml(std::path::Path::new("configs/sim/default.yaml")).unwrap());
    let mut d = dump_manifest_config(&cfg);
    let last = d["population"].as_array_mut().unwrap().pop().unwrap();
    assert_eq!(d, base);
    assert_eq!(last["type"], "MyAgent");
    assert_eq!(last["params"]["size"], 3);
}

#[test]
fn builtin_names_stay_builtin_even_if_a_registry_claims_them() {
    common::enter_repo();
    struct Greedy;
    impl CustomAgentTypes for Greedy {
        fn is_custom_type(&self, _t: &str) -> bool {
            true
        }
        fn custom_type_names(&self) -> Vec<String> {
            vec![]
        }
        fn validate_custom_params(&self, _t: &str, _g: &str, _p: &Value) -> Result<CustomGroupInfo> {
            Ok(CustomGroupInfo::default())
        }
    }
    let p = std::path::Path::new("configs/sim/default.yaml");
    assert_eq!(
        dump_manifest_config(&Config::from_yaml_with(p, Some(&Greedy)).unwrap()),
        dump_manifest_config(&Config::from_yaml(p).unwrap())
    );
}
