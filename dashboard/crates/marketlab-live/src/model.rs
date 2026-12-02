//! The registry of models: what a model of the market brings to a world besides its configuration.
//!
//! A model is a population of agents on the core of the simulator (`marketlab-core`). The configuration
//! (`*.yaml`) and the behaviour sidecar (`*.ext.yaml`) say which agents and with what parameters; the model
//! says which agent types and behaviours exist, which parameters a person may change and how, which presets
//! it offers and which runs pin its hashes. Every world names its model ([`crate::WorldSpec::model`]), and the
//! build asks the registry for it:
//!
//! * [`Model::register`]: the agent types (`AgentRegistry`) and behaviours (`ExtRegistry`) the model adds to the
//!   simulator's. The reference model (C99H1) adds behaviours only; version 1.1 also adds agent types.
//! * [`Model::catalog`], [`Model::check`], [`Model::read`], [`Model::patch_config`], [`Model::patch_sidecar`]:
//!   the parameters of the Laboratorio (ranges, validated domain, the keys of the configuration and of the
//!   sidecar each one patches, the rules a value must keep).
//! * [`Model::presets`]: the sessions it can be started from, as inputs that the host resolves.
//! * [`Model::references`]: the pure worlds whose `log_hash`, `economic_hash` and event count are pinned.
//!
//! The registry is a fixed list ([`all`]); an experimental model is registered like any other and the host
//! decides whether to offer it ([`Model::experimental`]). Parameter ids are global: two models that share a
//! parameter give it the same meaning, and a parameter a model does not have is simply not in its catalogue.

use crate::params::{self, ParamDef, Target};
use crate::reference::{self, RealWindowPaths, Reference};
use anyhow::{bail, Result};
use marketlab_host::ext::ExtRegistry;
use marketlab_host::AgentRegistry;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Id of the reference model (version 1.0), the model of a world that names none.
pub const DEFAULT_MODEL: &str = "c99h1";

/// What a preset is built from. The host turns it into a [`crate::WorldSpec`] with its own locations.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PresetInputs {
    /// Files of the simulator repository, relative to its root: a configuration, its sidecar and the directory
    /// of the replayed perpetual. Without a window: no real tape, no absolute dates.
    Repo {
        /// Simulation configuration.
        config: &'static str,
        /// Behaviour sidecar (`None` = none).
        sidecar: Option<&'static str>,
        /// Directory of the perpetual zips (`None` = the default of the simulator).
        replay_dir: Option<&'static str>,
    },
    /// The 600 s window of 26 September of the engine's self-test ([`reference::real_600s`]); the host knows
    /// where its inputs are.
    ReferenceWindow,
    /// A window of the study: the configuration `cfg_<token>.yaml` (with its sidecar) of the host's directory of
    /// official configurations (`official`) or of validation configurations, and the matching replay directory.
    Window {
        /// Token of the window (`YYYYMMDDTHHZ`).
        token: &'static str,
        /// One of the official windows of the calibration (else a window of the validation campaign).
        official: bool,
    },
}

/// A preset of a model: what the host lists in `/api/meta` and builds a session from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresetDef {
    /// Id used by the API; unique across models.
    pub id: String,
    /// Token of the window, or `synthetic`.
    pub window: String,
    /// Human label (`None`: the host derives it from the window).
    pub label: Option<String>,
    /// What the preset is for, in English.
    pub role: String,
    /// Seed of reference.
    pub default_seed: u64,
    /// Default horizon, in ns.
    pub default_duration_ns: i64,
    /// Longest horizon, in ns.
    pub max_duration_ns: i64,
    /// Default warm-up, in ns.
    pub default_warmup_ns: i64,
    /// Whether this is the default preset of the host (at most one over every model offered).
    pub default: bool,
    /// What it is built from.
    pub inputs: PresetInputs,
}

/// Where the inputs of the reference runs that are not part of the repository live.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReferenceRoots {
    /// Root of the simulator repository.
    pub repo_root: PathBuf,
    /// The 600 s real window ([`RealWindowPaths::missing`] tells whether it can run here).
    pub real_window: RealWindowPaths,
}

