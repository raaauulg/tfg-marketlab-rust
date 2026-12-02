//! The parameters a person can change before a world is built: their ids, ranges and the exact patch
//! each one makes on the configuration or on the behaviour sidecar.
//!
//! Every parameter of the population is consumed when the agents are built, so a change of parameter
//! means a new world from `t = 0`. A parameter is identified by a stable id in lower case with dots
//! (`population.zi`, `latency.default`, `mm.gain_fast`, ...). Its value is always a number, in the unit
//! of the catalogue ([`ParamDef::unit`]); the patch turns it into the keys of the configuration (and of
//! the sidecar) that the simulator reads, and the reader of the simulator then validates the result as
//! it validates any configuration.
//!
//! Most targets are keys of the configuration or of the sidecar ([`Target::Config`],
//! [`Target::Sidecar`], [`Target::Both`]). Two are fields of the specification instead: the seed
//! ([`Target::Seed`]) and the latency of the desk seats ([`Target::SeatLatency`]); the caller applies
//! them, and [`crate::spec::Overrides`] holds only the others.
//!
//! The ranges:
//!
//! * `ui`: what the controls allow. A value outside is refused.
//! * the validated domain ([`Domain`]): the pre-registered calibration range where there is one;
//!   otherwise the model was validated only at the value of its preset. A value outside the domain is
//!   accepted and marked.
//!
//! Combinations the model must not take are refused here with a message (the endogeneity rule of the
//! calibration: every route from the perpetual takes at least 100 ms and `gain_fast` stays at or
//! below 0.95; the event taker is exactly one agent), and the reader of the simulator refuses the rest.

use crate::spec::{Overrides, WorldSpec};
use anyhow::{anyhow, bail, Context, Result};
use marketlab_config::parse_duration_ns;
use serde_json::{Map, Number, Value};
use std::collections::BTreeMap;

/// Whether a parameter takes whole numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A whole number.
    Int,
    /// Any real number of the range.
    Float,
}

impl Kind {
    /// Name used by the API (`int`, `float`).
    pub fn name(self) -> &'static str {
        match self {
            Kind::Int => "int",
            Kind::Float => "float",
        }
    }
}

/// Where the model was validated for a parameter.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Domain {
    /// The pre-registered calibration range.
    Range(f64, f64),
    /// Only at the value of the preset: any other value is outside the validated domain.
    PresetOnly,
    /// The parameter is not part of the model (the seed, the desk): no domain.
    Free,
}

/// What a parameter patches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
    /// Keys of the simulation configuration.
    Config,
    /// Keys of the behaviour sidecar.
    Sidecar,
    /// Keys of both.
    Both,
    /// The seed of the specification (applied by the caller).
    Seed,
    /// The constant latency of the desk seats, both ways (applied by the caller).
    SeatLatency,
}

impl Target {
    /// Whether [`crate::spec::Overrides`] carries the parameter (a key of the configuration or of the
    /// sidecar).
    pub fn is_world_patch(self) -> bool {
        matches!(self, Target::Config | Target::Sidecar | Target::Both)
    }
}

/// One parameter of the catalogue.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ParamDef {
    /// Stable id.
    pub id: &'static str,
    /// Group of the panel: `general`, `population`, `intensities`, `latencies`, `market_makers`, `fees`,
    /// `desk`.
    pub group: &'static str,
    /// Whole or real numbers.
    pub kind: Kind,
    /// Unit of the value (`agents`, `1/s`, `x`, `p`, `ms`, `ticks`, `USDT`, `msg/s`, `bp`, or empty).
    pub unit: &'static str,
    /// Range the controls allow.
    pub ui: (f64, f64),
    /// Step of the controls.
    pub step: f64,
    /// Where the model was validated.
    pub domain: Domain,
    /// Shown but not editable, with the reason.
    pub fixed: Option<&'static str>,
    /// What it patches.
    pub target: Target,
}

#[allow(clippy::too_many_arguments)]
const fn p(
    id: &'static str,
    group: &'static str,
    kind: Kind,
    unit: &'static str,
    ui: (f64, f64),
    step: f64,
    domain: Domain,
    target: Target,
) -> ParamDef {
    ParamDef {
        id,
        group,
        kind,
        unit,
        ui,
        step,
        domain,
        fixed: None,
        target,
    }
}

const fn fixed(id: &'static str, group: &'static str, kind: Kind, unit: &'static str, note: &'static str) -> ParamDef {
    ParamDef {
        id,
        group,
        kind,
        unit,
        ui: (0.0, 0.0),
        step: 1.0,
        domain: Domain::PresetOnly,
        fixed: Some(note),
        target: Target::Config,
    }
}

use Domain::{Free, PresetOnly, Range};
use Kind::{Float, Int};
use Target::{Both, Config, SeatLatency, Seed, Sidecar};

