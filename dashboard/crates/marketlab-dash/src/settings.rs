//! Settings of the server (`dashboard.toml`) and the presets a session can be made from.
//!
//! Every setting is optional; the defaults are the locations of the machine the terminal was built
//! on. Every data location is read-only and goes through the seal guard ([`crate::guard`]). The
//! presets are detected when the server starts: a preset whose inputs are missing (or refused by the
//! guard) is listed as unavailable, with the reason.

use crate::engine::{ReferenceMatch, SessionDesc, SECOND_NS};
use crate::guard::{self, Guard};
use crate::params::{self, Checked};
use crate::refusal::{code, Refused};
use anyhow::{bail, ensure, Context, Result};
use marketlab_live::reference::{self, RealWindowPaths};
use marketlab_live::{BuildDeps, Model, PresetDef, PresetInputs, ProbeMode, ReferenceRoots, TapMode, World, WorldSpec};
use serde_derive::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// `dashboard.toml`. See `dashboard/dashboard.example.toml`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    /// Root of the simulator repository (configurations, symbol files, synthetic perpetual).
    pub repo_root: PathBuf,
    /// Directory the relative paths of the research configurations refer to.
    pub research_base_dir: PathBuf,
    /// The research 1.0 configurations of the official windows (`cfg_<W>.yaml` and sidecars).
    pub reference_configs_dir: PathBuf,
    /// Perpetual zips of the official windows.
    pub reference_replay_dir: PathBuf,
    /// Configurations of every validation window.
    pub window_configs_dir: PathBuf,
    /// Perpetual zips of the validation windows.
    pub window_replay_dir: PathBuf,
    /// Intensity files of the validation windows.
    pub window_intensity_dir: PathBuf,
    /// Real tapes of the windows (`<token>.npz`, see [`crate::realtape`]).
    pub real_tapes_dir: PathBuf,
    /// Daily archive of the perpetual's aggregated trades (BTCUSDT only; the guard refuses sealed days).
    pub perp_archive_dir: PathBuf,
    /// Further read-only roots the guard allows.
    pub extra_roots: Vec<PathBuf>,
    /// Where live sessions record (one directory per session, removed when the session closes).
    pub state_dir: PathBuf,
    /// Where saved recordings go.
    pub library_dir: PathBuf,
    /// Size limit of the recording of one session, in MiB.
    pub max_session_mib: u64,
    /// Messages a client can fall behind before it loses frames.
    pub client_queue: usize,
    /// Send buffer of the accepted sockets, in bytes (0 = the system default).
    pub socket_send_buffer: u32,
    /// History sent to a client that connects, in simulated seconds.
    pub history_s: u64,
    /// Where the comparison sessions keep their simulated and converted tracks ([`crate::cache`]).
    pub cache_dir: PathBuf,
    /// Size limit of that cache, in MiB (the least recently used tracks go first).
    pub cache_max_mib: u64,
    /// Experimental models to offer besides the validated ones (ids of `marketlab_live::model`, such as
    /// `"v11"`); none by default, so their presets are neither listed nor accepted.
    pub experimental_models: Vec<String>,
    /// Largest recording `POST /api/recordings` imports into the library, in MiB.
    pub max_import_mib: u64,
}

/// Root of the simulator repository this binary was built from (`<root>/dashboard/crates/marketlab-dash`).
pub fn built_repo_root() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    root.canonicalize().unwrap_or(root)
}

