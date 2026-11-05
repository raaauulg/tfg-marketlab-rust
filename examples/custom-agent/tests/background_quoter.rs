//! The custom type `BackgroundQuoter`, registered outside the core, runs inside a full
//! simulation (default.yaml + one group of it) and actually acts: it places limit orders, they
//! are acknowledged, and it cancels the ones the mid left behind.

use marketlab_config::RunMode;
use marketlab_host::{run_simulation, AgentFactory, AgentRegistry, RunOptions};
use serde_json::Value;
use std::path::{Path, PathBuf};

const CONFIG: &str = "configs/examples/custom-agent.yaml";

fn enter_repo() -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    std::env::set_current_dir(&root).unwrap();
    root
}

fn registry() -> AgentRegistry {
    let mut r = AgentRegistry::new();
    marketlab_example_custom_agent::register(&mut r).unwrap();
    r
}

fn opts(out: &Path, seed: u64, secs: i64) -> RunOptions {
    RunOptions {
        config: PathBuf::from(CONFIG),
        mode: RunMode::Fast,
        duration_ns: secs * 1_000_000_000,
        seed,
        out_dir: out.to_path_buf(),
        speed: 1.0,
        l1_change_log: false,
        depth_samples: false,
        depth_samples_max_ticks: 500,
        replay_dir: None,
        event_log: Default::default(),
    }
}

fn out_dir(name: &str) -> PathBuf {
    let d = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn background_quoter_acts_in_a_20s_run() {
    enter_repo();
    let out = out_dir("background-quoter-20s");
    let mut factory = registry().into_factory();
    let dir = run_simulation(&opts(&out, 1, 20), &mut factory).expect("run");

    let diag: Value = serde_json::from_slice(&std::fs::read(dir.join("background_quoter.json")).unwrap()).unwrap();
    let agents = diag["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 5, "count: 5 in the YAML");
    let sum = |k: &str| agents.iter().map(|a| a[k].as_i64().unwrap()).sum::<i64>();
    assert!(sum("submitted") > 0, "it places orders: {diag}");
    assert!(sum("accepted") > 0, "its orders rest: {diag}");
    assert!(sum("stale_cancels_sent") > 0, "it cancels stale orders: {diag}");
    assert!(sum("canceled") > 0, "the cancels are confirmed: {diag}");
    // agent ids: 235 built-ins (5 + 150 + 40 + 30 + 10) then the 5 custom agents
    let ids: Vec<i64> = agents.iter().map(|a| a["agent_id"].as_i64().unwrap()).collect();
    assert_eq!(ids, vec![235, 236, 237, 238, 239]);
    for a in agents {
        // Ctx::latency(): the default profile (lognormal); Ctx::subscriptions(): own filters
        assert!(a["latency_inbound"].as_str().unwrap().contains("LogNormal"), "{a}");
        assert_eq!(
            a["l1_min_interval_ns"], 50_000_000,
            "per-subscription conflation (50 ms) in effect: {a}"
        );
        assert_eq!(a["l1_price_changes_only"], true, "{a}");
        assert_eq!(a["subscriptions"], serde_json::json!(["L1:BTCUSDT"]), "{a}");
    }

    // the manifest: the custom group is dumped as written, plus the builder's manifest hook
    let m: Value = serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    let groups = m["config"]["population"].as_array().unwrap();
    let g = groups.last().unwrap();
    assert_eq!(g["type"], "BackgroundQuoter");
    assert_eq!(g["params"]["stale_bps"], 1.0);
    assert_eq!(m["background_quoter"]["agents"], 5);
    assert!(m["log_hash"].as_str().is_some_and(|h| h.len() == 64));
}

#[test]
fn custom_run_is_deterministic() {
    enter_repo();
    let hash = |name: &str| -> (String, String) {
        let out = out_dir(name);
        let mut factory = registry().into_factory();
        let dir = run_simulation(&opts(&out, 3, 5), &mut factory).expect("run");
        let m: Value = serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap();
        (
            m["log_hash"].as_str().unwrap().to_string(),
            m["economic_hash"].as_str().unwrap().to_string(),
        )
    };
    assert_eq!(hash("background-quoter-det-a"), hash("background-quoter-det-b"));
}

#[test]
fn unregistered_type_is_rejected_with_the_registered_names() {
    enter_repo();
    let out = out_dir("background-quoter-unregistered");
    let mut factory = AgentRegistry::new().into_factory();
    let err = run_simulation(&opts(&out, 1, 1), &mut factory).unwrap_err();
    let msg = format!("{err:#}");
    assert!(msg.contains("unknown agent type \"BackgroundQuoter\""), "{msg}");
    assert!(
        msg.contains("\"MarketMaker\"") && msg.contains("\"event_taker\""),
        "lists the valid types: {msg}"
    );
    assert!(std::fs::read_dir(&out).unwrap().next().is_none(), "nothing written");
}

#[test]
fn bad_custom_params_fail_at_config_load() {
    enter_repo();
    let text = std::fs::read_to_string(CONFIG).unwrap();
    let reg = registry();
    let types: Option<&dyn marketlab_host::CustomAgentTypes> = Some(&reg);
    let ok = marketlab_config::Config::from_yaml_str_with(&text, types).expect("valid example");
    assert_eq!(ok.population.last().unwrap().type_name, "BackgroundQuoter");
    let bad = text.replace("      stale_bps: 1.0 ", "      stale_bps: -1.0 ");
    let e = format!(
        "{:#}",
        marketlab_config::Config::from_yaml_str_with(&bad, types).unwrap_err()
    );
    assert!(e.contains("bg-quoter") && e.contains("stale_bps must be > 0"), "{e}");
    let bad = text.replace(
        "      max_open_orders: 4",
        "      max_open_orders: 4\n      typo_key: 1",
    );
    let e = format!(
        "{:#}",
        marketlab_config::Config::from_yaml_str_with(&bad, types).unwrap_err()
    );
    assert!(e.contains("unknown params key(s) [\"typo_key\"]"), "{e}");
    // registering a built-in name or twice is refused
    let mut r = registry();
    assert!(r
        .register(
            "MarketMaker",
            Box::new(marketlab_example_custom_agent::BackgroundQuoterBuilder::default())
        )
        .is_err());
    assert!(r
        .register(
            "BackgroundQuoter",
            Box::new(marketlab_example_custom_agent::BackgroundQuoterBuilder::default())
        )
        .is_err());
    let _ = r.into_factory().custom_agent_types().unwrap();
}

/// Pinned hashes of a 5 s run (seed 1) of the example configuration. The `log_hash` and `economic_hash` were
/// produced by an independently validated build of the simulator running the same configuration.
#[test]
fn example_run_reproduces_the_pinned_hashes() {
    enter_repo();
    let out = out_dir("background-quoter-pinned");
    let mut o = opts(&out, 1, 5);
    o.event_log = marketlab_host::EventLogMode::HashOnly;
    let mut factory = registry().into_factory();
    let dir = run_simulation(&o, &mut factory).expect("run");
    let m: Value = serde_json::from_slice(&std::fs::read(dir.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(
        m["log_hash"],
        "24b3d6a8270c28a054b7b49d528f872a8b066fc4a7f3ad7b62739d75f9ce0f58"
    );
    assert_eq!(
        m["economic_hash"],
        "eaf242f1fdbe9dabaf6757b14f12c4943b2cc010eb91d54f61b0dade99b30ad1"
    );
    assert_eq!(m["event_count"], 25355);
}