/// A model of the market on the core of the simulator. See the module documentation.
pub trait Model: Sync + std::fmt::Debug {
    /// Stable id (lower case), the `model` of a specification.
    fn id(&self) -> &'static str;

    /// Human name, in English (the front end has its own texts by id).
    fn label(&self) -> &'static str;

    /// Not validated: the host offers it only when asked to.
    fn experimental(&self) -> bool {
        false
    }

    /// Adds the agent types and the behaviours of the model to the simulator's. The behaviours apply only
    /// through a sidecar.
    ///
    /// # Errors
    /// Fails if a type or behaviour is registered twice.
    fn register(&self, agents: &mut AgentRegistry, behaviours: &mut ExtRegistry) -> Result<()>;

    /// The parameters a person may change, in the order of the panel.
    fn catalog(&self) -> &'static [ParamDef];

    /// The catalogue entry of a parameter (`None` if the model has no such parameter).
    fn param(&self, id: &str) -> Option<&'static ParamDef> {
        self.catalog().iter().find(|d| d.id == id)
    }

    /// Checks a value of one parameter alone (range, kind, the rules the model must keep).
    ///
    /// # Errors
    /// Returns the reason the value is refused.
    fn check(&self, id: &str, value: f64) -> std::result::Result<(), String>;

    /// The value of a parameter in a configuration and a sidecar, in the unit of the catalogue.
    fn read(&self, id: &str, config: &Value, sidecar: Option<&Value>) -> Option<f64>;

    /// Patches the configuration (a YAML value) with one parameter. A parameter that patches only the sidecar
    /// leaves it as it is.
    ///
    /// # Errors
    /// Fails if the parameter is unknown or its key is missing.
    fn patch_config(&self, id: &str, value: f64, config: &mut Value) -> Result<()>;

    /// Patches the sidecar document with one parameter whose target is the sidecar.
    ///
    /// # Errors
    /// Fails if the parameter is unknown or its key is missing.
    fn patch_sidecar(&self, id: &str, value: f64, doc: &mut Value) -> Result<()>;

    /// The presets of the model, in display order.
    fn presets(&self) -> Vec<PresetDef>;

    /// The reference runs of the model: pure worlds with their pinned outcome. Those whose inputs are missing
    /// on this machine are listed too ([`RealWindowPaths::missing`] says so).
    fn references(&self, roots: &ReferenceRoots) -> Vec<Reference>;
}

/// The reference model, version 1.0 (C99H1): the population of the simulator with the behaviours of
/// `marketlab-c99h1` applied through the sidecar. Its catalogue is [`params::CATALOG`].
#[derive(Clone, Copy, Debug, Default)]
pub struct C99h1;

const SECOND_NS: i64 = 1_000_000_000;
const HOUR_NS: i64 = 3_600 * SECOND_NS;

/// The sample windows of the reference model: token, seed, official (else out of sample), role.
pub const C99H1_WINDOWS: [(&str, u64, bool, &str); 7] = [
    ("20260921T12Z", 103, true, "public reference window, active"),
    ("20260923T18Z", 108, true, "official window, medium activity"),
    ("20260926T06Z", 106, true, "official window, weekend, quiet"),
    ("20260928T00Z", 105, true, "official window, active"),
    ("20261016T12Z", 7602, false, "first out-of-sample day, active"),
    ("20261025T06Z", 7637, false, "out of sample, weekend, quiet"),
    ("20261102T12Z", 7670, false, "out of sample, worst tracking"),
];

