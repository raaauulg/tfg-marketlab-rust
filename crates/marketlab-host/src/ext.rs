//! The behaviour sidecar: the public path for **overlays on existing population groups**.
//!
//! A sidecar is a YAML file with `schema: marketlab-behaviours/1`, found at `<config>.ext.yaml`
//! (or at `$MARKETLAB_EXT`, which wins). It names population groups of the main configuration and
//! assigns each a *behaviour*:
//!
//! ```yaml
//! schema: marketlab-behaviours/1
//! groups:
//!   zi:    {behaviour: stale_cancel, cancel_band_ticks: [3, 10]}
//!   noise: {behaviour: set_params, set_params: {min_notional_buffer: {dist: empirical, quantiles: [0.0, 0.01, 0.1]}}}
//! ```
//!
//! The group keeps its hosting from the main configuration (agent ids, latency profile, balances,
//! fees, reference feed); only its strategy is replaced or wrapped. To add a *new agent type* use
//! the [`crate::AgentRegistry`] instead.
//!
//! * [`find_ext_path`], [`load_ext`]: location, schema validation and sha256 of the file bytes.
//! * [`ExtBehaviour`] / [`ExtRegistry`]: the behaviours that can be assigned, by name. The
//!   behaviour crates (for example `marketlab-c99h1`) register theirs in the binary's `main`.
//!   `set_params` is built in.
//! * [`ExtFactory`]: an [`AgentFactory`] that wraps the regular one. Groups not named in the
//!   sidecar are delegated untouched; `set_params` builds the built-in agent with the new
//!   parameters; any other behaviour is built by the [`ExtBehaviour`] registered under that name.
//! * Manifest: the sidecar is recorded as `extensions {path, sha256, doc}`, together with
//!   `extension_diagnostics` and the `flow_fair_diagnostics` entries of the behaviours that
//!   report them.

use crate::factory::{AgentFactory, BuildEnv};
use anyhow::{anyhow, bail, Context, Result};
use marketlab_agents::{parse_min_notional_buffer, AgentEnv, AgentRng};
use marketlab_config::yamlx::parse_yaml_str;
use marketlab_config::{LatencyProfile, ResolvedGroup, ResolvedParams};
use marketlab_core::kernel::{DynAgent, Kernel, ReferenceFeed};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::any::Any;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;

/// The `schema:` value a sidecar file must declare.
pub const SCHEMA: &str = "marketlab-behaviours/1";
/// Environment variable that overrides the sidecar location.
pub const ENV_VAR: &str = "MARKETLAB_EXT";
/// Behaviours the schema knows.
pub const BEHAVIOURS: [&str; 5] = [
    "relocating_mm",
    "stale_cancel",
    "set_params",
    "reactive_splitter",
    "tape_follower",
];
/// Behaviours an [`ExtBehaviour`] implements (`set_params` is built in).
pub const BEHAVIOUR_NAMES: [&str; 4] = ["relocating_mm", "stale_cancel", "reactive_splitter", "tape_follower"];
const SETTABLE: [&str; 3] = ["min_notional_buffer", "basis_ewma_half_life_ms", "price_grid"];

/// Locates the sidecar: `$MARKETLAB_EXT` if set and non-empty (must be a file), else
/// `<config_path>.ext.yaml` (appended to the full file name) if it exists, else `None`.
///
/// # Errors
/// Fails if `$MARKETLAB_EXT` is set but is not a file.
pub fn find_ext_path(config_path: &Path) -> Result<Option<PathBuf>> {
    if let Some(env) = std::env::var_os(ENV_VAR).filter(|v| !v.is_empty()) {
        let p = PathBuf::from(&env);
        if !p.is_file() {
            bail!("{ENV_VAR}={:?} is not a file", env.to_string_lossy());
        }
        return Ok(Some(p));
    }
    let mut side = config_path.as_os_str().to_owned();
    side.push(".ext.yaml");
    let side = PathBuf::from(side);
    Ok(side.is_file().then_some(side))
}

/// A parsed, schema-validated sidecar.
#[derive(Clone, Debug)]
pub struct Ext {
    /// Location of the file.
    pub path: PathBuf,
    /// The whole YAML document (`doc` of the manifest).
    pub doc: Value,
    /// Hex sha256 of the file bytes.
    pub sha256: String,
}

impl Ext {
    /// `{path: <basename>, sha256, doc}` of the manifest.
    pub fn manifest_record(&self) -> Value {
        let name = self
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mut m = Map::new();
        m.insert("path".into(), Value::String(name));
        m.insert("sha256".into(), Value::String(self.sha256.clone()));
        m.insert("doc".into(), self.doc.clone());
        Value::Object(m)
    }

