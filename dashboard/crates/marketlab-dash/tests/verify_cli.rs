//! `marketlab-dash verify` end to end: it exits with 0 when every reference matches, with 1 when one
//! does not and with 2 when it cannot run.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .canonicalize()
        .expect("repository root")
}

fn verify(repo_root: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
        .arg("--repo-root")
        .arg(repo_root)
        .args(["verify", "--skip-real"])
        .output()
        .expect("run marketlab-dash")
}

#[test]
fn verify_succeeds_on_the_repository() {
    let out = verify(&repo_root());
    let text = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(0), "{text}");
    assert!(text.contains("2 of 2 reference runs match"), "{text}");
    assert!(!text.contains("FAIL"), "{text}");
    assert!(text.contains("SKIPPED (--skip-real)"), "{text}");
}

/// A copy of the repository inputs in which the default configuration charges another maker fee: the
/// reference model still matches, the default configuration no longer does.
#[test]
fn verify_fails_when_a_reference_does_not_match() {
    let root = repo_root();
    let copy = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("verify-cli-mismatch");
    let _ = std::fs::remove_dir_all(&copy);
    std::fs::create_dir_all(copy.join("configs/sim")).unwrap();
    for shared in ["configs/c99h1", "configs/symbols", "data"] {
        std::os::unix::fs::symlink(root.join(shared), copy.join(shared)).unwrap();
    }
    let config = std::fs::read_to_string(root.join("configs/sim/default.yaml")).unwrap();
    let changed = config.replacen("maker_bps: 10", "maker_bps: 9", 1);
    assert_ne!(
        config, changed,
        "the default configuration has the fee line this test edits"
    );
    std::fs::write(copy.join("configs/sim/default.yaml"), changed).unwrap();

    let out = verify(&copy);
    let _ = std::fs::remove_dir_all(&copy);
    let text = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(1), "{text}");
    assert!(text.contains("1 of 2 reference runs match: FAIL"), "{text}");
    let default_block = text
        .split("default-5s-seed1")
        .nth(1)
        .expect("the default run is reported");
    assert!(default_block.contains("=> FAIL"), "{text}");
    let c99h1_block = text.split("default-5s-seed1").next().unwrap();
    assert!(c99h1_block.contains("=> OK") && !c99h1_block.contains("FAIL"), "{text}");
}

#[test]
fn verify_reports_an_error_when_it_cannot_run() {
    let out = verify(Path::new("/nonexistent-marketlab-repository"));
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).starts_with("error: "));
}