impl Default for Settings {
    fn default() -> Self {
        let repo = built_repo_root();
        let home = repo.parent().map_or_else(|| repo.join(".."), Path::to_path_buf);
        Settings {
            research_base_dir: "/data/scratch-operator/rustport/c99h1-work/a-src".into(),
            reference_configs_dir: "/data/scratch-operator/rustport/marketlab/rust/release/v1.0/configs".into(),
            reference_replay_dir: "/data/scratch-operator/rustport/c99h1/replay".into(),
            window_configs_dir: "/data/scratch-operator/val-v1-full/cfg".into(),
            window_replay_dir: "/data/scratch-operator/val-v1-full/replay".into(),
            window_intensity_dir: "/data/scratch-operator/val-v1-full/intensity".into(),
            real_tapes_dir: "/data/scratch-operator/xover/cache/tapes/real".into(),
            perp_archive_dir: "/data/scratch-operator/perp-full/archive/BTCUSDT".into(),
            extra_roots: Vec::new(),
            state_dir: home.join("sessions/live"),
            library_dir: home.join("sessions/library"),
            max_session_mib: 1024,
            client_queue: 1024,
            socket_send_buffer: 0,
            history_s: 300,
            cache_dir: home.join("sessions/cache"),
            cache_max_mib: 4096,
            experimental_models: Vec::new(),
            max_import_mib: 1024,
            repo_root: repo,
        }
    }
}

impl Settings {
    /// Reads `path`, or the defaults without a path.
    ///
    /// # Errors
    /// Fails if the file cannot be read or has an unknown key.
    pub fn load(path: Option<&Path>) -> Result<Settings> {
        let Some(p) = path else {
            return Ok(Settings::default());
        };
        let text = std::fs::read_to_string(p).with_context(|| format!("reading {}", p.display()))?;
        toml::from_str(&text).with_context(|| format!("parsing {}", p.display()))
    }

    /// The guard of these settings: every data location is an allowed root. The state and library
    /// directories are not: no session input is ever read from them.
    pub fn guard(&self) -> Guard {
        let mut roots = vec![
            self.repo_root.clone(),
            self.research_base_dir.clone(),
            self.reference_configs_dir.clone(),
            self.reference_replay_dir.clone(),
            self.window_configs_dir.clone(),
            self.window_replay_dir.clone(),
            self.window_intensity_dir.clone(),
            self.real_tapes_dir.clone(),
            self.perp_archive_dir.clone(),
        ];
        roots.extend(self.extra_roots.iter().cloned());
        Guard::new(roots)
    }

    /// Whether the server offers a model: every validated model, and the experimental ones it is told to.
    pub fn offers(&self, model: &dyn Model) -> bool {
        !model.experimental() || self.experimental_models.iter().any(|m| m == model.id())
    }

    /// The models the server offers, in the order of the registry.
    pub fn models(&self) -> Vec<&'static dyn Model> {
        marketlab_live::model::all()
            .iter()
            .copied()
            .filter(|m| self.offers(*m))
            .collect()
    }

    /// Where the reference runs of every model find their inputs.
    pub fn reference_roots(&self) -> ReferenceRoots {
        ReferenceRoots {
            repo_root: self.repo_root.clone(),
            real_window: self.reference_window(),
        }
    }

    /// Paths of the 600 s reference window of 26 September.
    pub fn reference_window(&self) -> RealWindowPaths {
        RealWindowPaths {
            config: self.reference_configs_dir.join("cfg_20260926T00Z.yaml"),
            base_dir: self.research_base_dir.clone(),
            replay_dir: self.reference_replay_dir.clone(),
        }
    }
}

/// What a preset is built from (the inputs of its model's [`PresetDef`], resolved with the settings).
#[derive(Clone, Debug)]
enum Kind {
    /// Files of the repository; no window, no real tape.
    Repo {
        config: &'static str,
        sidecar: Option<&'static str>,
        replay_dir: Option<&'static str>,
    },
    Reference,
    Window {
        config: PathBuf,
        replay_dir: PathBuf,
    },
}

