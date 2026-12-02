//! Loading of the effective configuration and of the behaviour sidecar of a world.
//!
//! The simulator reads every path of a configuration relative to the working directory. A server
//! cannot change its working directory per session, so the configuration is read into a YAML value,
//! its relative paths are rewritten to absolute ones against a base directory, and the value is then
//! parsed and validated by the reader of the simulator ([`Config::parse_with`]). Overrides are applied
//! to the value at the same point, so the validation always runs on what is simulated.
//!
//! Keys of a simulation configuration that hold a path (found by reading `marketlab-config`):
//!
//! * `run.symbol_config`: the symbol filters file (`model.rs`, `RunConfig::parse`).
//! * every mapping with the two string keys `path` and `sha256` inside `population`: the file
//!   references (`group.rs`, `FileRef::parse`: `intensity_coupling`, `metaorders.aggressor_sizes`,
//!   `inputs`, `aggressor_sizes`, `arb_conditional`, `renewal_by_move`), the empirical distributions
//!   (`model.rs`, `DistSpec::parse`: `{dist: empirical, path, sha256}`) and `gap_conditioning`
//!   (`group.rs`, `parse_gap_conditioning`).
//!
//! `fundamental.replay.files[].name` is a file name inside the replay directory, not a path, and the
//! `*_provenance` blocks and `SymbolConfig::source_file` are never opened.

use crate::spec::WorldSpec;
use anyhow::{Context, Result};
use marketlab_config::yamlx::load_yaml_file;
use marketlab_config::{Config, CustomAgentTypes};
use marketlab_host::ext::{load_ext, Ext, SCHEMA};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// Schema name of the research sidecars. A sidecar that declares it is loaded through a copy whose
/// schema line names [`SCHEMA`]; the two schemas are the same format (the equivalence is recorded in
/// `release/v1.1/BUILD.txt` of the simulator repository, lines 31-34).
pub const SIDECAR_SCHEMA_ALIAS: &str = "lane-a-ext/1";

/// `text` made absolute against `base` (unchanged when it already is absolute).
fn absolutize(base: &Path, text: &str) -> String {
    let p = Path::new(text);
    if p.is_absolute() {
        text.to_string()
    } else {
        base.join(p).to_string_lossy().into_owned()
    }
}

fn absolutize_file_refs(v: &mut Value, base: &Path, rewritten: &mut Vec<String>) {
    match v {
        Value::Object(m) => {
            let is_file_ref =
                m.get("path").is_some_and(Value::is_string) && m.get("sha256").is_some_and(Value::is_string);
            if is_file_ref {
                let old = m["path"].as_str().unwrap_or_default().to_string();
                let new = absolutize(base, &old);
                if new != old {
                    rewritten.push(old);
                    m.insert("path".into(), Value::String(new));
                }
            }
            for (_, child) in m.iter_mut() {
                absolutize_file_refs(child, base, rewritten);
            }
        }
        Value::Array(a) => {
            for child in a {
                absolutize_file_refs(child, base, rewritten);
            }
        }
        _ => {}
    }
}

/// Rewrites every relative path of a simulation configuration (see the module documentation for the
/// keys) to an absolute one against `base`. Returns the relative paths that were rewritten, in
/// document order.
pub fn absolutize_paths(config: &mut Value, base: &Path) -> Vec<String> {
    let mut rewritten = Vec::new();
    if let Some(Value::String(s)) = config.get("run").and_then(|r| r.get("symbol_config")) {
        let old = s.clone();
        let new = absolutize(base, &old);
        if new != old {
            rewritten.push(old);
            config["run"]["symbol_config"] = Value::String(new);
        }
    }
    if let Some(population) = config.get_mut("population") {
        absolutize_file_refs(population, base, &mut rewritten);
    }
    rewritten
}

/// The base directory of `spec` as an absolute path, if it has one.
///
/// # Errors
/// Fails if a relative base directory cannot be made absolute (no working directory).
pub fn base_dir(spec: &WorldSpec) -> Result<Option<PathBuf>> {
    spec.base_dir
        .as_deref()
        .map(|b| std::path::absolute(b).with_context(|| format!("base directory {}", b.display())))
        .transpose()
}