/// The lower end of every delay by which the perpetual reaches an agent, in ms (endogeneity rule of the
/// calibration).
pub const PERP_DELAY_FLOOR_MS: f64 = 100.0;

/// Highest `gain_fast` of the market makers allowed by the endogeneity rule.
pub const GAIN_FAST_MAX: f64 = 0.95;

/// The catalogue, in the order of the panel. Ranges of the controls and of the calibration follow the
/// plan of the terminal (its parameter table) and the pre-registered calibration.
pub const CATALOG: &[ParamDef] = &[
    p("seed", "general", Int, "", (0.0, 4_294_967_295.0), 1.0, Free, Seed),
    // population: number of agents of each group
    p(
        "population.zi",
        "population",
        Int,
        "agents",
        (50.0, 300.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.qj",
        "population",
        Int,
        "agents",
        (30.0, 200.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.noise",
        "population",
        Int,
        "agents",
        (10.0, 120.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.mm",
        "population",
        Int,
        "agents",
        (5.0, 30.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.mmq",
        "population",
        Int,
        "agents",
        (3.0, 18.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.fund",
        "population",
        Int,
        "agents",
        (2.0, 30.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.rs",
        "population",
        Int,
        "agents",
        (2.0, 30.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "population.tf",
        "population",
        Int,
        "agents",
        (10.0, 60.0),
        1.0,
        PresetOnly,
        Config,
    ),
    fixed(
        "population.arb",
        "population",
        Int,
        "agents",
        "the event taker is exactly one agent: the code requires count 1",
    ),
    // intensities
    p(
        "zi.wakeup",
        "intensities",
        Float,
        "1/s",
        (0.1, 0.4),
        0.01,
        Range(0.1, 0.4),
        Config,
    ),
    p(
        "qj.wakeup_scale",
        "intensities",
        Float,
        "x",
        (0.5, 2.0),
        0.05,
        Range(0.5, 2.0),
        Config,
    ),
    p(
        "noise.wakeup_scale",
        "intensities",
        Float,
        "x",
        (0.5, 2.0),
        0.05,
        PresetOnly,
        Config,
    ),
    p(
        "zi.p_cancel",
        "intensities",
        Float,
        "p",
        (0.12, 0.38),
        0.01,
        Range(0.12, 0.38),
        Config,
    ),
    p(
        "rs.p_start",
        "intensities",
        Float,
        "p",
        (0.015, 0.1),
        0.005,
        Range(0.015, 0.1),
        Sidecar,
    ),
    p(
        "tf.m_small_scale",
        "intensities",
        Float,
        "x",
        (0.6, 1.4),
        0.05,
        Range(0.6, 1.4),
        Sidecar,
    ),
    p(
        "fund.threshold_scale",
        "intensities",
        Float,
        "x",
        (0.5, 1.5),
        0.05,
        Range(0.5, 1.5),
        Config,
    ),
    // latencies (medians, both ways)
    p(
        "latency.default",
        "latencies",
        Float,
        "ms",
        (0.2, 20.0),
        0.1,
        PresetOnly,
        Config,
    ),
    p(
        "latency.fast",
        "latencies",
        Float,
        "ms",
        (0.05, 5.0),
        0.01,
        PresetOnly,
        Config,
    ),
    p(
        "latency.slow",
        "latencies",
        Float,
        "ms",
        (5.0, 200.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "latency.tf_lat",
        "latencies",
        Float,
        "ms",
        (0.05, 10.0),
        0.01,
        PresetOnly,
        Config,
    ),
    p(
        "latency.perp_high",
        "latencies",
        Float,
        "ms",
        (110.0, 400.0),
        5.0,
        Range(110.0, 250.0),
        Both,
    ),
    // market makers (groups mm and mmq of the sidecar, always with the same values)
    p(
        "mm.d_ticks",
        "market_makers",
        Int,
        "ticks",
        (120.0, 600.0),
        10.0,
        Range(120.0, 600.0),
        Sidecar,
    ),
    p(
        "mm.quote_notional",
        "market_makers",
        Int,
        "USDT",
        (8_000.0, 30_000.0),
        500.0,
        Range(8_000.0, 30_000.0),
        Sidecar,
    ),
    p(
        "mm.gain_fast",
        "market_makers",
        Float,
        "",
        (0.55, GAIN_FAST_MAX),
        0.01,
        Range(0.55, 0.95),
        Sidecar,
    ),
    p(
        "mm.herd_phi",
        "market_makers",
        Float,
        "",
        (0.15, 0.6),
        0.01,
        Range(0.15, 0.6),
        Sidecar,
    ),
    p(
        "mm.msg_budget",
        "market_makers",
        Int,
        "msg/s",
        (5.0, 40.0),
        1.0,
        PresetOnly,
        Sidecar,
    ),
    // fees charged by the exchange (the accounting tables of the study are applied by the front end)
    p(
        "fees.engine.maker",
        "fees",
        Int,
        "bp",
        (0.0, 20.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "fees.engine.taker",
        "fees",
        Int,
        "bp",
        (0.0, 20.0),
        1.0,
        PresetOnly,
        Config,
    ),
    p(
        "fees.engine.mm.maker",
        "fees",
        Float,
        "bp",
        (0.0, 20.0),
        0.1,
        PresetOnly,
        Config,
    ),
    fixed(
        "fees.engine.mm.taker",
        "fees",
        Float,
        "bp",
        "the market makers never take liquidity: their taker fee changes nothing",
    ),
    // the desk
    p(
        "desk.latency",
        "desk",
        Float,
        "ms",
        (0.1, 500.0),
        0.1,
        Free,
        SeatLatency,
    ),
];

/// The definition of a parameter.
pub fn def(id: &str) -> Option<&'static ParamDef> {
    CATALOG.iter().find(|d| d.id == id)
}

// ---- reading and writing the keys ------------------------------------------------------------------

/// Groups of the sidecar whose values the market-maker parameters set together.
const MM_GROUPS: [&str; 2] = ["mm", "mmq"];

fn population_group<'a>(config: &'a Value, name: &str) -> Option<&'a Map<String, Value>> {
    config
        .get("population")?
        .as_array()?
        .iter()
        .filter_map(Value::as_object)
        .find(|g| g.get("name").and_then(Value::as_str) == Some(name))
}

fn population_group_mut<'a>(config: &'a mut Value, name: &str) -> Result<&'a mut Map<String, Value>> {
    config
        .get_mut("population")
        .and_then(Value::as_array_mut)
        .and_then(|a| {
            a.iter_mut()
                .filter_map(Value::as_object_mut)
                .find(|g| g.get("name").and_then(Value::as_str) == Some(name))
        })
        .ok_or_else(|| anyhow!("the configuration has no population group {name:?}"))
}

fn at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a Value> {
    path.iter().try_fold(v, |v, k| v.get(*k))
}

fn at_mut<'a>(v: &'a mut Value, path: &[&str]) -> Result<&'a mut Value> {
    let mut cur = v;
    for k in path {
        cur = cur.get_mut(*k).ok_or_else(|| anyhow!("no key {}", path.join(".")))?;
    }
    Ok(cur)
}

fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64)
}

