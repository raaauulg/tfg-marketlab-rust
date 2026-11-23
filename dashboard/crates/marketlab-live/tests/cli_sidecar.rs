//! The sidecar of a configuration: implicit for the command line of the simulator, explicit for a
//! world (`WorldSpec::new` never picks it up, `WorldSpec::like_cli` resolves it as the command line).

mod common;

use common::*;
use marketlab_live::reference;
use marketlab_live::WorldSpec;

fn ext_env_is_set() -> bool {
    std::env::var_os("MARKETLAB_EXT").is_some_and(|v| !v.is_empty())
}

#[test]
fn like_cli_resolves_the_sidecar_next_to_the_configuration() {
    if ext_env_is_set() {
        eprintln!("SKIPPED: $MARKETLAB_EXT is set, the command line would apply that sidecar instead");
        return;
    }
    let root = repo_root();
    let run = reference::synthetic_2s(&root);
    let mut spec = WorldSpec::like_cli("configs/c99h1/c99h1.yaml", Some(root.clone()), 1, 2 * SECOND).unwrap();
    assert_eq!(
        spec.base_sidecar.as_deref(),
        Some(root.join("configs/c99h1/c99h1.yaml.ext.yaml").as_path())
    );
    spec.replay_dir = Some("data/synthetic-perp".into());
    assert_reference(&run_whole(&spec, &hashes_only()), &run.expected);

    // without a sidecar next to it nothing is applied
    let run = reference::default_5s(&root);
    let spec = WorldSpec::like_cli("configs/sim/default.yaml", Some(root), 1, 5 * SECOND).unwrap();
    assert_eq!(spec, run.spec);
    assert_reference(&run_whole(&spec, &hashes_only()), &run.expected);
}

/// The divergence `like_cli` exists for: the same configuration without its sidecar is another model.
#[test]
fn a_world_without_the_sidecar_is_not_the_command_line_run() {
    let run = reference::synthetic_2s(&repo_root());
    let mut spec = run.spec.clone();
    spec.base_sidecar = None;
    let world = run_whole(&spec, &hashes_only());
    assert_ne!(world.log_hash(), run.expected.log_hash);
    assert!(world.log_hash().starts_with("fbef0e3d"), "{}", world.log_hash());
}