/// `path` resolved against the base directory of `spec` (unchanged when absolute or without a base).
///
/// # Errors
/// Fails if the base directory cannot be made absolute.
pub fn resolve_path(spec: &WorldSpec, path: &Path) -> Result<PathBuf> {
    Ok(match base_dir(spec)? {
        Some(base) if path.is_relative() => base.join(path),
        _ => path.to_path_buf(),
    })
}

/// The effective configuration of `spec` as a YAML value: the base configuration with its paths made
/// absolute against the base directory and the overrides applied. Parsing this value with
/// [`parse_config`] gives the configuration the world runs.
///
/// # Errors
/// Fails if the file cannot be read or is not valid YAML.
pub fn effective_config_value(spec: &WorldSpec) -> Result<Value> {
    let path = resolve_path(spec, &spec.base_config)?;
    let mut value = load_yaml_file(&path)?;
    if let Some(base) = base_dir(spec)? {
        absolutize_paths(&mut value, &base);
    }
    if !spec.overrides.is_identity() {
        let model = crate::model::get(spec.model)?;
        for (id, &v) in &spec.overrides.values {
            model.patch_config(id, v, &mut value)?;
        }
    }
    Ok(value)
}

/// Applies the sidecar part of the overrides of `spec` to a loaded sidecar. Without a patch the sidecar is
/// left exactly as loaded; with one, its document is patched and [`Ext::sha256`] becomes the digest of
/// the patched document as compact JSON (the file on disk is no longer what is simulated).
///
/// # Errors
/// Fails if a parameter patches a key the sidecar lacks.
pub fn patch_sidecar(spec: &WorldSpec, ext: &mut Ext) -> Result<()> {
    let mut patched = false;
    if spec.overrides.is_identity() {
        return Ok(());
    }
    let model = crate::model::get(spec.model)?;
    for (id, &v) in &spec.overrides.values {
        let d = model
            .param(id)
            .with_context(|| format!("unknown parameter {id:?} of model {}", model.id()))?;
        if matches!(d.target, crate::params::Target::Sidecar | crate::params::Target::Both) {
            model.patch_sidecar(id, v, &mut ext.doc)?;
            patched = true;
        }
    }
    if patched {
        use sha2::{Digest, Sha256};
        ext.sha256 = hex::encode(Sha256::digest(serde_json::to_vec(&ext.doc)?));
    }
    Ok(())
}

/// Parses and validates an effective configuration value with the reader of the simulator.
///
/// # Errors
/// Fails if the configuration is invalid; the message names the offending key.
pub fn parse_config(value: &Value, types: Option<&dyn CustomAgentTypes>, origin: &Path) -> Result<Config> {
    Config::parse_with(value, types).with_context(|| format!("invalid simulation config {}", origin.display()))
}

/// The text of a sidecar with a top-level `schema: lane-a-ext/1` line renamed to the schema of the
/// simulator; `None` when the sidecar does not use the alias. Nothing else in the text changes.
pub fn rename_schema_alias(text: &str) -> Option<String> {
    let mut changed = false;
    let mut out = String::with_capacity(text.len() + 16);
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        let is_alias = body
            .strip_prefix("schema:")
            .map(|rest| rest.trim().trim_matches(['"', '\'']))
            .is_some_and(|value| value == SIDECAR_SCHEMA_ALIAS);
        if is_alias && !changed {
            changed = true;
            out.push_str("schema: ");
            out.push_str(SCHEMA);
            out.push_str(&line[body.len()..]);
        } else {
            out.push_str(line);
        }
    }
    changed.then_some(out)
}

/// A directory of this process under the temporary directory, created with a fresh name and mode 0700
/// (creation fails rather than reuse anything that exists, a symbolic link included), removed with its
/// contents when dropped.
struct PrivateTempDir {
    path: PathBuf,
}

impl PrivateTempDir {
    fn create() -> Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let base = std::env::temp_dir();
        let mut last_err = None;
        for _ in 0..16 {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.subsec_nanos());
            let path = base.join(format!(
                "marketlab-live-{}-{}-{nanos:09}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            match std::fs::DirBuilder::new().mode(0o700).create(&path) {
                Ok(()) => return Ok(PrivateTempDir { path }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => last_err = Some(e),
                Err(e) => return Err(e).with_context(|| format!("create {}", path.display())),
            }
        }
        Err(last_err.expect("16 attempts")).context("create a private temporary directory")
    }
}

impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Loads a behaviour sidecar with the loader of the simulator ([`load_ext`]). A sidecar that declares
/// the research schema [`SIDECAR_SCHEMA_ALIAS`] is loaded through a temporary copy whose schema line
/// is renamed, written into a private directory of the process created for it (see
/// `PrivateTempDir`); the copy and its directory are deleted before returning. [`Ext::path`] keeps
/// naming the original file and [`Ext::sha256`] is the digest of the copy that was parsed.
///
/// # Errors
/// Fails if the file cannot be read, the copy cannot be written or the sidecar does not follow the
/// schema.
pub fn load_sidecar(path: &Path) -> Result<Ext> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    let Some(renamed) = rename_schema_alias(&text) else {
        return load_ext(path);
    };
    let dir = PrivateTempDir::create()?;
    let copy = dir.path.join("sidecar.ext.yaml");
    {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&copy)
            .with_context(|| format!("create {}", copy.display()))?;
        f.write_all(renamed.as_bytes())
            .with_context(|| format!("write {}", copy.display()))?;
    }
    let loaded = load_ext(&copy);
    drop(dir);
    let mut ext = loaded.with_context(|| format!("sidecar {} (schema line renamed)", path.display()))?;
    ext.path = path.to_path_buf();
    Ok(ext)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rewrites_only_relative_paths_of_file_references() {
        let mut v = json!({
            "run": {"symbol_config": "configs/symbols/X.yaml"},
            "fundamental": {"replay": {"files": [{"name": "a.zip", "sha256": "00"}]}},
            "population": [
                {"name": "zi", "params": {
                    "size": {"dist": "empirical", "path": "inputs/a.json", "sha256": "11"},
                    "intensity_coupling": {"path": "/abs/b.json", "sha256": "22"},
                    "metaorders": {"aggressor_sizes": {"path": "inputs/c.json", "sha256": "33"}},
                    "other": {"path": "not/a/file/ref"}
                }}
            ]
        });
        let rewritten = absolutize_paths(&mut v, Path::new("/base"));
        assert_eq!(rewritten, ["configs/symbols/X.yaml", "inputs/a.json", "inputs/c.json"]);
        assert_eq!(v["run"]["symbol_config"], "/base/configs/symbols/X.yaml");
        let p = &v["population"][0]["params"];
        assert_eq!(p["size"]["path"], "/base/inputs/a.json");
        assert_eq!(p["intensity_coupling"]["path"], "/abs/b.json");
        assert_eq!(p["metaorders"]["aggressor_sizes"]["path"], "/base/inputs/c.json");
        assert_eq!(p["other"]["path"], "not/a/file/ref");
        assert_eq!(v["fundamental"]["replay"]["files"][0]["name"], "a.zip");
    }

    #[test]
    fn private_temporary_directories_are_fresh_and_removed() {
        use std::os::unix::fs::PermissionsExt;
        let (a, b) = (PrivateTempDir::create().unwrap(), PrivateTempDir::create().unwrap());
        assert_ne!(a.path, b.path);
        let mode = std::fs::metadata(&a.path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        std::fs::write(a.path.join("x"), "y").unwrap();
        let path = a.path.clone();
        drop(a);
        assert!(!path.exists(), "removed with its contents");
    }

    #[test]
    fn schema_alias_is_renamed_once_and_only_at_top_level() {
        let text =
            "# c\nschema: lane-a-ext/1\ngroups:\n  a: {behaviour: set_params}\nnotes: \"schema: lane-a-ext/1\"\n";
        let out = rename_schema_alias(text).unwrap();
        assert_eq!(
            out,
            "# c\nschema: marketlab-behaviours/1\ngroups:\n  a: {behaviour: set_params}\nnotes: \"schema: lane-a-ext/1\"\n"
        );
        assert!(rename_schema_alias("schema: marketlab-behaviours/1\ngroups: {}\n").is_none());
        assert_eq!(
            rename_schema_alias("schema: 'lane-a-ext/1'\r\nx: 1\r\n").unwrap(),
            "schema: marketlab-behaviours/1\r\nx: 1\r\n"
        );
    }
}