/// A number written as a whole number when `kind` asks for one (or when the key held one and the value
/// is whole), so that the readers of the simulator see the type they expect.
fn number(value: f64, whole: bool) -> Value {
    if whole && value.fract() == 0.0 && value.abs() < 9.0e15 {
        Value::Number(Number::from(value as i64))
    } else {
        Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

fn set_number(slot: &mut Value, value: f64, kind: Kind) {
    let whole = kind == Kind::Int || slot.is_i64() || slot.is_u64();
    *slot = number(value, whole);
}

/// Milliseconds of a duration text of the configuration (`"2ms"`, `"200us"`).
fn duration_ms(v: Option<&Value>) -> Option<f64> {
    let ns = parse_duration_ns(v?.as_str()?).ok()?;
    Some(ns as f64 / 1e6)
}

/// A duration text for `ms` milliseconds, exact to the nanosecond.
fn duration_text(ms: f64) -> String {
    let ns = (ms * 1e6).round() as i64;
    if ns % 1_000 == 0 {
        format!("{}us", ns / 1_000)
    } else {
        format!("{ns}ns")
    }
}

/// The latency profile named `name` (`default` or one of `latency.profiles`).
fn profile<'a>(config: &'a Value, name: &str) -> Option<&'a Value> {
    match name {
        "default" => at(config, &["latency", "default"]),
        _ => at(config, &["latency", "profiles", name]),
    }
}

fn profile_mut<'a>(config: &'a mut Value, name: &str) -> Result<&'a mut Value> {
    match name {
        "default" => at_mut(config, &["latency", "default"]),
        _ => at_mut(config, &["latency", "profiles", name]),
    }
    .with_context(|| format!("the configuration has no latency profile {name:?}"))
}

fn latency_profile_of(id: &str) -> Option<&'static str> {
    Some(match id {
        "latency.default" => "default",
        "latency.fast" => "fast",
        "latency.slow" => "slow",
        "latency.tf_lat" => "tf_lat",
        _ => return None,
    })
}

fn sidecar_group<'a>(doc: &'a Value, name: &str) -> Option<&'a Map<String, Value>> {
    doc.get("groups")?.get(name)?.as_object()
}