    /// `(group name, spec)` in sidecar order.
    pub fn groups(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.doc["groups"].as_object().into_iter().flat_map(|m| m.iter())
    }
}

/// Parses a sidecar and validates its schema (not the behaviour parameters: those are checked by
/// [`ExtBehaviour::validate`] and [`ExtBehaviour::build`]).
///
/// # Errors
/// Fails if the file cannot be read or does not follow the schema.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn load_ext(path: &Path) -> Result<Ext> {
    let raw = std::fs::read(path).with_context(|| format!("read {}", path.display()))?;
    let text = String::from_utf8(raw.clone()).map_err(|e| anyhow!("{}: not UTF-8: {e}", path.display()))?;
    let doc = parse_yaml_str(&text).with_context(|| format!("{}", path.display()))?;
    let p = path.display();
    let ok = doc
        .as_object()
        .is_some_and(|m| m.get("schema").and_then(|s| s.as_str()) == Some(SCHEMA));
    if !ok {
        bail!("{p}: expected a mapping with schema: {SCHEMA}");
    }
    let root = doc.as_object().unwrap();
    let groups = match root.get("groups") {
        Some(Value::Object(g)) if !g.is_empty() => g,
        _ => bail!("{p}: 'groups' must be a non-empty mapping"),
    };
    let mut unknown: Vec<&String> = root
        .keys()
        .filter(|k| !["schema", "groups", "notes"].contains(&k.as_str()))
        .collect();
    if !unknown.is_empty() {
        unknown.sort();
        bail!("{p}: unknown top-level key(s) {unknown:?}");
    }
    for (name, spec) in groups {
        let beh = spec
            .as_object()
            .and_then(|m| m.get("behaviour"))
            .and_then(|b| b.as_str())
            .filter(|b| BEHAVIOURS.contains(b));
        let Some(beh) = beh else {
            bail!("{p}: group {name:?}: behaviour must be one of {BEHAVIOURS:?}");
        };
        let spec = spec.as_object().unwrap();
        let sp = spec.get("set_params").filter(|v| !v.is_null());
        if beh == "reactive_splitter" || beh == "tape_follower" {
            if sp.is_some() {
                bail!("{p}: group {name:?}: set_params is not allowed with {beh}");
            }
            continue;
        }
        match sp {
            Some(sp) => {
                let bad = beh == "relocating_mm"
                    || !sp.is_object()
                    || sp.as_object().unwrap().keys().any(|k| !SETTABLE.contains(&k.as_str()));
                if bad {
                    bail!("{p}: group {name:?}: set_params must be a mapping of {SETTABLE:?} (not with relocating_mm)");
                }
            }
            None if beh == "set_params" => bail!("{p}: group {name:?}: behaviour set_params needs set_params"),
            None => {}
        }
    }
    Ok(Ext {
        path: path.to_path_buf(),
        doc,
        sha256: hex::encode(Sha256::digest(&raw)),
    })
}

// ------------------------------------------------------------------------------ behaviours

/// What an [`ExtBehaviour`] receives to build the agent of one `(group, replica)`.
pub struct ExtBuildCtx<'a> {
    /// The built-in group (hosting, params as the config resolved them).
    pub group: &'a ResolvedGroup,
    /// The group's sidecar mapping exactly as written in the YAML (`behaviour` included; integers
    /// stay integers). For `stale_cancel` the `set_params` key is removed.
    pub spec: &'a Value,
    /// Index of the agent inside its group.
    pub replica: u64,
    /// Global agent id.
    pub agent_id: i64,
    /// Run-level inputs: seed, start price, symbol, config, resolved population, replay tape.
    pub env: &'a BuildEnv<'a>,
    /// Environment of the built-in agents (symbol constants, shared V).
    pub agent_env: &'a AgentEnv,
    /// The global seed of the run.
    pub seed: u64,
    /// `stream_rng(seed, group, replica, <ExtBehaviour::stream>)`: `relocating_mm`,
    /// `reactive_splitter`, `tape_follower` (and `fast_tracking` for a stale_cancel with FT).
    /// Draw the construction values first, then use it for the run.
    pub rng: AgentRng,
    /// The group's latency profile as configured (e.g. the RMM's feed delay reads `fast`).
    pub latency: &'a LatencyProfile,
    /// First `reference_feed_symbol` of the population, e.g. `BTCUSDT-PERP`.
    pub feed_symbol: Option<&'a str>,
    /// For wrappers ([`ExtBehaviour::wraps_builtin`]): the built-in agent, already built (with the
    /// group's `set_params` applied). `None` for replacements.
    pub inner: Option<Box<dyn DynAgent>>,
}

