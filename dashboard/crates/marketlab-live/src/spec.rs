//! The specification of a world: everything that, together with the action log, determines its state.

use std::collections::BTreeMap;
use std::path::PathBuf;

/// What identifies a world. The state of a world at an instant is a deterministic function of its
/// specification and of the actions injected into it, so any world can be rebuilt and verified.
#[derive(Clone, Debug, PartialEq)]
pub struct WorldSpec {
    /// Id of the model ([`crate::model`]): its agent types, behaviours and parameters. The reference model
    /// ([`crate::model::DEFAULT_MODEL`]) unless set otherwise.
    pub model: &'static str,
    /// Simulation YAML the world starts from.
    pub base_config: PathBuf,
    /// Behaviour sidecar applied on top of the configuration (`None` = no sidecar; the sidecar next to
    /// the configuration and `$MARKETLAB_EXT` are never picked up implicitly, unlike the command line
    /// of the simulator: see [`WorldSpec::like_cli`]).
    pub base_sidecar: Option<PathBuf>,
    /// Directory the relative paths of the configuration (symbol file, input files) and a relative
    /// `replay_dir` are resolved against. `None` leaves them relative to the working directory, as the
    /// command line of the simulator does.
    pub base_dir: Option<PathBuf>,
    /// Patches applied to the configuration and to the sidecar before they are parsed.
    pub overrides: Overrides,
    /// Global seed (authoritative over the one in the configuration).
    pub seed: u64,
    /// Simulated horizon in nanoseconds. It is part of the identity of the world: the event-log hash of
    /// the first `t` nanoseconds of a longer world is not the hash of a world of horizon `t`.
    pub duration_ns: i64,
    /// Directory with the perpetual zips of a `replay` fundamental (`None` = `$MARKETLAB_REPLAY_DIR` or
    /// the default of the simulator).
    pub replay_dir: Option<PathBuf>,
    /// Transformation of the perpetual tape.
    pub tape: TapeTransform,
    /// Seats hosted after the population (empty = a pure world, bit-for-bit the simulator's run).
    pub seats: Vec<SeatSpec>,
    /// Whether every agent is wrapped in a transparent probe.
    pub probe: ProbeMode,
}

impl WorldSpec {
    /// A pure world over `base_config`: no sidecar, no seats, no probes, the tape as loaded.
    ///
    /// No sidecar means no sidecar, even when `<config>.ext.yaml` exists or `$MARKETLAB_EXT` is set:
    /// the command line of the simulator (`marketlab sim run --config X`) would apply that sidecar, so
    /// the two would run different models. [`WorldSpec::like_cli`] resolves the sidecar as the command
    /// line does.
    pub fn new(base_config: impl Into<PathBuf>, seed: u64, duration_ns: i64) -> Self {
        WorldSpec {
            model: crate::model::DEFAULT_MODEL,
            base_config: base_config.into(),
            base_sidecar: None,
            base_dir: None,
            overrides: Overrides::identity(),
            seed,
            duration_ns,
            replay_dir: None,
            tape: TapeTransform::Identity,
            seats: Vec::new(),
            probe: ProbeMode::Off,
        }
    }

    /// Like [`WorldSpec::new`], with `base_dir` set and the sidecar the command line of the simulator
    /// would apply to `base_config`: the file named by `$MARKETLAB_EXT` if it is set and not empty,
    /// else `<config>.ext.yaml` next to the configuration if it exists, else none (the lookup of
    /// `marketlab_host::ext::find_ext_path`, which `marketlab sim run` uses). A relative `base_config`
    /// is looked up relative to `base_dir`. The sidecar found is written into the specification, so the
    /// world does not depend on the environment once built.
    ///
    /// # Errors
    /// Fails if `$MARKETLAB_EXT` is set but does not name a file.
    pub fn like_cli(
        base_config: impl Into<PathBuf>,
        base_dir: Option<PathBuf>,
        seed: u64,
        duration_ns: i64,
    ) -> anyhow::Result<Self> {
        let mut spec = WorldSpec::new(base_config, seed, duration_ns);
        let config = match &base_dir {
            Some(dir) if spec.base_config.is_relative() => dir.join(&spec.base_config),
            _ => spec.base_config.clone(),
        };
        spec.base_sidecar = marketlab_host::ext::find_ext_path(&config)?;
        spec.base_dir = base_dir;
        Ok(spec)
    }
}

/// Patches on the configuration and the sidecar: parameter ids of [`crate::params`] with their values.
/// The patches are applied to the YAML value of the configuration and to the parsed sidecar before
/// either is read, so the validation of the simulator's reader still runs on what is simulated. The
/// empty set is the identity: the configuration and the sidecar are read exactly as they are on disk.
///
/// Only the parameters whose target is the configuration or the sidecar belong here; the seed and the
/// latency of the seats are fields of [`WorldSpec`] of their own.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Overrides {
    /// Value of every patched parameter, by id.
    pub values: BTreeMap<String, f64>,
}