fn sidecar_group_mut<'a>(doc: &'a mut Value, name: &str) -> Result<&'a mut Map<String, Value>> {
    doc.get_mut("groups")
        .and_then(|g| g.get_mut(name))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| anyhow!("the sidecar has no group {name:?}"))
}

/// Sets `key` of the market-maker groups of the sidecar (both must have it).
fn set_mm(doc: &mut Value, key: &str, value: f64, kind: Kind) -> Result<()> {
    for g in MM_GROUPS {
        let slot = sidecar_group_mut(doc, g)?
            .get_mut(key)
            .ok_or_else(|| anyhow!("the sidecar group {g:?} has no {key}"))?;
        set_number(slot, value, kind);
    }
    Ok(())
}

/// The fee of a group, in basis points (`maker_rate_e8` / `taker_rate_e8` are rates times 1e8).
fn group_fee_bp(config: &Value, group: &str, key: &str) -> Option<f64> {
    num(population_group(config, group)?.get("fees")?.get(key)).map(|e8| e8 / 10_000.0)
}

/// The value of a parameter in a configuration (as a YAML value) and a sidecar document, in the unit of
/// the catalogue; `None` when the preset has no such key or the parameter is not a key at all (the seed,
/// the desk). Multipliers read as 1.
pub fn read(id: &str, config: &Value, sidecar: Option<&Value>) -> Option<f64> {
    if let Some(name) = id.strip_prefix("population.") {
        return num(population_group(config, name)?.get("count"));
    }
    if let Some(name) = latency_profile_of(id) {
        return duration_ms(profile(config, name)?.get("inbound")?.get("median"));
    }
    let side = |name: &str| sidecar.and_then(|d| sidecar_group(d, name));
    match id {
        "zi.wakeup" => num(population_group(config, "zi")?
            .get("params")?
            .get("wakeup_rate_per_s")?
            .get("median")),
        "qj.wakeup_scale" | "noise.wakeup_scale" | "fund.threshold_scale" => {
            let group = id.split('.').next()?;
            population_group(config, group)?;
            Some(1.0)
        }
        "tf.m_small_scale" => side("tf")?.get("m_small").map(|_| 1.0),
        "zi.p_cancel" => num(population_group(config, "zi")?.get("params")?.get("p_cancel")),
        "rs.p_start" => num(side("rs")?.get("p_start")),
        "latency.perp_high" => duration_ms(profile(config, "perc_rs")?.get("outbound")?.get("high")),
        "mm.d_ticks" => num(side("mm")?.get("D_ticks_median")),
        "mm.quote_notional" => num(side("mm")?.get("quote_notional")),
        "mm.gain_fast" => num(side("mm")?.get("gain_fast")),
        "mm.herd_phi" => num(side("mm")?.get("herd_phi")),
        "mm.msg_budget" => num(side("mm")?.get("msg_budget_per_s")),
        "fees.engine.maker" => num(at(config, &["fees", "maker_bps"])),
        "fees.engine.taker" => num(at(config, &["fees", "taker_bps"])),
        "fees.engine.mm.maker" => group_fee_bp(config, "mm", "maker_rate_e8"),
        "fees.engine.mm.taker" => group_fee_bp(config, "mm", "taker_rate_e8"),
        _ => None,
    }
}

/// Multiplies the number at `path` of a population group.
fn scale_group(config: &mut Value, group: &str, path: &[&str], factor: f64) -> Result<()> {
    let g = population_group_mut(config, group)?;
    let mut cur: &mut Value = g
        .get_mut(path[0])
        .ok_or_else(|| anyhow!("group {group:?} has no {}", path[0]))?;
    for k in &path[1..] {
        cur = cur
            .get_mut(*k)
            .ok_or_else(|| anyhow!("group {group:?} has no {}", path.join(".")))?;
    }
    let base = cur
        .as_f64()
        .ok_or_else(|| anyhow!("{group}.{} is not a number", path.join(".")))?;
    *cur = number(base * factor, false);
    Ok(())
}

