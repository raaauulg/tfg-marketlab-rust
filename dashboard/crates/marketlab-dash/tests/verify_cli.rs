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

/// A directory of its own under the temporary directory of the tests, empty.
fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// `verify --recording` of a recording of the library writes its outcome to the side file, as the verification
/// of the server does, so that the Sessions screen shows it; a copy outside the library gets none.
#[test]
fn verify_of_a_recording_of_the_library_writes_its_outcome() {
    let dir = scratch("verify-cli-library");
    let lib = dir.join("library");
    std::fs::create_dir_all(&lib).unwrap();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../protocol/fixtures/synthetic-2s-seed1.mlrec");
    std::fs::copy(&fixture, lib.join("ref.mlrec")).unwrap();
    std::fs::copy(&fixture, dir.join("outside.mlrec")).unwrap();
    let toml = dir.join("dashboard.toml");
    std::fs::write(
        &toml,
        format!(
            "state_dir = \"{}\"\nlibrary_dir = \"{}\"\n",
            dir.join("live").display(),
            lib.display()
        ),
    )
    .unwrap();
    let run = |file: &Path| {
        Command::new(env!("CARGO_BIN_EXE_marketlab-dash"))
            .args(["verify", "--recording"])
            .arg(file)
            .arg("--data")
            .arg(&toml)
            .output()
            .unwrap()
    };
    let out = run(&lib.join("ref.mlrec"));
    let text = String::from_utf8_lossy(&out.stdout);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{text}{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let meta = marketlab_dash::library::read_meta(&lib, "ref.mlrec");
    let v = meta.verification.expect("a verification in the side file");
    // the 2 s of the synthetic perpetual with seed 1 is a reference run of v1.0
    assert_eq!(v["state"], "identical_reference", "{v}");
    let (bytes, modified) = marketlab_dash::library::stamp(&lib.join("ref.mlrec")).unwrap();
    assert_eq!(
        (v["bytes"].as_u64(), v["modified_ns"].as_u64()),
        (Some(bytes), Some(modified))
    );
    assert!(text.contains("library: ref.mlrec is now identical_reference"), "{text}");
    // the row of the library says the same
    let row = marketlab_dash::library::Library::new(&lib)
        .row("ref.mlrec", None, "/api/recordings/")
        .unwrap();
    assert_eq!(row["verification"]["state"], "identical_reference", "{row}");
    // outside the library: verified, nothing written
    let out = run(&dir.join("outside.mlrec"));
    assert_eq!(out.status.code(), Some(0));
    assert!(!String::from_utf8_lossy(&out.stdout).contains("library:"));
    assert!(!marketlab_dash::library::meta_path(&dir, "outside.mlrec").exists());
    assert!(
        std::fs::read_dir(&lib).unwrap().count() == 2,
        "the recording and its side file only"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// The inputs of the real reference window (`MARKETLAB_LIVE_REF_*`) pass the guard with the data roots of
/// `--data`, as those of a session of `serve --data` do.
#[test]
fn verify_guards_the_reference_inputs_with_the_roots_of_its_settings() {
    let dir = scratch("verify-cli-guard");
    let inputs = dir.join("inputs");
    std::fs::create_dir_all(&inputs).unwrap();
    let cfg = inputs.join("cfg.yaml");
    std::fs::write(&cfg, "x: 1\n").unwrap();
    let toml = dir.join("dashboard.toml");
    std::fs::write(&toml, format!("extra_roots = [\"{}\"]\n", inputs.display())).unwrap();
    let run = |data: Option<&Path>| {
        let mut c = Command::new(env!("CARGO_BIN_EXE_marketlab-dash"));
        c.arg("--repo-root").arg(repo_root()).args(["verify", "--skip-real"]);
        if let Some(d) = data {
            c.arg("--data").arg(d);
        }
        c.env("MARKETLAB_LIVE_REF_CONFIG", &cfg)
            .env_remove("MARKETLAB_LIVE_REF_BASE_DIR")
            .env_remove("MARKETLAB_LIVE_REF_REPLAY_DIR")
            .output()
            .unwrap()
    };
    let out = run(Some(&toml));
    let text = String::from_utf8_lossy(&out.stdout);
    assert_eq!(
        out.status.code(),
        Some(0),
        "{text}{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(text.contains("2 of 2 reference runs match"), "{text}");
    // with the default settings the same path is refused, unless it happens to lie under one of their roots
    let defaults = marketlab_dash::settings::Settings::default().guard();
    if defaults.check_path(&cfg).is_err() {
        let out = run(None);
        assert_eq!(out.status.code(), Some(2));
        assert!(
            String::from_utf8_lossy(&out.stderr).contains("MARKETLAB_LIVE_REF_CONFIG is refused"),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}