impl Overrides {
    /// No patch at all.
    pub fn identity() -> Self {
        Overrides::default()
    }

    /// Whether the overrides change nothing.
    pub fn is_identity(&self) -> bool {
        self.values.is_empty()
    }

    /// Overrides with one more value.
    pub fn with(mut self, id: impl Into<String>, value: f64) -> Self {
        self.values.insert(id.into(), value);
        self
    }
}

/// One shock of the perpetual price: from `at_ns` on, every print is shifted by `bp` basis points,
/// reached linearly over `ramp_ns`, for `duration_ns`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PerpShock {
    /// Start of the shock, in nanoseconds since the start of the window. Prints strictly before it are
    /// untouched, so the world is identical to the unshocked one up to this instant.
    pub at_ns: i64,
    /// Size of the shift in basis points of each print (negative = down).
    pub bp: f64,
    /// Length of the shock; `None` = until the end of the tape. When it ends the shift is gone at once.
    pub duration_ns: Option<i64>,
    /// Time over which the shift grows linearly from 0 to `bp`; 0 = a step.
    pub ramp_ns: i64,
}

impl PerpShock {
    /// A step shock.
    pub fn step(at_ns: i64, bp: f64, duration_ns: Option<i64>) -> Self {
        PerpShock {
            at_ns,
            bp,
            duration_ns,
            ramp_ns: 0,
        }
    }

    /// Basis points of the shift at `t_ns` (nanoseconds since the start of the window).
    pub fn bp_at(&self, t_ns: i64) -> f64 {
        if t_ns < self.at_ns || self.duration_ns.is_some_and(|d| t_ns >= self.at_ns.saturating_add(d)) {
            return 0.0;
        }
        let elapsed = t_ns - self.at_ns;
        if self.ramp_ns > 0 && elapsed < self.ramp_ns {
            self.bp * elapsed as f64 / self.ramp_ns as f64
        } else {
            self.bp
        }
    }
}

/// Transformation applied to the perpetual tape after it is loaded. Both routes by which the perpetual
/// reaches the agents (the reference feeds of the kernel and the replayed fundamental) are built from
/// the transformed tape.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum TapeTransform {
    /// The tape as loaded.
    #[default]
    Identity,
    /// Shocks of the perpetual price; where several overlap, their basis points add up.
    Shocks(Vec<PerpShock>),
}

impl TapeTransform {
    /// A single step shock (the shape of the earlier `Shock` variant).
    pub fn shock(at_ns: i64, bp: f64, duration_ns: Option<i64>) -> Self {
        TapeTransform::Shocks(vec![PerpShock::step(at_ns, bp, duration_ns)])
    }

    /// The transformation of a list of shocks: the identity when the list is empty.
    pub fn of_shocks(shocks: Vec<PerpShock>) -> Self {
        if shocks.is_empty() {
            TapeTransform::Identity
        } else {
            TapeTransform::Shocks(shocks)
        }
    }

    /// The shocks of the transformation (none for the identity).
    pub fn shocks(&self) -> &[PerpShock] {
        match self {
            TapeTransform::Identity => &[],
            TapeTransform::Shocks(s) => s,
        }
    }

    /// Whether the tape is left as loaded.
    pub fn is_identity(&self) -> bool {
        self.shocks().is_empty()
    }
}

/// A seat: an idle agent hosted after the whole population, on whose behalf orders are injected from
/// outside at step boundaries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SeatSpec {
    /// Constant latency from the seat to the exchange, in nanoseconds.
    pub inbound_ns: i64,
    /// Constant latency from the exchange to the seat, in nanoseconds.
    pub outbound_ns: i64,
    /// Initial quote-asset balance, in balance units.
    pub quote_units: i64,
    /// Initial base-asset balance, in balance units.
    pub base_units: i64,
}

impl SeatSpec {
    /// Balance given to each asset of a seat by [`SeatSpec::wide`], in balance units.
    pub const WIDE_BALANCE_UNITS: i64 = 1_000_000_000_000_000;

    /// A seat with the given constant latencies and balances that never bind.
    pub fn wide(inbound_ns: i64, outbound_ns: i64) -> Self {
        SeatSpec {
            inbound_ns,
            outbound_ns,
            quote_units: Self::WIDE_BALANCE_UNITS,
            base_units: Self::WIDE_BALANCE_UNITS,
        }
    }
}

/// Whether the agents are wrapped in probes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ProbeMode {
    /// Agents are hosted exactly as the factory builds them.
    #[default]
    Off,
    /// Every agent is wrapped in a [`crate::probe::Probe`].
    On,
}