/// A preset of sessions.
#[derive(Clone, Debug)]
pub struct Preset {
    /// Id used by the API.
    pub id: String,
    /// The model it runs ([`marketlab_live::model`]).
    pub model: &'static dyn Model,
    /// Token of the window.
    pub window: String,
    /// Human label of the window.
    pub label: String,
    /// Role of the window.
    pub role: String,
    /// Seed of reference.
    pub default_seed: u64,
    /// Default horizon.
    pub default_duration_ns: i64,
    /// Longest horizon.
    pub max_duration_ns: i64,
    /// Default warm-up.
    pub default_warmup_ns: i64,
    /// Whether this is the default preset.
    pub default: bool,
    /// Why the preset is not available (`None` when it is).
    pub missing: Option<String>,
    /// The value of every parameter of the catalogue its configuration and sidecar hold (empty when the
    /// preset is unavailable).
    pub values: BTreeMap<String, f64>,
    /// The seeds offered: the seed of reference first, then another one, labelled (`reference`, `other`).
    pub seeds: Vec<(u64, &'static str, String)>,
    /// Whether the preset is a window with a real tape to compare with (`None`), or why not.
    pub compare_missing: Option<String>,
    kind: Kind,
}

impl Preset {
    /// The preset of a model's [`PresetDef`], its inputs resolved with `settings` (availability, values and
    /// the real tape are detected afterwards by [`Presets::detect`]).
    fn of(model: &'static dyn Model, d: PresetDef, settings: &Settings) -> Preset {
        let (kind, seeds, compare_missing) = match d.inputs {
            PresetInputs::Repo {
                config,
                sidecar,
                replay_dir,
            } => (
                Kind::Repo {
                    config,
                    sidecar,
                    replay_dir,
                },
                vec![(d.default_seed, "reference", format!("seed of the {} preset", d.window))],
                Some("the synthetic perpetual has no real tape".to_string()),
            ),
            PresetInputs::ReferenceWindow => (Kind::Reference, seeds_of(&d.window, d.default_seed, true), None),
            PresetInputs::Window { token, official } => {
                let (dir, replay) = if official {
                    (&settings.reference_configs_dir, &settings.reference_replay_dir)
                } else {
                    (&settings.window_configs_dir, &settings.window_replay_dir)
                };
                (
                    Kind::Window {
                        config: dir.join(format!("cfg_{token}.yaml")),
                        replay_dir: replay.clone(),
                    },
                    seeds_of(token, d.default_seed, official),
                    None,
                )
            }
        };
        Preset {
            label: d.label.unwrap_or_else(|| window_label(&d.window)),
            id: d.id,
            model,
            window: d.window,
            role: d.role,
            default_seed: d.default_seed,
            default_duration_ns: d.default_duration_ns,
            max_duration_ns: d.max_duration_ns,
            default_warmup_ns: d.default_warmup_ns,
            default: d.default,
            missing: None,
            values: BTreeMap::new(),
            seeds,
            compare_missing,
            kind,
        }
    }
}

/// The seeds a window offers (protocol §6.1): official windows, their original seed and, as the other one,
/// the seed of the validation campaign (7500 + i); out-of-sample windows, the campaign seed and the next one.
fn seeds_of(token: &str, seed: u64, official: bool) -> Vec<(u64, &'static str, String)> {
    let campaign = crate::windows::lookup(token).map(|w| w.0);
    match (official, campaign) {
        (true, Some(c)) if c != seed => vec![
            (seed, "reference", "original seed of the official window".into()),
            (
                c,
                "other",
                "seed of the validation campaign; not the reference run".into(),
            ),
        ],
        _ => vec![
            (seed, "reference", "seed of the validation campaign".into()),
            (seed + 1, "other", "another seed; not a reference run".into()),
        ],
    }
}

/// Checks that the perpetual files a configuration names are in its replay directory and that the digests
/// recorded there (`<name>.CHECKSUM`, or a `SHA256SUMS` list) are the configured ones: research
/// configurations of the same window name different files with different digests (protocol §6.1). The
/// world checks every digest again when it is built.
fn replay_coherence(guard: &Guard, spec: &WorldSpec) -> Result<()> {
    let Some(dir) = &spec.replay_dir else { return Ok(()) };
    let dir = guard.check_path(&marketlab_live::config::resolve_path(spec, dir)?)?;
    let value = marketlab_live::config::effective_config_value(spec)?;
    let sums = guard
        .check_path(&dir.join("SHA256SUMS"))
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok());
    for f in value["fundamental"]["replay"]["files"].as_array().into_iter().flatten() {
        let name = f["name"].as_str().context("a replay file without a name")?;
        let sha = f["sha256"].as_str().context("a replay file without sha256")?;
        let path = guard.check_path(&dir.join(name))?;
        ensure!(path.is_file(), "{name} is not in {}", dir.display());
        let side = guard
            .check_path(&dir.join(format!("{name}.CHECKSUM")))
            .ok()
            .and_then(|p| std::fs::read_to_string(p).ok());
        let recorded = side
            .as_deref()
            .and_then(|t| t.split_whitespace().next().map(str::to_lowercase))
            .or_else(|| {
                sums.as_deref().and_then(|t| {
                    t.lines().find_map(|l| {
                        let mut it = l.split_whitespace();
                        let (d, n) = (it.next()?, it.next()?);
                        (n.trim_start_matches('*') == name).then(|| d.to_lowercase())
                    })
                })
            });
        if let Some(r) = recorded {
            ensure!(
                r == sha,
                "{name} in {} has sha256 {r}, the configuration wants {sha}: wrong replay directory",
                dir.display()
            );
        }
    }
    Ok(())
}