/// The agent a behaviour built, plus its diagnostics handle.
pub struct ExtBuilt {
    /// The agent to host.
    pub agent: Box<dyn DynAgent>,
    /// Diagnostics handle, read after the run.
    pub diag: Option<Rc<dyn ExtDiag>>,
}

/// Diagnostics of one agent, shared with the factory (read after the run).
pub trait ExtDiag {
    /// The agent's contribution to `extension_diagnostics[group]` (summed key by key over the
    /// group's agents; the factory adds `"agents": n`).
    fn diagnostics(&self) -> Vec<(String, i64)>;
    /// `flow_fair_diagnostics` entry of this agent (`str(agent_id)` -> value), for behaviours that
    /// report one.
    fn flow_fair(&self) -> Option<Value> {
        None
    }
}

/// One sidecar behaviour. Registered by name in the [`ExtRegistry`].
pub trait ExtBehaviour {
    /// `relocating_mm`, `stale_cancel`, `reactive_splitter` or `tape_follower`.
    fn name(&self) -> &str;
    /// Name of the `stream_rng` stream of the agent (default: the behaviour name; `stale_cancel`
    /// returns `"fast_tracking"`).
    fn stream(&self) -> &str {
        self.name()
    }
    /// Config-independent checks of the group's mapping (load time).
    ///
    /// # Errors
    /// Returns an error describing the invalid key.
    fn validate(&self, _group: &str, _spec: &Value) -> Result<()> {
        Ok(())
    }
    /// A wrapper gets the built-in agent in [`ExtBuildCtx::inner`]; a replacement does not (the
    /// built-in is not even built).
    fn wraps_builtin(&self) -> bool {
        false
    }
    /// The group needs a perpetual reference feed although its config has no `reference_tape`
    /// (`reactive_splitter`; `stale_cancel` with fast tracking).
    fn needs_reference_feed(&self, _group: &ResolvedGroup, _spec: &Value) -> bool {
        false
    }
    /// Builds the agent. Called in agent-id order.
    ///
    /// # Errors
    /// Fails if the group mapping is invalid for this behaviour.
    fn build(&mut self, ctx: ExtBuildCtx<'_>) -> Result<ExtBuilt>;
}

/// Behaviours by name.
#[derive(Default)]
pub struct ExtRegistry {
    entries: Vec<Box<dyn ExtBehaviour>>,
}

impl ExtRegistry {
    /// An empty registry.
    pub fn new() -> Self {
        Self::default()
    }
    /// Registers a behaviour under its [`ExtBehaviour::name`].
    ///
    /// # Errors
    /// Fails if the name is not one of [`BEHAVIOUR_NAMES`] or is already registered.
    pub fn register(&mut self, b: Box<dyn ExtBehaviour>) -> Result<()> {
        let n = b.name().to_string();
        if !BEHAVIOUR_NAMES.contains(&n.as_str()) {
            bail!("ext behaviour {n:?} is not one of {BEHAVIOUR_NAMES:?}");
        }
        if self.get(&n).is_some() {
            bail!("ext behaviour {n:?} is already registered");
        }
        self.entries.push(b);
        Ok(())
    }
    /// The behaviour registered under `name`.
    pub fn get(&self, name: &str) -> Option<&dyn ExtBehaviour> {
        self.entries.iter().find(|b| b.name() == name).map(|b| &**b)
    }
    fn index(&self, name: &str) -> Option<usize> {
        self.entries.iter().position(|b| b.name() == name)
    }
    /// Registered behaviour names, in registration order.
    pub fn names(&self) -> Vec<&str> {
        self.entries.iter().map(|b| b.name()).collect()
    }
}

// ------------------------------------------------------------------------------ factory

struct GroupExt {
    behaviour: String,
    /// Mapping handed to the behaviour (`set_params` removed for stale_cancel).
    spec: Value,
    set_params: Option<Map<String, Value>>,
}

/// [`AgentFactory`] over another one, applying the sidecar.
pub struct ExtFactory {
    inner: Box<dyn AgentFactory>,
    ext: Ext,
    registry: ExtRegistry,
    groups: HashMap<String, GroupExt>,
    feed_symbol: Option<String>,
    /// `(group name, agent id, diag)` in build order.
    diags: Vec<(String, i64, Rc<dyn ExtDiag>)>,
}

impl ExtFactory {
    /// Checks that every non-`set_params` behaviour of the sidecar is registered and runs the
    /// behaviours' own `validate`. A missing behaviour is "ext behaviour not registered".
    ///
    /// # Errors
    /// Fails on an unregistered behaviour or an invalid group mapping.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn new(inner: Box<dyn AgentFactory>, ext: Ext, registry: ExtRegistry) -> Result<Self> {
        let mut groups = HashMap::new();
        for (name, spec) in ext.groups() {
            let beh = spec["behaviour"].as_str().unwrap_or_default().to_string();
            let set_params = spec
                .get("set_params")
                .and_then(|v| v.as_object())
                .filter(|m| !m.is_empty())
                .cloned();
            let mut spec = spec.clone();
            if beh == "stale_cancel" {
                spec.as_object_mut().unwrap().remove("set_params");
            }
            if beh != "set_params" {
                let b = registry.get(&beh).ok_or_else(|| {
                    anyhow!(
                        "{}: group {name:?}: ext behaviour not registered: {beh:?} (registered: {:?})",
                        ext.path.display(),
                        registry.names()
                    )
                })?;
                b.validate(name, &spec)
                    .with_context(|| format!("{}: group {name:?}", ext.path.display()))?;
            }
            groups.insert(
                name.clone(),
                GroupExt {
                    behaviour: beh,
                    spec,
                    set_params,
                },
            );
        }
        Ok(ExtFactory {
            inner,
            ext,
            registry,
            groups,
            feed_symbol: None,
            diags: Vec::new(),
        })
    }

