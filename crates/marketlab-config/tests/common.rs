//! Shared helpers: the configs use repo-relative paths, so every test runs from the repo root.
#![allow(dead_code)]

use std::path::{Path, PathBuf};

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .expect("repo root")
}

pub fn enter_repo() -> PathBuf {
    let root = repo_root();
    std::env::set_current_dir(&root).expect("chdir to repo root");
    root
}

/// Every simulation YAML under `configs/` (files without `population:` and the symbol configs are skipped), as
/// repo-relative paths in sorted order.
pub fn simulation_yaml_files() -> Vec<String> {
    let root = enter_repo();
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                walk(&p, out);
            } else if p.extension().is_some_and(|x| x == "yaml") {
                out.push(p);
            }
        }
    }
    let mut all = Vec::new();
    walk(&root.join("configs"), &mut all);
    let mut files = Vec::new();
    for p in all {
        let rel = p.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        if rel.starts_with("configs/symbols/") {
            continue;
        }
        if std::fs::read_to_string(&p).unwrap_or_default().contains("population:") {
            files.push(rel);
        }
    }
    files.sort();
    files
}