impl Model for C99h1 {
    fn id(&self) -> &'static str {
        DEFAULT_MODEL
    }

    fn label(&self) -> &'static str {
        "MarketLab 1.0 (C99H1)"
    }

    fn register(&self, _agents: &mut AgentRegistry, behaviours: &mut ExtRegistry) -> Result<()> {
        marketlab_c99h1::register(behaviours)
    }

    fn catalog(&self) -> &'static [ParamDef] {
        params::CATALOG
    }

    fn check(&self, id: &str, value: f64) -> std::result::Result<(), String> {
        params::check(id, value)
    }

    fn read(&self, id: &str, config: &Value, sidecar: Option<&Value>) -> Option<f64> {
        params::read(id, config, sidecar)
    }

    fn patch_config(&self, id: &str, value: f64, config: &mut Value) -> Result<()> {
        params::patch_config(id, value, config)
    }

    fn patch_sidecar(&self, id: &str, value: f64, doc: &mut Value) -> Result<()> {
        params::patch_sidecar(id, value, doc)
    }

    fn presets(&self) -> Vec<PresetDef> {
        let mut list = vec![
            PresetDef {
                id: "sintetico".into(),
                window: "synthetic".into(),
                label: Some("Synthetic perpetual".into()),
                role: "reference model on the synthetic perpetual bundled with the repository".into(),
                default_seed: 1,
                default_duration_ns: HOUR_NS,
                max_duration_ns: HOUR_NS,
                default_warmup_ns: 600 * SECOND_NS,
                default: false,
                inputs: PresetInputs::Repo {
                    config: "configs/c99h1/c99h1.yaml",
                    sidecar: Some("configs/c99h1/c99h1.yaml.ext.yaml"),
                    replay_dir: Some("data/synthetic-perp"),
                },
            },
            PresetDef {
                id: "referencia-26sep".into(),
                window: "20260926T00Z".into(),
                label: None,
                role: "engine self-test: 600 s, seed 101, hashes pinned by version 1.0".into(),
                default_seed: 101,
                default_duration_ns: 600 * SECOND_NS,
                max_duration_ns: 6 * HOUR_NS,
                default_warmup_ns: 0,
                default: false,
                inputs: PresetInputs::ReferenceWindow,
            },
        ];
        for (token, seed, official, role) in C99H1_WINDOWS {
            list.push(PresetDef {
                id: format!("ventana-{token}"),
                window: token.into(),
                label: None,
                role: role.into(),
                default_seed: seed,
                default_duration_ns: 6 * HOUR_NS,
                max_duration_ns: 6 * HOUR_NS,
                default_warmup_ns: 600 * SECOND_NS,
                default: token == "20260921T12Z",
                inputs: PresetInputs::Window { token, official },
            });
        }
        list
    }

    fn references(&self, roots: &ReferenceRoots) -> Vec<Reference> {
        vec![
            reference::synthetic_2s(&roots.repo_root),
            reference::default_5s(&roots.repo_root),
            reference::real_600s(&roots.real_window),
        ]
    }
}

/// MarketLab 1.1 (experimental, not validated): the population of version 1.0 plus ten latency-arbitrage
/// takers (`V11HftArb`, crate `marketlab-v11`), on the same core and with the same behaviours. Its catalogue
/// keeps only the seed and the latency of the desk: no range of its parameters was validated.
#[derive(Clone, Copy, Debug, Default)]
pub struct V11;

/// The catalogue of [`V11`]: the entries of [`params::CATALOG`] that are not keys of the world.
static V11_CATALOG: std::sync::LazyLock<Vec<ParamDef>> = std::sync::LazyLock::new(|| {
    params::CATALOG
        .iter()
        .filter(|d| matches!(d.target, Target::Seed | Target::SeatLatency))
        .copied()
        .collect()
});