/// Applies the configuration part of parameter `id` to `config` (a YAML value of the configuration).
/// Parameters without a configuration part leave it unchanged.
///
/// # Errors
/// Fails if the parameter is unknown, or the configuration lacks a key the parameter patches.
pub fn patch_config(id: &str, value: f64, config: &mut Value) -> Result<()> {
    let d = def(id).ok_or_else(|| anyhow!("unknown parameter {id:?}"))?;
    if !matches!(d.target, Target::Config | Target::Both) {
        return Ok(());
    }
    let out = (|| -> Result<()> {
        if let Some(name) = id.strip_prefix("population.") {
            let g = population_group_mut(config, name)?;
            g.insert("count".into(), number(value, true));
            return Ok(());
        }
        if let Some(name) = latency_profile_of(id) {
            let prof = profile_mut(config, name)?;
            for dir in ["inbound", "outbound"] {
                let slot = prof
                    .get_mut(dir)
                    .and_then(|d| d.get_mut("median"))
                    .ok_or_else(|| anyhow!("the latency profile {name:?} has no {dir} median"))?;
                *slot = Value::String(duration_text(value));
            }
            return Ok(());
        }
        match id {
            "zi.wakeup" => {
                let g = population_group_mut(config, "zi")?;
                let slot = g
                    .get_mut("params")
                    .and_then(|p| p.get_mut("wakeup_rate_per_s"))
                    .and_then(|w| w.get_mut("median"))
                    .ok_or_else(|| anyhow!("group zi has no wakeup_rate_per_s.median"))?;
                *slot = number(value, false);
            }
            "qj.wakeup_scale" => scale_group(config, "qj", &["params", "wakeup_rate_per_s", "median"], value)?,
            "noise.wakeup_scale" => scale_group(config, "noise", &["params", "wakeup_rate_per_s", "median"], value)?,
            "fund.threshold_scale" => {
                let g = population_group_mut(config, "fund")?;
                let t = g
                    .get_mut("params")
                    .and_then(|p| p.get_mut("threshold_bps"))
                    .ok_or_else(|| anyhow!("group fund has no threshold_bps"))?;
                let keys: &[&str] = if t.get("low").is_some() {
                    &["low", "high"]
                } else {
                    &["median"]
                };
                for k in keys {
                    let slot = t.get_mut(*k).ok_or_else(|| anyhow!("fund.threshold_bps has no {k}"))?;
                    let base = slot
                        .as_f64()
                        .ok_or_else(|| anyhow!("fund.threshold_bps.{k} is not a number"))?;
                    *slot = number(base * value, false);
                }
            }
            "zi.p_cancel" => {
                // the code normalises the three probabilities by their sum; the cancel share moves
                // against the limit share, as in the calibration (`p_limit = 0.885 - p_cancel`)
                let params = population_group_mut(config, "zi")?
                    .get_mut("params")
                    .ok_or_else(|| anyhow!("group zi has no params"))?;
                let cancel = num(params.get("p_cancel")).ok_or_else(|| anyhow!("zi has no p_cancel"))?;
                let limit = num(params.get("p_limit")).ok_or_else(|| anyhow!("zi has no p_limit"))?;
                let new_limit = limit + cancel - value;
                params["p_cancel"] = number(value, false);
                params["p_limit"] = number(new_limit, false);
            }
            "latency.perp_high" => {
                let low = duration_ms(profile(config, "perc_rs").and_then(|p| at(p, &["outbound", "low"])))
                    .ok_or_else(|| anyhow!("the latency profile perc_rs has no outbound low"))?;
                for name in ["perc_rs", "mm_lat"] {
                    let slot = profile_mut(config, name)?
                        .get_mut("outbound")
                        .and_then(|o| o.get_mut("high"))
                        .ok_or_else(|| anyhow!("the latency profile {name:?} has no outbound high"))?;
                    *slot = Value::String(duration_text(value));
                }
                // the fundamentalists perceive the perpetual through their inbound latency: its median
                // stays in the middle of the band, as in the preset (150 ms for 100-200 ms)
                let slot = profile_mut(config, "perc")?
                    .get_mut("inbound")
                    .and_then(|o| o.get_mut("median"))
                    .ok_or_else(|| anyhow!("the latency profile perc has no inbound median"))?;
                *slot = Value::String(duration_text((low + value) / 2.0));
            }
            "fees.engine.maker" | "fees.engine.taker" => {
                let key = if id.ends_with("maker") {
                    "maker_bps"
                } else {
                    "taker_bps"
                };
                let slot = at_mut(config, &["fees", key])?;
                *slot = number(value, true);
            }
            "fees.engine.mm.maker" => {
                for g in MM_GROUPS {
                    let fees = population_group_mut(config, g)?
                        .get_mut("fees")
                        .and_then(Value::as_object_mut)
                        .ok_or_else(|| anyhow!("group {g:?} has no fees"))?;
                    fees.insert("maker_rate_e8".into(), number((value * 10_000.0).round(), true));
                }
            }
            other => bail!("parameter {other:?} has no patch of the configuration"),
        }
        Ok(())
    })();
    out.with_context(|| format!("parameter {id}"))
}