fn window_label(token: &str) -> String {
    // 20260921T12Z -> 2026-09-21 12:00 UTC
    if token.len() == 12 {
        format!(
            "{}-{}-{} {}:00 UTC",
            &token[0..4],
            &token[4..6],
            &token[6..8],
            &token[9..11]
        )
    } else {
        token.to_string()
    }
}

fn window_start_ns(token: &str) -> Option<i64> {
    guard::parse_utc(&format!(
        "{}-{}-{}T{}:00:00Z",
        token.get(0..4)?,
        token.get(4..6)?,
        token.get(6..8)?,
        token.get(9..11)?
    ))
    .ok()
}

/// Comparison sessions (`compare: true`, [`crate::compare`]): their span lies on this grid of quanta (the
/// key frames of both feeds, 5 s).
pub const COMPARE_GRID_Q: u64 = 50;
/// The default span of a comparison session, in seconds: the first 600 s are the warm-up of the model.
pub const COMPARE_DEFAULT_S: (f64, f64) = (600.0, 1500.0);
/// Quanta of a window of six hours.
pub const WINDOW_QUANTA: u64 = 216_000;

/// The span of a comparison session, in quanta `[from_q, to_q)`, on the grid [`COMPARE_GRID_Q`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CompareSpan {
    /// First quantum shown (the simulation runs from 0 to it at full speed first).
    pub from_q: u64,
    /// One past the last quantum.
    pub to_q: u64,
}

impl CompareSpan {
    /// The span of `[from_s, to_s)` seconds, widened to the grid: `from` down, `to` up.
    ///
    /// # Errors
    /// Fails unless `0 <= from_s < to_s <= 21600`.
    pub fn of_seconds(from_s: f64, to_s: f64) -> Result<CompareSpan> {
        ensure!(
            from_s.is_finite() && to_s.is_finite() && from_s >= 0.0 && from_s < to_s && to_s <= 21_600.0,
            "the span must satisfy 0 <= from_s < to_s <= 21600"
        );
        let g = COMPARE_GRID_Q as f64;
        let from_q = ((from_s * 10.0 / g).floor() * g) as u64;
        let to_q = (((to_s * 10.0 / g).ceil() * g) as u64).min(WINDOW_QUANTA);
        Ok(CompareSpan { from_q, to_q })
    }
}