    /// The loaded sidecar.
    pub fn ext(&self) -> &Ext {
        &self.ext
    }

    /// `extension_diagnostics`: `{group: {key: sum, ..., "agents": n}}`.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn extension_diagnostics(&self) -> Map<String, Value> {
        let mut out: Map<String, Value> = Map::new();
        for (group, _, d) in &self.diags {
            let total = out
                .entry(group.clone())
                .or_insert_with(|| Value::Object(Map::new()))
                .as_object_mut()
                .unwrap();
            for (k, v) in d.diagnostics() {
                let cur = total.get(&k).and_then(|x| x.as_i64()).unwrap_or(0);
                total.insert(k, Value::from(cur + v));
            }
            let n = total.get("agents").and_then(|x| x.as_i64()).unwrap_or(0);
            total.insert("agents".into(), Value::from(n + 1));
        }
        out
    }
}

impl AgentFactory for ExtFactory {
    fn custom_agent_types(&self) -> Option<&dyn marketlab_config::CustomAgentTypes> {
        self.inner.custom_agent_types()
    }

    fn shared_process(&mut self, env: &BuildEnv) -> Result<Option<Rc<dyn Any>>> {
        let fund = self.inner.shared_process(env)?;
        let mut missing: Vec<&String> = self
            .groups
            .keys()
            .filter(|g| !env.resolved.groups.iter().any(|x| &x.name == *g))
            .collect();
        if !missing.is_empty() {
            missing.sort();
            bail!("extension names unknown population group(s) {missing:?}");
        }
        self.feed_symbol = env.resolved.groups.iter().find_map(|g| g.reference_feed_symbol.clone());
        // set_params, in population order, before any agent is built
        for g in &env.resolved.groups {
            let Some(sp) = self.groups.get(&g.name).and_then(|e| e.set_params.as_ref()) else {
                continue;
            };
            for (key, raw) in sp {
                match key.as_str() {
                    "min_notional_buffer" => {
                        if !matches!(g.params, ResolvedParams::ZeroIntelligence(_) | ResolvedParams::Noise(_)) {
                            bail!(
                                "set_params: group {:?}: {} has no \"min_notional_buffer\"",
                                g.name,
                                g.kind.name()
                            );
                        }
                        let buf = parse_min_notional_buffer(raw)
                            .with_context(|| format!("set_params: group {:?}", g.name))?;
                        let aenv = self
                            .inner
                            .agent_env()
                            .ok_or_else(|| anyhow!("set_params needs the built-in agents' environment"))?;
                        aenv.set_min_notional_buffer(&g.name, Arc::new(buf));
                    }
                    other => bail!(
                        "set_params: group {:?}: {other:?} is not supported (only min_notional_buffer can be set)",
                        g.name
                    ),
                }
            }
        }
        Ok(fund)
    }

