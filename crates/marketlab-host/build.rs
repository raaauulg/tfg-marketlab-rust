//! Build script: records the compiler version and the git revision of the source tree in the
//! binary, so that run manifests carry provenance without invoking any tool at run time.
//!
//! Both values are provenance only: they never influence the simulation. When `git` or a
//! repository is not available (for example when building from a packaged crate) the revision is
//! recorded as `unknown`.
//!
//! The environment variables `MARKETLAB_RUSTC_VERSION`, `MARKETLAB_GIT_COMMIT` and
//! `MARKETLAB_GIT_DIRTY` (set when building), if present and non-empty, take precedence over the
//! detected values.

use std::path::Path;
use std::process::Command;

fn git(args: &[&str]) -> Option<String> {
    let out = Command::new("git").args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The value of a non-empty environment variable, registering it for re-run.
fn env_override(name: &str) -> Option<String> {
    println!("cargo:rerun-if-env-changed={name}");
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn main() {
    let out = Command::new(std::env::var("RUSTC").unwrap_or_else(|_| "rustc".into()))
        .arg("--version")
        .output();
    let v = out
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .unwrap_or_default();
    let v = env_override("MARKETLAB_RUSTC_VERSION").unwrap_or_else(|| v.trim().to_string());
    println!("cargo:rustc-env=MARKETLAB_RUSTC_VERSION={v}");

    let commit = env_override("MARKETLAB_GIT_COMMIT").unwrap_or_else(|| {
        git(&["rev-parse", "HEAD"])
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "unknown".to_string())
    });
    // `unknown` when the status cannot be read; otherwise `true` if tracked files differ from HEAD.
    let dirty = if let Some(d) = env_override("MARKETLAB_GIT_DIRTY") {
        d
    } else if commit == "unknown" {
        "unknown".to_string()
    } else {
        git(&["status", "--porcelain", "--untracked-files=no"])
            .map(|s| (!s.is_empty()).to_string())
            .unwrap_or_else(|| "unknown".to_string())
    };
    println!("cargo:rustc-env=MARKETLAB_GIT_COMMIT={commit}");
    println!("cargo:rustc-env=MARKETLAB_GIT_DIRTY={dirty}");

    println!("cargo:rerun-if-changed=build.rs");
    if let Some(git_dir) = git(&["rev-parse", "--git-dir"]) {
        for f in ["HEAD", "index"] {
            let p = Path::new(&git_dir).join(f);
            if p.exists() {
                println!("cargo:rerun-if-changed={}", p.display());
            }
        }
    }
}