/// A request for a new session (`POST /api/sessions`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct SessionRequest {
    /// Preset id (default: the default preset).
    pub preset: Option<String>,
    /// Seed (default: the preset's).
    pub seed: Option<u64>,
    /// Horizon in simulated seconds (default: the preset's).
    pub duration_s: Option<f64>,
    /// Warm-up in simulated seconds (default: the preset's).
    pub warmup_s: Option<f64>,
    /// Number of desk seats (0 = a pure session, the default).
    pub seats: Option<usize>,
    /// Display name.
    pub name: Option<String>,
    /// Pacing after the warm-up (default 1; 0 = as fast as possible).
    pub speed: Option<f64>,
    /// Start paused after the warm-up.
    pub paused: Option<bool>,
    /// Parameters that differ from the preset (`{param id: value}`; `seed` is the same as the field).
    pub overrides: Option<Map<String, Value>>,
    /// Wrap every agent in a probe (default true; `liquidity_withdrawal` needs them).
    pub probes: Option<bool>,
    /// An action log to replay before the session is handed out (`hello.session.spec.actions`).
    pub actions: Option<Vec<Value>>,
    /// A comparison session: the real tape of the window and its simulation on one clock.
    pub compare: Option<bool>,
    /// Comparison: start of the span in seconds of the window (default 600).
    pub from_s: Option<f64>,
    /// Comparison: end of the span (default 1500).
    pub to_s: Option<f64>,
    /// A session from a simulated recording of the library: its specification (preset, model, seed, horizon,
    /// parameters, seats, probes, warm-up) and, with `with_actions`, its action log (protocol §7).
    pub from_recording: Option<String>,
    /// With `from_recording`: replay the recording's action log too (default false).
    pub with_actions: Option<bool>,
}

/// A request of `POST /api/validate`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct ValidateRequest {
    /// Preset id (default: the default preset).
    pub preset: Option<String>,
    /// The overrides to check.
    pub overrides: Map<String, Value>,
}

pub use crate::params::SEAT_LATENCY_NS;
/// Most seats a session can have.
pub const MAX_SEATS: usize = 4;

/// The presets of a server.
#[derive(Clone, Debug)]
pub struct Presets {
    settings: Settings,
    guard: Guard,
    /// The presets in display order.
    pub list: Vec<Preset>,
}

impl Presets {
    /// Detects the presets whose inputs exist and pass the guard.
    pub fn detect(settings: &Settings) -> Presets {
        let guard = settings.guard();
        let mut list = Vec::new();
        for model in settings.models() {
            for d in model.presets() {
                list.push(Preset::of(model, d, settings));
            }
        }
        let mut presets = Presets {
            settings: settings.clone(),
            guard,
            list,
        };
        for i in 0..presets.list.len() {
            let p = presets.list[i].clone();
            let probe = presets.spec(&p, p.default_seed, p.default_duration_ns);
            presets.list[i].missing = match probe.and_then(|s| presets.guard.check_spec(&s)) {
                Err(e) => Some(format!("{e:#}")),
                Ok(inputs) => inputs
                    .files
                    .iter()
                    .find(|f| !f.is_file())
                    .map(|f| format!("{} not found", f.display())),
            };
            if presets.list[i].missing.is_none() {
                if let Err(e) = presets
                    .spec(&p, p.default_seed, p.default_duration_ns)
                    .and_then(|s| replay_coherence(&presets.guard, &s))
                {
                    presets.list[i].missing = Some(format!("{e:#}"));
                }
            }
            if presets.list[i].compare_missing.is_none() {
                // the tape is opened and its `meta` checked (the window, its start, steps, length), as a session
                // would: a tape whose `meta` does not match is not offered (the header is cheap to read)
                let tapes = crate::realtape::RealTapes::new(&settings.real_tapes_dir, presets.guard.clone());
                presets.list[i].compare_missing = match (&presets.list[i].missing, tapes.open(&p.window)) {
                    (Some(why), _) => Some(format!("the preset is not available: {why}")),
                    (None, Err(e)) => Some(format!("{e:#}")),
                    (None, Ok(_)) => None,
                };
            }
            if presets.list[i].missing.is_none() {
                match presets
                    .spec(&p, p.default_seed, p.default_duration_ns)
                    .and_then(|s| marketlab_live::params::preset_values(&s))
                {
                    Ok(v) => presets.list[i].values = v,
                    Err(e) => presets.list[i].missing = Some(format!("reading its parameters: {e:#}")),
                }
            }
        }
        presets
    }

