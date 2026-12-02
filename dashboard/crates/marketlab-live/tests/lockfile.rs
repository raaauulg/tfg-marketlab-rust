//! Test 12: every package that both this workspace's lock file and the simulator's lock file resolve
//! is the same package: same version, same source, same checksum.
//!
//! The check is on packages, not on the dependency graph. For every name that appears in both lock
//! files, each version locked here must also be locked by the simulator, with the same source and
//! checksum. Packages whose name only this workspace locks (the server's `axum`, `tokio-tungstenite`
//! and the like, and whatever they pull in, such as `futures-sink`) are allowed. The dependency edges
//! may differ: a feature enabled here can give a shared package one more dependency than it has in
//! the simulator (`axum`'s `ws` turns on `futures-util/sink` through `tokio-tungstenite`, while the
//! simulator only locks `futures-util` through `js-sys`, for wasm targets, never compiled on Linux).
//! The edges that differ along the dependencies of the simulator crates are printed for information.
//!
//! The lock file is not what guarantees the bit-for-bit reproduction of the reference model (the
//! initial liquidity draws from `rand` and `rand_distr`, for instance): the hash tests do. This test
//! keeps the two lock files from drifting apart on the code they share, so that a hash failure, if it
//! ever happens, is not explained by a different version of a shared crate.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// The simulator crates this workspace builds on.
const SIMULATOR_CRATES: [&str; 7] = [
    "marketlab-core",
    "marketlab-config",
    "marketlab-agents",
    "marketlab-agents-mm",
    "marketlab-agents-resting",
    "marketlab-host",
    "marketlab-c99h1",
];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Package {
    source: Option<String>,
    checksum: Option<String>,
    /// Dependency entries as written: `name`, `name version` or `name version (source)`.
    dependencies: Vec<String>,
}

type Lock = BTreeMap<(String, String), Package>;

fn quoted(line: &str) -> String {
    let start = line.find('"').expect("quoted value") + 1;
    let end = line.rfind('"').expect("quoted value");
    line[start..end].to_string()
}

fn parse_lock(path: &Path) -> Lock {
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    let mut lock = Lock::new();
    let mut current: Option<((String, String), Package)> = None;
    let (mut name, mut in_package, mut in_deps) = (String::new(), false, false);
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            // a new table: `[[package]]` or anything else (`[metadata]`); the header lines of the file
            // (`version = 4`) come before the first table
            if let Some((key, pkg)) = current.take() {
                lock.insert(key, pkg);
            }
            in_package = line == "[[package]]";
            in_deps = false;
        } else if !in_package {
            continue;
        } else if let Some(rest) = line.strip_prefix("name = ") {
            name = quoted(rest);
        } else if let Some(rest) = line.strip_prefix("version = ") {
            current = Some(((name.clone(), quoted(rest)), Package::default()));
        } else if let Some(rest) = line.strip_prefix("source = ") {
            current.as_mut().expect("package").1.source = Some(quoted(rest));
        } else if let Some(rest) = line.strip_prefix("checksum = ") {
            current.as_mut().expect("package").1.checksum = Some(quoted(rest));
        } else if line == "dependencies = [" {
            in_deps = true;
        } else if line == "]" {
            in_deps = false;
        } else if in_deps {
            current.as_mut().expect("package").1.dependencies.push(quoted(line));
        }
    }
    if let Some((key, pkg)) = current.take() {
        lock.insert(key, pkg);
    }
    lock
}

/// The `(name, version)` a dependency entry of a lock file refers to.
fn resolve(lock: &Lock, entry: &str) -> (String, String) {
    let mut parts = entry.split(' ');
    let name = parts.next().expect("dependency name");
    match parts.next() {
        Some(version) => (name.to_string(), version.to_string()),
        None => {
            let mut versions = lock.keys().filter(|(n, _)| n == name);
            let only = versions
                .next()
                .unwrap_or_else(|| panic!("{name}: not in the lock file"));
            assert!(versions.next().is_none(), "{name}: ambiguous dependency entry");
            only.clone()
        }
    }
}

#[test]
fn shared_packages_resolve_as_in_the_simulator_lock() {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let ours = parse_lock(&workspace.join("Cargo.lock"));
    let theirs = parse_lock(&workspace.join("../Cargo.lock"));
    assert!(ours.len() > 50 && theirs.len() > 50, "both lock files were parsed");

    let mut pending: Vec<(String, String)> = Vec::new();
    for name in SIMULATOR_CRATES {
        let mut versions = ours.keys().filter(|(n, _)| n == name);
        pending.push(
            versions
                .next()
                .unwrap_or_else(|| panic!("{name}: not in this workspace's lock"))
                .clone(),
        );
        assert!(versions.next().is_none(), "{name}: more than one version");
    }
    // the packages: every version locked here of a name the simulator also locks is locked there too,
    // identically
    let mut problems: Vec<String> = Vec::new();
    let mut shared = 0usize;
    for ((name, version), mine) in &ours {
        if !theirs.keys().any(|(n, _)| n == name) {
            continue; // only this workspace locks it
        }
        match theirs.get(&(name.clone(), version.clone())) {
            Some(reference) => {
                shared += 1;
                if (&mine.source, &mine.checksum) != (&reference.source, &reference.checksum) {
                    problems.push(format!("{name} {version}: different source or checksum"));
                }
            }
            None => {
                let versions: Vec<&str> = theirs
                    .keys()
                    .filter(|(n, _)| n == name)
                    .map(|(_, v)| v.as_str())
                    .collect();
                problems.push(format!(
                    "{name} {version}: the simulator locks {name} {}",
                    versions.join(", ")
                ));
            }
        }
    }

    // the edges, for information: walk the dependencies of the simulator crates here and report where
    // they differ from the simulator's
    let mut seen: BTreeSet<(String, String)> = BTreeSet::new();
    let mut edges: Vec<String> = Vec::new();
    while let Some(key) = pending.pop() {
        if !seen.insert(key.clone()) {
            continue;
        }
        let (name, version) = &key;
        let mine = &ours[&key];
        for entry in &mine.dependencies {
            pending.push(resolve(&ours, entry));
        }
        let Some(reference) = theirs.get(&key) else {
            continue; // only here: allowed, and checked above if its name is shared
        };
        // the simulator's lock may list more dependencies (the dev-dependencies of its own members):
        // only the ones this workspace adds or resolves differently are reported
        let reference_deps: BTreeMap<String, String> =
            reference.dependencies.iter().map(|d| resolve(&theirs, d)).collect();
        for entry in &mine.dependencies {
            let (dep, dep_version) = resolve(&ours, entry);
            match reference_deps.get(&dep) {
                Some(v) if *v == dep_version => {}
                Some(v) => edges.push(format!(
                    "{name} {version}: depends on {dep} {dep_version}, simulator on {v}"
                )),
                None => edges.push(format!("{name} {version}: depends on {dep}, the simulator's does not")),
            }
        }
    }
    if !edges.is_empty() {
        println!(
            "dependency edges that differ from the simulator's (allowed):\n{}",
            edges.join("\n")
        );
    }
    assert!(
        seen.len() > 50,
        "the simulator crates reach their third-party dependencies"
    );
    assert!(shared > 50, "the two lock files share their third-party packages");
    assert!(problems.is_empty(), "lock files diverge:\n{}", problems.join("\n"));
}