    fn build(
        &mut self,
        group: &ResolvedGroup,
        replica: u64,
        agent_id: i64,
        env: &BuildEnv,
    ) -> Result<Box<dyn DynAgent>> {
        let Some(ge) = self.groups.get(&group.name) else {
            return self.inner.build(group, replica, agent_id, env);
        };
        if ge.behaviour == "set_params" {
            return self.inner.build(group, replica, agent_id, env);
        }
        let idx = self
            .registry
            .index(&ge.behaviour)
            .ok_or_else(|| anyhow!("ext behaviour not registered: {:?}", ge.behaviour))?;
        let wraps = self.registry.entries[idx].wraps_builtin();
        let needs_feed = self.registry.entries[idx].needs_reference_feed(group, &ge.spec);
        if needs_feed && self.feed_symbol.is_none() && group.reference_feed_symbol.is_none() {
            bail!(
                "group {:?}: {} needs a perpetual reference feed (no group enables a reference_tape)",
                group.name,
                ge.behaviour
            );
        }
        let inner = if wraps {
            Some(self.inner.build(group, replica, agent_id, env)?)
        } else {
            None
        };
        let aenv = self
            .inner
            .agent_env()
            .ok_or_else(|| anyhow!("the sidecar needs the built-in agents' environment"))?;
        let stream = self.registry.entries[idx].stream().to_string();
        let latency = env
            .config
            .latency
            .resolve(&group.latency)
            .context("unknown latency profile")?;
        let ge = self.groups.get(&group.name).unwrap();
        let ctx = ExtBuildCtx {
            group,
            spec: &ge.spec,
            replica,
            agent_id,
            env,
            agent_env: &aenv,
            seed: env.seed,
            rng: AgentRng::Real(marketlab_core::rng::stream_rng(env.seed, &group.name, replica, &stream)),
            latency,
            feed_symbol: self.feed_symbol.as_deref(),
            inner,
        };
        let built = self.registry.entries[idx]
            .build(ctx)
            .with_context(|| format!("sidecar behaviour {:?}, group {:?}", ge.behaviour, group.name))?;
        if let Some(d) = built.diag {
            self.diags.push((group.name.clone(), agent_id, d));
        }
        Ok(built.agent)
    }

    fn agent_env(&self) -> Option<Rc<AgentEnv>> {
        self.inner.agent_env()
    }

    fn extra_reference_feed(&self, group: &ResolvedGroup) -> Option<String> {
        if let Some(s) = self.inner.extra_reference_feed(group) {
            return Some(s);
        }
        let ge = self.groups.get(&group.name)?;
        if ge.behaviour == "set_params" {
            return None;
        }
        let b = self.registry.get(&ge.behaviour)?;
        if b.needs_reference_feed(group, &ge.spec) {
            return group.reference_feed_symbol.clone().or_else(|| self.feed_symbol.clone());
        }
        None
    }

    fn reference_feeds(&mut self, env: &BuildEnv) -> Result<Vec<ReferenceFeed>> {
        self.inner.reference_feeds(env)
    }

    fn manifest_extra(&mut self, kernel: &Kernel, env: &BuildEnv) -> Result<Map<String, Value>> {
        let mut m = self.inner.manifest_extra(kernel, env)?;
        // flow_fair_diagnostics: the built-in market makers' entries plus the behaviours', by agent id
        let mut ff: Vec<(i64, String, Value)> = Vec::new();
        if let Some(Value::Object(prev)) = m.get("flow_fair_diagnostics") {
            for (k, v) in prev {
                ff.push((k.parse().unwrap_or(i64::MAX), k.clone(), v.clone()));
            }
        }
        for (_, id, d) in &self.diags {
            if let Some(v) = d.flow_fair() {
                ff.push((*id, id.to_string(), v));
            }
        }
        if !ff.is_empty() {
            ff.sort_by_key(|(i, _, _)| *i);
            m.insert(
                "flow_fair_diagnostics".into(),
                Value::Object(ff.into_iter().map(|(_, k, v)| (k, v)).collect()),
            );
        }
        m.insert("extensions".into(), self.ext.manifest_record());
        m.insert(
            "extension_diagnostics".into(),
            Value::Object(self.extension_diagnostics()),
        );
        Ok(m)
    }

    fn write_extra_outputs(&mut self, run_dir: &Path, kernel: &Kernel, env: &BuildEnv) -> Result<()> {
        self.inner.write_extra_outputs(run_dir, kernel, env)
    }
}