    /// The guard of the server.
    pub fn guard(&self) -> &Guard {
        &self.guard
    }

    /// The settings the presets were detected with.
    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// The models offered, as `/api/meta` lists them: `[{id, label, experimental, presets: [id]}]`.
    pub fn models_json(&self) -> Value {
        Value::Array(
            self.settings
                .models()
                .into_iter()
                .map(|m| {
                    let presets: Vec<&str> = self
                        .list
                        .iter()
                        .filter(|p| p.model.id() == m.id())
                        .map(|p| p.id.as_str())
                        .collect();
                    json!({"id": m.id(), "label": m.label(), "experimental": m.experimental(), "presets": presets})
                })
                .collect(),
        )
    }

    /// A preset by id.
    pub fn get(&self, id: &str) -> Option<&Preset> {
        self.list.iter().find(|p| p.id == id)
    }

    fn spec(&self, p: &Preset, seed: u64, duration_ns: i64) -> Result<WorldSpec> {
        let mut spec = match &p.kind {
            Kind::Repo {
                config,
                sidecar,
                replay_dir,
            } => marketlab_live::model::repo_spec(
                p.model,
                &self.settings.repo_root,
                config,
                *sidecar,
                *replay_dir,
                seed,
                duration_ns,
            ),
            Kind::Reference => reference::real_600s(&self.settings.reference_window()).spec,
            Kind::Window { config, replay_dir } => {
                let mut s = WorldSpec::new(config.clone(), seed, duration_ns);
                s.model = p.model.id();
                let mut sidecar = config.as_os_str().to_owned();
                sidecar.push(".ext.yaml");
                s.base_sidecar = Some(sidecar.into());
                s.base_dir = Some(self.settings.research_base_dir.clone());
                s.replay_dir = Some(replay_dir.clone());
                s
            }
        };
        spec.seed = seed;
        spec.duration_ns = duration_ns;
        Ok(spec)
    }

    /// The reference run `spec` is, if any (among the reference runs of its model).
    fn reference_of(&self, spec: &WorldSpec) -> Option<ReferenceMatch> {
        marketlab_live::model::get(spec.model)
            .ok()?
            .references(&self.settings.reference_roots())
            .into_iter()
            .find(|r| &r.spec == spec)
            .map(|r| ReferenceMatch {
                name: r.name.to_string(),
                expected: r.expected,
            })
    }

    /// The description of a new session, after the guard has checked every input.
    ///
    /// # Errors
    /// Fails if the preset is unknown or unavailable, a value is out of range, or the guard refuses an
    /// input.
    /// The preset a request names, or the default one.
    ///
    /// # Errors
    /// Fails if it is unknown or unavailable.
    pub fn pick(&self, preset: Option<&str>) -> Result<&Preset> {
        let pid = match preset {
            Some(p) => p.to_string(),
            None => self
                .list
                .iter()
                .find(|p| p.default && p.missing.is_none())
                .or_else(|| self.list.iter().find(|p| p.missing.is_none()))
                .map(|p| p.id.clone())
                .context("no preset is available")?,
        };
        let Some(p) = self.get(&pid) else {
            // a preset of a window (`ventana-<token>`) the server does not offer: say whether the window is
            // sealed or is not one of the study, with the code of protocol §6.5
            if let Some(token) = pid.strip_prefix("ventana-") {
                crate::realtape::check_token(token).with_context(|| format!("unknown preset {pid:?}"))?;
                return Err(anyhow::Error::new(Refused::new(
                    code::UNKNOWN_WINDOW,
                    format!("unknown preset {pid:?}: this server offers no preset of window {token}"),
                    Some(json!({"window": token})),
                )));
            }
            bail!("unknown preset {pid:?}");
        };
        if let Some(why) = &p.missing {
            bail!("preset {pid} is not available: {why}");
        }
        Ok(p)
    }

    /// The defaults of every parameter of a preset (its seed included).
    pub fn defaults(&self, p: &Preset) -> BTreeMap<String, f64> {
        params::defaults(&p.values, p.default_seed)
    }