impl Model for V11 {
    fn id(&self) -> &'static str {
        "v11"
    }

    fn label(&self) -> &'static str {
        "MarketLab 1.1 (experimental)"
    }

    fn experimental(&self) -> bool {
        true
    }

    fn register(&self, agents: &mut AgentRegistry, behaviours: &mut ExtRegistry) -> Result<()> {
        // what the `marketlab-v11` command registers (crates/marketlab-v11/src/bin/marketlab-v11.rs)
        marketlab_v11::register(agents)?;
        marketlab_c99h1::register(behaviours)
    }

    fn catalog(&self) -> &'static [ParamDef] {
        V11_CATALOG.as_slice()
    }

    fn check(&self, id: &str, value: f64) -> std::result::Result<(), String> {
        if self.param(id).is_none() {
            return Err(format!(
                "unknown parameter {id:?} (model v11 takes only the seed and the desk)"
            ));
        }
        params::check(id, value)
    }

    fn read(&self, id: &str, config: &Value, sidecar: Option<&Value>) -> Option<f64> {
        self.param(id).and_then(|_| params::read(id, config, sidecar))
    }

    fn patch_config(&self, id: &str, _value: f64, _config: &mut Value) -> Result<()> {
        bail!("parameter {id} is not a key of the world of model v11")
    }

    fn patch_sidecar(&self, id: &str, _value: f64, _doc: &mut Value) -> Result<()> {
        bail!("parameter {id} is not a key of the world of model v11")
    }

    fn presets(&self) -> Vec<PresetDef> {
        vec![PresetDef {
            id: "v11-sintetico".into(),
            window: "synthetic".into(),
            label: Some("Synthetic perpetual · 1.1".into()),
            role: "experimental model 1.1 on the synthetic perpetual: 90 s, seed 1, hashes pinned by its regression"
                .into(),
            default_seed: 1,
            default_duration_ns: 90 * SECOND_NS,
            max_duration_ns: HOUR_NS,
            default_warmup_ns: 60 * SECOND_NS,
            default: false,
            inputs: PresetInputs::Repo {
                config: "experimental/v11/v11.yaml",
                sidecar: Some("experimental/v11/v11.yaml.ext.yaml"),
                replay_dir: Some("data/synthetic-perp"),
            },
        }]
    }

    fn references(&self, roots: &ReferenceRoots) -> Vec<Reference> {
        vec![reference::v11_synthetic_90s(&roots.repo_root)]
    }
}

static MODELS: [&dyn Model; 2] = [&C99h1, &V11];

/// Every registered model, the reference model first.
pub fn all() -> &'static [&'static dyn Model] {
    &MODELS
}

/// A model by id.
///
/// # Errors
/// Fails if no model has that id.
pub fn get(id: &str) -> Result<&'static dyn Model> {
    match all().iter().find(|m| m.id() == id) {
        Some(m) => Ok(*m),
        None => bail!(
            "unknown model {id:?} (known: {})",
            all().iter().map(|m| m.id()).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// The spec of a [`PresetInputs::Repo`] preset: the files relative to `repo_root`, the paths of the
/// configuration resolved against it. Built the way [`reference::synthetic_2s`] builds its spec, so the
/// reference run of a preset compares equal with it.
pub fn repo_spec(
    model: &dyn Model,
    repo_root: &Path,
    config: &str,
    sidecar: Option<&str>,
    replay_dir: Option<&str>,
    seed: u64,
    duration_ns: i64,
) -> crate::WorldSpec {
    let mut spec = crate::WorldSpec::new(config, seed, duration_ns);
    spec.model = model.id();
    spec.base_sidecar = sidecar.map(PathBuf::from);
    spec.base_dir = Some(repo_root.to_path_buf());
    spec.replay_dir = replay_dir.map(PathBuf::from);
    spec
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_registry_has_unique_ids_and_presets() {
        let mut ids: Vec<&str> = all().iter().map(|m| m.id()).collect();
        ids.dedup();
        assert_eq!(ids, ["c99h1", "v11"]);
        assert_eq!(get(DEFAULT_MODEL).unwrap().id(), "c99h1");
        assert!(get("nope").is_err());
        let mut presets: Vec<String> = all().iter().flat_map(|m| m.presets()).map(|p| p.id).collect();
        let n = presets.len();
        presets.sort();
        presets.dedup();
        assert_eq!(presets.len(), n, "a preset id is used twice");
        assert_eq!(all().iter().flat_map(|m| m.presets()).filter(|p| p.default).count(), 1);
    }

    #[test]
    fn the_catalogue_of_v11_is_the_seed_and_the_desk() {
        let ids: Vec<&str> = V11.catalog().iter().map(|d| d.id).collect();
        assert_eq!(ids, ["seed", "desk.latency"]);
        assert!(V11.check("population.zi", 150.0).is_err());
        assert!(V11.check("seed", 7.0).is_ok());
        assert!(C99h1.check("population.zi", 150.0).is_ok());
        assert_eq!(C99h1.catalog().len(), params::CATALOG.len());
    }
}