/// Applies the sidecar part of parameter `id` to the document of a sidecar. Parameters without a
/// sidecar part leave it unchanged.
///
/// # Errors
/// Fails if the parameter is unknown or the sidecar lacks a key the parameter patches.
pub fn patch_sidecar(id: &str, value: f64, doc: &mut Value) -> Result<()> {
    let d = def(id).ok_or_else(|| anyhow!("unknown parameter {id:?}"))?;
    if !matches!(d.target, Target::Sidecar | Target::Both) {
        return Ok(());
    }
    let out = (|| -> Result<()> {
        match id {
            "rs.p_start" => {
                let slot = sidecar_group_mut(doc, "rs")?
                    .get_mut("p_start")
                    .ok_or_else(|| anyhow!("the sidecar group rs has no p_start"))?;
                set_number(slot, value, d.kind);
            }
            "tf.m_small_scale" => {
                let m = sidecar_group_mut(doc, "tf")?
                    .get_mut("m_small")
                    .and_then(Value::as_object_mut)
                    .ok_or_else(|| anyhow!("the sidecar group tf has no m_small mapping"))?;
                for (k, slot) in m.iter_mut() {
                    let base = slot.as_f64().ok_or_else(|| anyhow!("tf.m_small.{k} is not a number"))?;
                    *slot = number(base * value, false);
                }
            }
            "latency.perp_high" => set_mm(doc, "perp_delay_ms_high", value, Kind::Int)?,
            "mm.d_ticks" => set_mm(doc, "D_ticks_median", value, d.kind)?,
            "mm.quote_notional" => set_mm(doc, "quote_notional", value, d.kind)?,
            "mm.herd_phi" => set_mm(doc, "herd_phi", value, d.kind)?,
            "mm.msg_budget" => set_mm(doc, "msg_budget_per_s", value, d.kind)?,
            "mm.gain_fast" => {
                // `gain_long` must not fall below `gain_fast`; it does not enter the anchor, so it is
                // held at the larger of its preset value and `gain_fast`
                for g in MM_GROUPS {
                    let grp = sidecar_group_mut(doc, g)?;
                    let long = num(grp.get("gain_long")).ok_or_else(|| anyhow!("group {g:?} has no gain_long"))?;
                    grp.insert("gain_fast".into(), number(value, false));
                    grp.insert("gain_long".into(), number(long.max(value), false));
                }
            }
            other => bail!("parameter {other:?} has no patch of the sidecar"),
        }
        Ok(())
    })();
    out.with_context(|| format!("parameter {id}"))
}

/// The value, in the preset of `spec` (its configuration and sidecar as on disk, the overrides of `spec`
/// left out), of every parameter of the catalogue of its model ([`crate::model::Model::catalog`]) that is a
/// key of the configuration or of the sidecar and that the preset has. The seed and the desk are not keys:
/// the caller adds them.
///
/// # Errors
/// Fails if the configuration or the sidecar cannot be read.
pub fn preset_values(spec: &WorldSpec) -> Result<BTreeMap<String, f64>> {
    let mut base = spec.clone();
    base.overrides = Overrides::identity();
    let config = crate::config::effective_config_value(&base)?;
    let sidecar = match &spec.base_sidecar {
        Some(p) => Some(crate::config::load_sidecar(&crate::config::resolve_path(spec, p)?)?.doc),
        None => None,
    };
    let model = crate::model::get(spec.model)?;
    let mut out = BTreeMap::new();
    for d in model.catalog().iter().filter(|d| d.target.is_world_patch()) {
        if let Some(v) = model.read(d.id, &config, sidecar.as_ref()) {
            out.insert(d.id.to_string(), v);
        }
    }
    Ok(out)
}

// ---- validation ------------------------------------------------------------------------------------

/// Checks a value against the catalogue alone: the parameter exists and is editable, the value is a
/// finite number of the right kind inside the range of the controls, and it keeps the rules the model
/// must not break. The message says why not.
///
/// # Errors
/// Returns the reason the value is refused.
pub fn check(id: &str, value: f64) -> std::result::Result<(), String> {
    let Some(d) = def(id) else {
        return Err(format!("unknown parameter {id:?}"));
    };
    if let Some(note) = d.fixed {
        return Err(format!("{id} cannot be changed: {note}"));
    }
    if !value.is_finite() {
        return Err(format!("{id} must be a finite number"));
    }
    if d.kind == Kind::Int && value.fract() != 0.0 {
        return Err(format!("{id} must be a whole number"));
    }
    match id {
        "mm.gain_fast" if value > GAIN_FAST_MAX => {
            return Err(format!(
                "{id} must stay at or below {GAIN_FAST_MAX}: above it the market makers would follow the \
                 perpetual faster than the endogeneity rule of the calibration allows"
            ))
        }
        "latency.perp_high" if value <= PERP_DELAY_FLOOR_MS => {
            return Err(format!(
                "{id} must stay above {PERP_DELAY_FLOOR_MS} ms: every route from the perpetual to an agent \
                 takes at least {PERP_DELAY_FLOOR_MS} ms (endogeneity rule of the calibration)"
            ))
        }
        _ => {}
    }
    let (lo, hi) = d.ui;
    if value < lo || value > hi {
        let unit = if d.unit.is_empty() {
            String::new()
        } else {
            format!(" {}", d.unit)
        };
        return Err(format!("{id} must be between {lo} and {hi}{unit}, got {value}"));
    }
    Ok(())
}