    /// The model of a preset.
    pub fn model_of(&self, p: &Preset) -> &'static dyn Model {
        p.model
    }

    /// Checks a set of overrides for a preset: the catalogue first, then, if it passes, a dry build of
    /// the world with the strict reader of the simulator (short horizon, no observer). Returns
    /// `{ok, errors: [{param?, message}], outside: [id]}`.
    pub fn validate(&self, req: &ValidateRequest, deps: &BuildDeps) -> Value {
        let p = match self.pick(req.preset.as_deref()) {
            Ok(p) => p,
            Err(e) => return json!({"ok": false, "errors": [{"message": format!("{e:#}")}], "outside": []}),
        };
        let checked = params::check_overrides(p.model, &self.defaults(p), &req.overrides);
        let mut errors = checked.errors_json();
        if checked.errors.is_empty() {
            if let Err(e) = self.dry_build(p, &checked, deps) {
                errors = json!([{"message": format!("{e:#}")}]);
            }
        }
        let ok = errors.as_array().is_some_and(Vec::is_empty);
        json!({"ok": ok, "errors": errors, "outside": checked.outside})
    }

    /// Builds the world of a preset with checked overrides for one second, without observer.
    fn dry_build(&self, p: &Preset, checked: &Checked, deps: &BuildDeps) -> Result<()> {
        let mut spec = self.spec(p, p.default_seed, SECOND_NS.min(p.default_duration_ns))?;
        spec.overrides = marketlab_live::Overrides {
            values: params::world_patches(p.model, &checked.values),
        };
        spec.probe = ProbeMode::Off;
        let deps = BuildDeps {
            tap: TapMode::Off,
            log: deps.log,
            tape_cache: deps.tape_cache.clone(),
        };
        World::build(&spec, &deps)?;
        Ok(())
    }

    /// The description of a new session, after the guard has checked every input.
    ///
    /// # Errors
    /// Fails if the preset is unknown or unavailable, a value is out of range (overrides: with the code
    /// `invalid_overrides` and the errors of every field), or the guard refuses an input.
    pub fn resolve(&self, req: &SessionRequest, id: &str) -> Result<SessionDesc> {
        let p = self.pick(req.preset.as_deref())?;
        let pid = p.id.clone();
        let mut raw = req.overrides.clone().unwrap_or_default();
        if let Some(seed) = req.seed {
            raw.insert("seed".into(), Value::from(seed));
        }
        let checked = params::check_overrides(p.model, &self.defaults(p), &raw);
        if !checked.errors.is_empty() {
            return Err(anyhow::Error::new(Refused::new(
                code::INVALID_OVERRIDES,
                format!("invalid overrides: {}", checked.errors_text()),
                Some(json!({"errors": checked.errors_json()})),
            )));
        }
        let seed = checked.values.get("seed").map_or(p.default_seed, |&s| s as u64);
        let duration_ns = match req.duration_s {
            None => p.default_duration_ns,
            Some(s) => {
                ensure!(s.is_finite() && s > 0.0, "duration_s must be positive");
                (s * SECOND_NS as f64).round() as i64
            }
        };
        ensure!(
            duration_ns <= p.max_duration_ns,
            "preset {pid} lasts at most {} s",
            p.max_duration_ns / SECOND_NS
        );
        let warmup_ns = match req.warmup_s {
            None => p.default_warmup_ns,
            Some(s) => {
                ensure!(s.is_finite() && s >= 0.0, "warmup_s must not be negative");
                (s * SECOND_NS as f64).round() as i64
            }
        }
        .min(duration_ns);
        let n_seats = req.seats.unwrap_or(0);
        ensure!(n_seats <= MAX_SEATS, "at most {MAX_SEATS} seats");
        let base = self.spec(p, seed, duration_ns)?;
        let inputs = guard::refuse_unless(&self.guard, &base)?;
        let t0 = match p.kind {
            Kind::Repo { .. } => None,
            _ => inputs.window_start_ns.or_else(|| window_start_ns(&p.window)),
        };
        let name = req
            .name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| format!("{} · seed {seed}", p.label));
        ensure!(name.chars().count() <= 120, "the name has at most 120 characters");
        let mut defaults = self.defaults(p);
        defaults.insert("seed".into(), seed as f64);
        let mut values = checked.values;
        values.remove("seed");
        let blank = SessionDesc {
            id: id.to_string(),
            name,
            preset: pid,
            window: p.window.clone(),
            window_label: p.label.clone(),
            t0_abs_ns: t0,
            spec: base.clone(),
            model: p.model,
            base_reference: self.reference_of(&base),
            base,
            overrides: BTreeMap::new(),
            defaults,
            probes: true,
            warmup_ns,
            reference: None,
        };
        blank.derive(&values, n_seats, req.probes.unwrap_or(true))
    }

    /// The description of a comparison session (`compare: true`): the world of the window for six hours,
    /// without seats or probes, with the warm-up up to the start of the span, and the span.
    ///
    /// # Errors
    /// Fails if the request has fields a comparison does not take, the preset has no real tape, or the span
    /// or the seed are refused.
    pub fn resolve_compare(&self, req: &SessionRequest, id: &str) -> Result<(SessionDesc, CompareSpan)> {
        ensure!(
            req.overrides.as_ref().is_none_or(Map::is_empty)
                && req.actions.as_ref().is_none_or(Vec::is_empty)
                && req.seats.unwrap_or(0) == 0
                && req.duration_s.is_none()
                && req.warmup_s.is_none()
                && req.probes.is_none(),
            "a comparison session takes preset, seed, from_s, to_s, name, speed and paused only"
        );
        let p = self.pick(req.preset.as_deref())?;
        if let Some(why) = &p.compare_missing {
            bail!("preset {} cannot be compared with its real tape: {why}", p.id);
        }
        let (from_s, to_s) = (
            req.from_s.unwrap_or(COMPARE_DEFAULT_S.0),
            req.to_s.unwrap_or(COMPARE_DEFAULT_S.1),
        );
        let span = CompareSpan::of_seconds(from_s, to_s)?;
        let seed = req.seed.unwrap_or(p.default_seed);
        // the default name has no words: a client labels the session in its own language from `spec`
        // (window, seed) and `compare` (the span), protocol §6.2
        let name = req
            .name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| format!("{} · {}–{} s · {seed}", p.label, span.from_q / 10, span.to_q / 10));
        let sub = SessionRequest {
            preset: Some(p.id.clone()),
            seed: Some(seed),
            duration_s: Some((WINDOW_QUANTA / 10) as f64),
            warmup_s: Some((span.from_q / 10) as f64),
            seats: Some(0),
            name: Some(name),
            probes: Some(false),
            ..SessionRequest::default()
        };
        Ok((self.resolve(&sub, id)?, span))
    }

    /// The presets as `/api/meta` lists them.
    pub fn to_json(&self) -> Value {
        Value::Array(
            self.list
                .iter()
                .map(|p| {
                    json!({
                        "id": p.id, "model": p.model.id(), "window": p.window, "label": p.label, "role": p.role,
                        "seed": p.default_seed, "duration_s": p.default_duration_ns / SECOND_NS,
                        "max_duration_s": p.max_duration_ns / SECOND_NS,
                        "warmup_s": p.default_warmup_ns / SECOND_NS, "default": p.default,
                        "available": p.missing.is_none(), "missing": p.missing,
                        "seeds": p.seeds.iter().map(|(seed, role, note)| json!({"seed": seed, "role": role, "note": note})).collect::<Vec<_>>(),
                        "compare": {
                            "available": p.compare_missing.is_none(), "missing": p.compare_missing,
                            "from_s": COMPARE_DEFAULT_S.0, "to_s": COMPARE_DEFAULT_S.1,
                            "grid_s": COMPARE_GRID_Q / 10, "max_s": WINDOW_QUANTA / 10,
                        },
                    })
                })
                .collect(),
        )
    }
}
