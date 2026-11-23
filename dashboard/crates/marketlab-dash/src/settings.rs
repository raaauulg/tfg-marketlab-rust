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
use marketlab_live::{BuildDeps, ProbeMode, TapMode, World, WorldSpec};
use serde_derive::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const HOUR_NS: i64 = 3_600 * SECOND_NS;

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
    /// Real tapes of the windows (for a later milestone).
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

    /// Paths of the 600 s reference window of 26 September.
    pub fn reference_window(&self) -> RealWindowPaths {
        RealWindowPaths {
            config: self.reference_configs_dir.join("cfg_20260926T00Z.yaml"),
            base_dir: self.research_base_dir.clone(),
            replay_dir: self.reference_replay_dir.clone(),
        }
    }
}

/// What a preset is built from.
#[derive(Clone, Debug)]
enum Kind {
    Synthetic,
    Reference,
    Window { config: PathBuf, replay_dir: PathBuf },
}

/// A preset of sessions.
#[derive(Clone, Debug)]
pub struct Preset {
    /// Id used by the API.
    pub id: String,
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
    kind: Kind,
}

/// The sample windows of the comparison screen: token, seed, official (else out of sample), role.
const WINDOWS: [(&str, u64, bool, &str); 7] = [
    ("20260921T12Z", 103, true, "public reference window, active"),
    ("20260923T18Z", 108, true, "official window, medium activity"),
    ("20260926T06Z", 106, true, "official window, weekend, quiet"),
    ("20260928T00Z", 105, true, "official window, active"),
    ("20261016T12Z", 7602, false, "first out-of-sample day, active"),
    ("20261025T06Z", 7637, false, "out of sample, weekend, quiet"),
    ("20261102T12Z", 7670, false, "out of sample, worst tracking"),
];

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
        let mut list = vec![
            Preset {
                id: "sintetico".into(),
                window: "synthetic".into(),
                label: "Synthetic perpetual".into(),
                role: "reference model on the synthetic perpetual bundled with the repository".into(),
                default_seed: 1,
                default_duration_ns: HOUR_NS,
                max_duration_ns: HOUR_NS,
                default_warmup_ns: 600 * SECOND_NS,
                default: false,
                missing: None,
                values: BTreeMap::new(),
                kind: Kind::Synthetic,
            },
            Preset {
                id: "referencia-26sep".into(),
                window: "20260926T00Z".into(),
                label: window_label("20260926T00Z"),
                role: "engine self-test: 600 s, seed 101, hashes pinned by version 1.0".into(),
                default_seed: 101,
                default_duration_ns: 600 * SECOND_NS,
                max_duration_ns: 6 * HOUR_NS,
                default_warmup_ns: 0,
                default: false,
                missing: None,
                values: BTreeMap::new(),
                kind: Kind::Reference,
            },
        ];
        for (token, seed, official, role) in WINDOWS {
            let (dir, replay) = if official {
                (&settings.reference_configs_dir, &settings.reference_replay_dir)
            } else {
                (&settings.window_configs_dir, &settings.window_replay_dir)
            };
            list.push(Preset {
                id: format!("ventana-{token}"),
                window: token.into(),
                label: window_label(token),
                role: role.into(),
                default_seed: seed,
                default_duration_ns: 6 * HOUR_NS,
                max_duration_ns: 6 * HOUR_NS,
                default_warmup_ns: 600 * SECOND_NS,
                default: token == "20260921T12Z",
                missing: None,
                values: BTreeMap::new(),
                kind: Kind::Window {
                    config: dir.join(format!("cfg_{token}.yaml")),
                    replay_dir: replay.clone(),
                },
            });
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

    /// A preset by id.
    pub fn get(&self, id: &str) -> Option<&Preset> {
        self.list.iter().find(|p| p.id == id)
    }

    fn spec(&self, p: &Preset, seed: u64, duration_ns: i64) -> Result<WorldSpec> {
        let mut spec = match &p.kind {
            Kind::Synthetic => reference::synthetic_2s(&self.settings.repo_root).spec,
            Kind::Reference => reference::real_600s(&self.settings.reference_window()).spec,
            Kind::Window { config, replay_dir } => {
                let mut s = WorldSpec::new(config.clone(), seed, duration_ns);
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

    /// The reference run `spec` is, if any.
    fn reference_of(&self, spec: &WorldSpec) -> Option<ReferenceMatch> {
        let root = &self.settings.repo_root;
        [
            reference::synthetic_2s(root),
            reference::default_5s(root),
            reference::real_600s(&self.settings.reference_window()),
        ]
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

    /// Checks a set of overrides for a preset: the catalogue first, then, if it passes, a dry build of
    /// the world with the strict reader of the simulator (short horizon, no observer). Returns
    /// `{ok, errors: [{param?, message}], outside: [id]}`.
    pub fn validate(&self, req: &ValidateRequest, deps: &BuildDeps) -> Value {
        let p = match self.pick(req.preset.as_deref()) {
            Ok(p) => p,
            Err(e) => return json!({"ok": false, "errors": [{"message": format!("{e:#}")}], "outside": []}),
        };
        let checked = params::check_overrides(&self.defaults(p), &req.overrides);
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
            values: params::world_patches(&checked.values),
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
        let checked = params::check_overrides(&self.defaults(p), &raw);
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
            Kind::Synthetic => None,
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

    /// The presets as `/api/meta` lists them.
    pub fn to_json(&self) -> Value {
        Value::Array(
            self.list
                .iter()
                .map(|p| {
                    json!({
                        "id": p.id, "window": p.window, "label": p.label, "role": p.role,
                        "seed": p.default_seed, "duration_s": p.default_duration_ns / SECOND_NS,
                        "max_duration_s": p.max_duration_ns / SECOND_NS,
                        "warmup_s": p.default_warmup_ns / SECOND_NS, "default": p.default,
                        "available": p.missing.is_none(), "missing": p.missing,
                    })
                })
                .collect(),
        )
    }
}