/// Whether `value` lies outside the domain the model was validated on (`default` is the value of the
/// preset).
pub fn outside_domain(d: &ParamDef, value: f64, default: f64) -> bool {
    match d.domain {
        Domain::Range(lo, hi) => value < lo - 1e-12 || value > hi + 1e-12,
        Domain::PresetOnly => value != default,
        Domain::Free => false,
    }
}

/// The catalogue entry as the API describes it: `{id, group, kind, unit, default, ui, calibrated?, step,
/// fixed?, note?}` (`calibrated` is `[default, default]` for a parameter validated only at its preset).
pub fn describe(d: &ParamDef, default: f64) -> Value {
    let mut m = Map::new();
    m.insert("id".into(), Value::from(d.id));
    m.insert("group".into(), Value::from(d.group));
    m.insert("kind".into(), Value::from(d.kind.name()));
    m.insert("unit".into(), Value::from(d.unit));
    m.insert("default".into(), number(default, d.kind == Kind::Int));
    if d.fixed.is_some() {
        m.insert(
            "ui".into(),
            Value::from(vec![number(default, true), number(default, true)]),
        );
    } else {
        m.insert(
            "ui".into(),
            Value::from(vec![
                number(d.ui.0, d.kind == Kind::Int),
                number(d.ui.1, d.kind == Kind::Int),
            ]),
        );
    }
    match d.domain {
        Domain::Range(lo, hi) => {
            m.insert("calibrated".into(), Value::from(vec![lo, hi]));
        }
        Domain::PresetOnly => {
            m.insert(
                "calibrated".into(),
                Value::from(vec![
                    number(default, d.kind == Kind::Int),
                    number(default, d.kind == Kind::Int),
                ]),
            );
        }
        Domain::Free => {}
    }
    m.insert("step".into(), number(d.step, d.kind == Kind::Int));
    if let Some(note) = d.fixed {
        m.insert("fixed".into(), Value::from(true));
        m.insert("note".into(), Value::from(note));
    }
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config() -> Value {
        json!({
            "fees": {"maker_bps": 10, "taker_bps": 10},
            "latency": {
                "default": {"inbound": {"dist": "lognormal", "median": "2ms"}, "outbound": {"dist": "lognormal", "median": "2ms"}},
                "profiles": {
                    "perc": {"inbound": {"median": "150ms"}, "outbound": {"median": "2ms"}},
                    "perc_rs": {"inbound": {"median": "200us"}, "outbound": {"dist": "uniform", "low": "100ms", "high": "200ms"}},
                    "mm_lat": {"inbound": {"median": "200us"}, "outbound": {"dist": "uniform", "low": "100ms", "high": "200ms"}},
                }
            },
            "population": [
                {"name": "zi", "count": 150, "params": {"wakeup_rate_per_s": {"median": 0.2}, "p_limit": 0.635, "p_cancel": 0.25}},
                {"name": "mm", "count": 15, "fees": {"maker_rate_e8": 0, "taker_rate_e8": 100000}},
                {"name": "mmq", "count": 9, "fees": {"maker_rate_e8": 0, "taker_rate_e8": 100000}},
                {"name": "fund", "count": 10, "params": {"threshold_bps": {"dist": "uniform", "low": 1.0, "high": 2.0}}},
            ]
        })
    }

    #[test]
    fn the_catalogue_has_unique_ids_and_sane_ranges() {
        for (i, d) in CATALOG.iter().enumerate() {
            assert!(CATALOG[..i].iter().all(|e| e.id != d.id), "{} twice", d.id);
            assert!(d
                .id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '_'));
            if d.fixed.is_none() {
                assert!(d.ui.0 < d.ui.1 && d.step > 0.0, "{}", d.id);
            }
            if let Domain::Range(lo, hi) = d.domain {
                assert!(
                    d.ui.0 <= lo && hi <= d.ui.1,
                    "{}: the calibration lies inside the controls",
                    d.id
                );
            }
        }
    }

    #[test]
    fn patches_write_the_keys_the_simulator_reads() {
        let mut c = config();
        patch_config("population.zi", 200.0, &mut c).unwrap();
        patch_config("latency.default", 0.25, &mut c).unwrap();
        patch_config("zi.p_cancel", 0.3, &mut c).unwrap();
        patch_config("latency.perp_high", 250.0, &mut c).unwrap();
        patch_config("fees.engine.mm.maker", 1.1, &mut c).unwrap();
        patch_config("fund.threshold_scale", 0.5, &mut c).unwrap();
        patch_config("fees.engine.taker", 5.0, &mut c).unwrap();
        assert_eq!(c["population"][0]["count"], json!(200));
        assert_eq!(c["latency"]["default"]["inbound"]["median"], "250us");
        assert_eq!(c["latency"]["default"]["outbound"]["median"], "250us");
        let p = &c["population"][0]["params"];
        assert_eq!(p["p_cancel"], json!(0.3));
        assert!((p["p_limit"].as_f64().unwrap() - 0.585).abs() < 1e-12);
        assert_eq!(c["latency"]["profiles"]["perc_rs"]["outbound"]["high"], "250000us");
        assert_eq!(c["latency"]["profiles"]["mm_lat"]["outbound"]["high"], "250000us");
        assert_eq!(c["latency"]["profiles"]["perc"]["inbound"]["median"], "175000us");
        assert_eq!(c["population"][1]["fees"]["maker_rate_e8"], json!(11000));
        assert_eq!(c["population"][2]["fees"]["maker_rate_e8"], json!(11000));
        assert_eq!(c["population"][3]["params"]["threshold_bps"]["low"], json!(0.5));
        assert_eq!(c["population"][3]["params"]["threshold_bps"]["high"], json!(1.0));
        assert_eq!(c["fees"]["taker_bps"], json!(5));
        assert_eq!(duration_text(0.0015), "1500ns");
        // reading gives back what was written
        assert_eq!(read("population.zi", &c, None), Some(200.0));
        assert_eq!(read("latency.default", &c, None), Some(0.25));
        assert_eq!(read("latency.perp_high", &c, None), Some(250.0));
        assert_eq!(read("fees.engine.mm.maker", &c, None), Some(1.1));
        assert_eq!(read("fees.engine.mm.taker", &c, None), Some(10.0));
        // a key the preset lacks is an error that names the parameter
        let err = patch_config("population.tf", 20.0, &mut c).unwrap_err();
        assert!(format!("{err:#}").contains("population.tf"), "{err:#}");
    }

    #[test]
    fn sidecar_patches_move_both_market_maker_groups() {
        let mut doc = json!({"groups": {
            "mm": {"gain_fast": 0.77, "gain_long": 0.93, "D_ticks_median": 300, "perp_delay_ms_high": 200},
            "mmq": {"gain_fast": 0.77, "gain_long": 0.93, "D_ticks_median": 300, "perp_delay_ms_high": 200},
            "tf": {"m_small": {"S": 0.15, "M": 0.308, "L": 0.36}},
        }});
        patch_sidecar("mm.gain_fast", 0.95, &mut doc).unwrap();
        patch_sidecar("mm.d_ticks", 120.0, &mut doc).unwrap();
        patch_sidecar("latency.perp_high", 250.0, &mut doc).unwrap();
        patch_sidecar("tf.m_small_scale", 2.0, &mut doc).unwrap();
        for g in MM_GROUPS {
            assert_eq!(doc["groups"][g]["gain_fast"], json!(0.95));
            assert_eq!(doc["groups"][g]["gain_long"], json!(0.95));
            assert_eq!(doc["groups"][g]["D_ticks_median"], json!(120));
            assert_eq!(doc["groups"][g]["perp_delay_ms_high"], json!(250));
        }
        assert_eq!(doc["groups"]["tf"]["m_small"]["M"], json!(0.616));
        let mut doc2 = doc.clone();
        patch_sidecar("mm.gain_fast", 0.6, &mut doc2).unwrap();
        assert_eq!(
            doc2["groups"]["mm"]["gain_long"],
            json!(0.95),
            "gain_long never falls back below its value"
        );
    }

    #[test]
    fn checks_refuse_with_a_reason() {
        assert!(check("population.zi", 150.0).is_ok());
        assert!(check("population.zi", 150.5).unwrap_err().contains("whole"));
        assert!(check("population.zi", 49.0)
            .unwrap_err()
            .contains("between 50 and 300 agents"));
        assert!(check("population.arb", 2.0).unwrap_err().contains("exactly one"));
        assert!(check("fees.engine.mm.taker", 5.0).unwrap_err().contains("never take"));
        assert!(check("mm.gain_fast", 0.96).unwrap_err().contains("endogeneity"));
        assert!(check("latency.perp_high", 90.0).unwrap_err().contains("100 ms"));
        assert!(check("nope", 1.0).unwrap_err().contains("unknown"));
        assert!(check("zi.wakeup", f64::NAN).unwrap_err().contains("finite"));
        let d = def("mm.gain_fast").unwrap();
        assert!(!outside_domain(d, 0.9, 0.77));
        let d = def("population.zi").unwrap();
        assert!(outside_domain(d, 151.0, 150.0) && !outside_domain(d, 150.0, 150.0));
        assert!(!outside_domain(def("seed").unwrap(), 7.0, 1.0));
    }
}
