//! Parameters of the `relocating_mm` behaviour: validation and conversion of the group's sidecar
//! mapping into [`RelocatingMmParams`] (internal units: ticks, nanoseconds, milli-fractions).
//!
//! The sidecar values arrive as the raw `serde_json::Value` of the YAML mapping. Numbers are read
//! leniently: a float accepts a number, a boolean or a numeric string; an integer truncates floats
//! toward zero; decimals are read exactly from their shortest representation.
//!
//! Options this implementation does not support are refused with an error (never silently ignored):
//! `anchor_mode` other than `midema` (basis and level modes, and with them settle, the
//! reference-move window, the learned basis and `basis_init: template`), and the fill-triggered
//! re-centre (`fill_recentre_notional > 0` and its trades subscription). The non-neutral fair-value
//! keys cannot be combined with `midema`, which has its own reference filters.

use anyhow::{anyhow, bail, Result};
use marketlab_agents::common::round_i64;
use marketlab_agents::fast_tracking::{herd_fraction, Frac, NS_PER_MS};
use marketlab_agents::AgentEnv;
use marketlab_config::{Decimal, Ratio, ResolvedGroup, ResolvedParams};
use serde_json::{Map, Value};

/// Messages kept in reserve in the message budget (relocations need at least this many tokens).
pub const BUDGET_RESERVE_MSGS: i64 = 2;

const PARAM_KEYS: &[&str] = &[
    "behaviour",
    "D_ticks_median",
    "D_sigma",
    "basis_half_life_ms",
    "quote_notional",
    "refill_delay_ms",
    "skew_ticks_per_lot",
    "min_interval_ms",
    "inventory_limit_notional",
    "retarget_min_interval_ms",
    "msg_budget_per_s",
    "msg_burst",
    "fill_recentre_notional",
    "fill_recentre_ticks",
    "fill_recentre_window_ms",
    "fill_recentre_gated",
    "perp_delay_ms_median",
    "perp_delay_sigma",
    "herd_phi",
    "herd_ticks",
    "ft_window_ms",
    "block_p",
    "block_ticks",
    "ft_priority_retarget",
    "ft_priority_window",
    "basis_init",
    "snap_ticks",
    "qi_visible_own",
    "anchor_mode",
    "gain_fast",
    "gain_long",
    "gain_half_life_ms",
    "gain_long2",
    "gain2_half_life_ms",
    "perp_delay_ms_low",
    "perp_delay_ms_high",
    "snap_direction",
    "refill_at_anchor",
    "rejoin_ticks",
    "rejoin_min_lots",
    "live_continuation",
    "mid_half_life_ms",
    "settle_ms",
    "settle_min_lots",
    "deadband_ref",
    "perp_move_ticks",
    "perp_move_window_ms",
    "perp_move_dead_ticks",
    // fair-value keys (must be neutral)
    "perp_weight_fast",
    "perp_slow_half_life_ms",
    "perp_slow2_half_life_ms",
    "perp_slow2_share",
    "flow_kappa_bps",
    "flow_half_life_ms",
    "flow_cap_bps",
    "qi_ticks",
];

/// Per-group parameters of the relocating market maker (`anchor_mode: midema` only).
#[derive(Clone, Debug, PartialEq)]
pub struct RelocatingMmParams {
    /// Median of the per-agent relocation distance `D`, in ticks.
    pub d_ticks_median: f64,
    /// Log-normal sigma of `D` across agents.
    pub d_sigma: f64,
    /// Half-life of the basis filter (validated; unused by this anchor mode).
    pub basis_half_life_ns: i64,
    /// Quote size in lots at a price of one tick, as `(numerator, denominator)`: the notional
    /// divided by the exact `tick_size * step_size`.
    pub lots_num: (i128, i128),
    /// Delay before a filled side is re-quoted, in nanoseconds.
    pub refill_delay_ns: i64,
    /// Inventory skew of the target, in ticks per lot of inventory.
    pub skew_ticks_per_lot: f64,
    /// Minimum time between two relocation decisions, in nanoseconds.
    pub min_interval_ns: i64,
    /// Inventory limit in lots (symmetric).
    pub inventory_limit_lots: i64,
    /// Base asset of the symbol.
    pub base_asset: String,
    /// Balance units of the base asset per lot.
    pub base_units_per_lot: i64,
    /// Minimum order notional in price ticks times lots.
    pub min_notional_ticks: i64,
    /// Symbol of the perpetual reference feed, if the group consumes one.
    pub reference_symbol: Option<String>,
    /// Minimum time between two retargets (a message gate), in nanoseconds.
    pub retarget_min_interval_ns: i64,
    /// Message budget refill rate, in milli-messages per second.
    pub msg_rate_milli_per_s: Option<i64>,
    /// Message budget burst, in messages.
    pub msg_burst: Option<i64>,
    /// Displacement that already triggers a relocation inside a fill window, in ticks.
    pub fill_ticks: i64,
    /// Length of a fill window, in nanoseconds.
    pub fill_window_ns: i64,
    /// Whether relocations inside a fill window go through the message gate.
    pub fill_gated: bool,
    /// Median perception delay of the reference feed, in milliseconds (0 = none).
    pub perp_delay_median_ms: f64,
    /// Log-normal sigma of the perception delay.
    pub perp_delay_sigma: f64,
    /// Fraction of the peak touch size that must be gone for the herd rule (0 = off).
    pub herd_phi: Frac,
    /// Displacement that triggers a relocation inside a herd or block window, in ticks.
    pub herd_ticks: i64,
    /// Look-back and window length of the herd and block rules, in nanoseconds.
    pub ft_window_ns: i64,
    /// Probability of a block episode opening a window, in thousandths.
    pub block_p_milli: i64,
    /// Reference move that makes a block episode, in ticks.
    pub block_ticks: i64,
    /// Windowed moves bypass the message gate when retargeting.
    pub ft_priority: bool,
    /// Windowed moves bypass the message gate for the window's decision and its continuation.
    pub ft_priority_window: bool,
    /// Snap distance in ticks (0 = no snapping).
    pub snap_ticks: i64,
    /// Exclude the agent's own size from the visible touch size.
    pub qi_visible_own: bool,
    /// Weight of the fast reference correction, in thousandths.
    pub gain_fast_milli: i64,
    /// Upper bound of the fast weight, in thousandths.
    pub gain_long_milli: i64,
    /// Half-life of the fast reference filter, in nanoseconds.
    pub gain_half_life_ns: i64,
    /// Weight of the slow reference correction, in thousandths.
    pub gain_long2_milli: i64,
    /// Half-life of the slow reference filter, in nanoseconds.
    pub gain2_half_life_ns: i64,
    /// Lower bound of a uniform perception delay, in milliseconds.
    pub perp_delay_low_ms: Option<i64>,
    /// Upper bound of a uniform perception delay, in milliseconds.
    pub perp_delay_high_ms: Option<i64>,
    /// Reject snap candidates that move against the relocation direction.
    pub snap_direction: bool,
    /// Re-quote empty sides at the last landing instead of the current target.
    pub refill_at_anchor: bool,
    /// Distance behind the touch at which a quote rejoins it, in ticks (0 = off).
    pub rejoin_ticks: i64,
    /// Touch size (lots) needed before a quote rejoins.
    pub rejoin_min_lots: i64,
    /// Continue a relocation toward the live target (always true in this anchor mode).
    pub live_continuation: bool,
    /// Half-life of the mid filter, in nanoseconds.
    pub mid_half_life_ns: i64,
    /// The dead band is measured from the last target instead of the last landing.
    pub deadband_ref_target: bool,
}

// ------------------------------------------------------------------ lenient conversions

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "None",
        Value::Bool(_) => "bool",
        Value::Number(n) if n.is_f64() => "float",
        Value::Number(_) => "int",
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "dict",
    }
}

/// A float from a number, a boolean or a numeric string.
fn py_float(v: &Value, key: &str) -> Result<f64> {
    match v {
        Value::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        Value::Number(n) => n.as_f64().ok_or_else(|| anyhow!("relocating_mm: {key}: not a number")),
        Value::String(s) => {
            let t = s.trim().replace('_', "");
            match t.to_ascii_lowercase().as_str() {
                "inf" | "+inf" | "infinity" | "+infinity" => Ok(f64::INFINITY),
                "-inf" | "-infinity" => Ok(f64::NEG_INFINITY),
                "nan" | "+nan" | "-nan" => Ok(f64::NAN),
                _ => t
                    .parse::<f64>()
                    .map_err(|_| anyhow!("relocating_mm: {key}: could not convert string to float: {s:?}")),
            }
        }
        other => bail!(
            "relocating_mm: {key}: float() argument must be a string or a real number, not {:?}",
            type_name(other)
        ),
    }
}

/// An integer from a number (floats truncate toward zero), a boolean or an integer literal string.
fn py_int(v: &Value, key: &str) -> Result<i64> {
    match v {
        Value::Bool(b) => Ok(*b as i64),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i)
            } else {
                let f = n.as_f64().unwrap();
                if !f.is_finite() {
                    bail!("relocating_mm: {key}: cannot convert float {f} to integer");
                }
                Ok(f.trunc() as i64)
            }
        }
        Value::String(s) => s
            .trim()
            .replace('_', "")
            .parse::<i64>()
            .map_err(|_| anyhow!("relocating_mm: {key}: invalid literal for int(): {s:?}")),
        other => bail!(
            "relocating_mm: {key}: int() argument must be a string or a real number, not {:?}",
            type_name(other)
        ),
    }
}

/// Whether `v` is a JSON number (booleans excluded).
fn is_real(v: &Value) -> bool {
    matches!(v, Value::Number(_))
}

/// Whether converting `v` to an integer changes its value (`2.0` does not, `2.5` does); strings always differ.
fn int_differs(v: &Value) -> Result<bool> {
    match v {
        Value::Number(n) => Ok(n.as_i64().is_none() && n.as_f64().is_some_and(|f| f.trunc() != f || !f.is_finite())),
        Value::String(_) => {
            py_int(v, "value")?;
            Ok(true)
        }
        Value::Bool(_) => Ok(false),
        other => bail!(
            "int() argument must be a string or a real number, not {:?}",
            type_name(other)
        ),
    }
}

/// The exact rational of a number's shortest decimal representation.
fn py_decimal(v: &Value, key: &str) -> Result<Ratio> {
    let d = match v {
        Value::Number(n) => match n.as_i64() {
            Some(i) => Decimal::from_i64(i),
            None => Decimal::from_f64_repr(n.as_f64().unwrap())?,
        },
        Value::String(s) => Decimal::parse(s.trim())?,
        Value::Bool(b) => bail!("relocating_mm: {key}: Decimal(str({b})) is not a number"),
        other => bail!("relocating_mm: {key}: not a number ({})", type_name(other)),
    };
    d.to_ratio()
}

/// Milliseconds to nanoseconds, rounded half to even, at least 1.
fn ms_to_ns_min1(ms: f64) -> i64 {
    round_i64(ms * NS_PER_MS as f64).max(1)
}

/// Milliseconds to nanoseconds, rounded half to even.
fn ms_to_ns(ms: f64) -> i64 {
    round_i64(ms * NS_PER_MS as f64)
}

/// A number with at most thousandth resolution, as an integer count of thousandths.
fn milli(spec: &Map<String, Value>, key: &str) -> Result<i64> {
    let v = &spec[key];
    if !is_real(v) {
        bail!("relocating_mm: {key} must be a number");
    }
    let f = v.as_f64().unwrap();
    let m = round_i64(f * 1000.0);
    if (f * 1000.0 - m as f64).abs() > 1e-6 {
        bail!("relocating_mm: {key} has a resolution of 1e-3");
    }
    Ok(m)
}

/// An optional integer key (booleans and non-integral values are rejected).
fn int_key(spec: &Map<String, Value>, key: &str, default: i64) -> Result<i64> {
    match spec.get(key) {
        None => Ok(default),
        Some(v) => {
            if matches!(v, Value::Bool(_)) || int_differs(v).map_err(|e| anyhow!("relocating_mm: {key}: {e}"))? {
                bail!("relocating_mm: {key} must be an integer");
            }
            py_int(v, key)
        }
    }
}

/// An optional boolean key (absent = false).
fn bool_key(spec: &Map<String, Value>, key: &str) -> Result<bool> {
    match spec.get(key) {
        None => Ok(false),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => bail!("relocating_mm: {key} must be a boolean"),
    }
}

fn get_float(spec: &Map<String, Value>, key: &str, default: f64) -> Result<f64> {
    match spec.get(key) {
        None => Ok(default),
        Some(v) => py_float(v, key),
    }
}

fn get_int(spec: &Map<String, Value>, key: &str, default: i64) -> Result<i64> {
    match spec.get(key) {
        None => Ok(default),
        Some(v) => py_int(v, key),
    }
}

/// A strictly positive real (booleans and non-numbers yield `None`).
fn positive_real(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(v) if is_real(v) => v.as_f64().filter(|f| *f > 0.0),
        _ => None,
    }
}

/// Validates the fair-value keys (`perp_weight_fast`, slow half-lives, flow and queue-imbalance
/// terms). Returns `(w_milli, kappa_milli, qi)`.
fn validate_endo(spec: &Map<String, Value>) -> Result<(i64, i64, i64)> {
    let w = get_float(spec, "perp_weight_fast", 1.0)?;
    if !(0.0 < w && w <= 1.0) || round_i64(w * 1000.0) < 1 {
        bail!("endo fair: perp_weight_fast must be in (0, 1] (resolution 1e-3)");
    }
    let w_milli = round_i64(w * 1000.0);
    let hs1 = get_float(spec, "perp_slow_half_life_ms", 0.0)?;
    let hs2 = get_float(spec, "perp_slow2_half_life_ms", 0.0)?;
    let a2 = get_float(spec, "perp_slow2_share", 0.0)?;
    if hs1 < 0.0 || hs2 < 0.0 || !(0.0..1.0).contains(&a2) {
        bail!("endo fair: half-lives must be >= 0 and perp_slow2_share in [0, 1)");
    }
    if w_milli < 1000 && hs1 <= 0.0 {
        bail!("endo fair: perp_weight_fast < 1 requires perp_slow_half_life_ms > 0");
    }
    if w_milli < 1000 && round_i64(a2 * 1000.0) > 0 && hs2 <= 0.0 {
        bail!("endo fair: perp_slow2_share > 0 requires perp_slow2_half_life_ms > 0");
    }
    let kappa = get_float(spec, "flow_kappa_bps", 0.0)?;
    if kappa < 0.0 {
        bail!("endo fair: flow_kappa_bps must be >= 0");
    }
    if kappa > 0.0 {
        if round_i64(kappa * 1000.0) < 1 {
            bail!("endo fair: flow_kappa_bps is below 1e-3");
        }
        if get_float(spec, "flow_half_life_ms", 0.0)? <= 0.0 || get_float(spec, "flow_cap_bps", 0.0)? <= 0.0 {
            bail!("endo fair: flow_kappa_bps > 0 requires flow_half_life_ms > 0 and flow_cap_bps > 0");
        }
    }
    let qi = match spec.get("qi_ticks") {
        None => 0,
        Some(v) => {
            if matches!(v, Value::Bool(_)) || int_differs(v)? || py_int(v, "qi_ticks")? < 0 {
                bail!("endo fair: qi_ticks must be an integer >= 0");
            }
            py_int(v, "qi_ticks")?
        }
    };
    Ok((w_milli, round_i64(kappa * 1000.0), qi))
}

/// The repricing parameters read for the `midema` anchor mode.
struct BlockParams {
    gain_fast_milli: i64,
    gain_long_milli: i64,
    gain_half_life_ns: i64,
    gain_long2_milli: i64,
    gain2_half_life_ns: i64,
    mid_half_life_ns: i64,
    perp_delay_low_ms: Option<i64>,
    perp_delay_high_ms: Option<i64>,
    snap_direction: bool,
    refill_at_anchor: bool,
    rejoin_ticks: i64,
    rejoin_min_lots: i64,
    live_continuation: bool,
    deadband_ref_target: bool,
}

/// Reads and validates the `midema` repricing keys (reference filters, delay, snap, rejoin).
fn parse_block_repricing(spec: &Map<String, Value>, snap_ticks: i64, delay_ms: f64) -> Result<BlockParams> {
    let mode = spec.get("anchor_mode");
    match mode {
        None | Some(Value::Null) => {
            bail!("relocating_mm: anchor_mode absent (basis mode) is not supported; only anchor_mode midema is")
        }
        Some(Value::String(s)) if s == "midema" => {}
        Some(Value::String(s)) if s == "level" || s == "basis" => {
            bail!("relocating_mm: anchor_mode {s:?} is not supported; only anchor_mode midema is")
        }
        Some(other) => bail!("relocating_mm: anchor_mode must be 'level', 'basis' or 'midema', got {other}"),
    }
    for key in ["gain_fast", "gain_long", "gain_half_life_ms"] {
        if !spec.contains_key(key) {
            bail!("relocating_mm: anchor_mode midema requires {key}");
        }
    }
    let fast = milli(spec, "gain_fast")?;
    let long_ = milli(spec, "gain_long")?;
    if !(0 <= fast && fast <= long_ && long_ <= 1000) {
        bail!("relocating_mm: anchor_mode midema requires 0 <= gain_fast <= gain_long <= 1");
    }
    let half_life_ms = positive_real(spec.get("gain_half_life_ms"))
        .ok_or_else(|| anyhow!("relocating_mm: gain_half_life_ms must be > 0"))?;
    match spec.get("basis_init") {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) if s == "none" => {}
        Some(_) => bail!("relocating_mm: anchor_mode midema has no basis: basis_init is forbidden"),
    }
    if get_int(spec, "qi_ticks", 0)? != 0 {
        bail!("relocating_mm: anchor_mode midema requires qi_ticks 0");
    }
    if get_float(spec, "perp_weight_fast", 1.0)? != 1.0 {
        bail!("relocating_mm: anchor_mode midema has its own perp EMA: perp_weight_fast must be absent");
    }
    let gain_half_life_ns = ms_to_ns_min1(half_life_ms);
    if spec.contains_key("gain_long2") != spec.contains_key("gain2_half_life_ms") {
        bail!("relocating_mm: gain_long2 and gain2_half_life_ms go together");
    }
    if !spec.contains_key("gain_long2") {
        bail!("relocating_mm: anchor_mode midema requires gain_long2 and gain2_half_life_ms");
    }
    let long2 = milli(spec, "gain_long2")?;
    if !(long_ <= long2 && long2 < 1000) {
        bail!(
            "relocating_mm: gain_long2 must satisfy gain_long <= gain_long2 < 1 (the quoters never carry full weight)"
        );
    }
    let half2 = &spec["gain2_half_life_ms"];
    if !is_real(half2) || half2.as_f64().unwrap() <= half_life_ms {
        bail!("relocating_mm: gain2_half_life_ms must be > gain_half_life_ms (the second ramp is the slower one)");
    }
    let gain2_half_life_ns = ms_to_ns_min1(half2.as_f64().unwrap());
    if long2 > 980 {
        bail!("relocating_mm: anchor_mode midema requires gain_long2 <= .98 (the quoters never carry full weight)");
    }
    let mid_half = positive_real(spec.get("mid_half_life_ms"))
        .ok_or_else(|| anyhow!("relocating_mm: anchor_mode midema requires mid_half_life_ms > 0"))?;
    let mid_half_life_ns = ms_to_ns_min1(mid_half);
    if spec.get("live_continuation") == Some(&Value::Bool(false)) {
        bail!("relocating_mm: anchor_mode midema includes the live continuation: live_continuation must be absent or true");
    }
    // perp delay low/high
    let low_raw = spec.get("perp_delay_ms_low").filter(|v| !v.is_null());
    let high_raw = spec.get("perp_delay_ms_high").filter(|v| !v.is_null());
    if low_raw.is_some() != high_raw.is_some() {
        bail!("relocating_mm: perp_delay_ms_low and perp_delay_ms_high go together");
    }
    let (mut perp_delay_low_ms, mut perp_delay_high_ms) = (None, None);
    if low_raw.is_some() {
        let low = int_key(spec, "perp_delay_ms_low", 0)?;
        let high = int_key(spec, "perp_delay_ms_high", 0)?;
        if low < 0 || low > high {
            bail!("relocating_mm: perp_delay_ms_low must satisfy 0 <= low <= high");
        }
        if delay_ms > 0.0 {
            bail!("relocating_mm: perp_delay_ms_low/high exclude perp_delay_ms_median");
        }
        perp_delay_low_ms = Some(low);
        perp_delay_high_ms = Some(high);
    }
    let snap_direction = bool_key(spec, "snap_direction")?;
    if snap_direction && snap_ticks <= 0 {
        bail!("relocating_mm: snap_direction requires snap_ticks > 0");
    }
    let refill_at_anchor = bool_key(spec, "refill_at_anchor")?;
    let rejoin = int_key(spec, "rejoin_ticks", 0)?;
    let min_lots = int_key(spec, "rejoin_min_lots", 0)?;
    if rejoin < 0 || min_lots < 0 {
        bail!("relocating_mm: rejoin_ticks and rejoin_min_lots must be >= 0");
    }
    if rejoin > 0 && min_lots < 1 {
        bail!("relocating_mm: rejoin_ticks > 0 requires rejoin_min_lots >= 1");
    }
    if rejoin == 0 && spec.contains_key("rejoin_min_lots") && min_lots > 0 {
        bail!("relocating_mm: rejoin_min_lots requires rejoin_ticks > 0");
    }
    let _live = bool_key(spec, "live_continuation")?;
    // settle (level mode only)
    let settle_ms = int_key(spec, "settle_ms", 0)?;
    let settle_lots = int_key(spec, "settle_min_lots", 0)?;
    if settle_ms < 0 || settle_lots < 0 {
        bail!("relocating_mm: settle_ms and settle_min_lots must be >= 0");
    }
    if (settle_ms > 0) != (settle_lots > 0) {
        bail!("relocating_mm: settle_ms and settle_min_lots go together (both > 0 or both absent)");
    }
    if settle_ms > 0 {
        bail!("relocating_mm: settle_ms / settle_min_lots require anchor_mode level");
    }
    let dead_ref = match spec.get("deadband_ref") {
        None => "landing".to_string(),
        Some(Value::String(s)) if s == "landing" || s == "target" => s.clone(),
        Some(other) => bail!("relocating_mm: deadband_ref must be 'landing' or 'target', got {other}"),
    };
    // perp-move window (level mode only)
    let pm_keys = ["perp_move_ticks", "perp_move_window_ms", "perp_move_dead_ticks"];
    if pm_keys.iter().any(|k| spec.contains_key(*k)) {
        let missing: Vec<&str> = pm_keys.iter().copied().filter(|k| !spec.contains_key(*k)).collect();
        if !missing.is_empty() {
            bail!("relocating_mm: {pm_keys:?} go together (missing {missing:?})");
        }
        let pm_ticks = int_key(spec, "perp_move_ticks", 0)?;
        let pm_dead = int_key(spec, "perp_move_dead_ticks", 0)?;
        if positive_real(spec.get("perp_move_window_ms")).is_none() {
            bail!("relocating_mm: perp_move_window_ms must be > 0");
        }
        if pm_ticks < 0 || pm_dead < 1 {
            bail!("relocating_mm: perp_move_ticks must be >= 0 (0 = off) and perp_move_dead_ticks >= 1");
        }
        if pm_ticks > 0 {
            bail!("relocating_mm: perp_move_ticks > 0 requires anchor_mode level");
        }
    }
    Ok(BlockParams {
        gain_fast_milli: fast,
        gain_long_milli: long_,
        gain_half_life_ns,
        gain_long2_milli: long2,
        gain2_half_life_ns,
        mid_half_life_ns,
        perp_delay_low_ms,
        perp_delay_high_ms,
        snap_direction,
        refill_at_anchor,
        rejoin_ticks: rejoin,
        rejoin_min_lots: min_lots,
        live_continuation: true,
        deadband_ref_target: dead_ref == "target",
    })
}

/// Rejects unknown keys and requires the two mandatory ones.
fn check_keys(spec: &Map<String, Value>) -> Result<()> {
    let mut unknown: Vec<&String> = spec.keys().filter(|k| !PARAM_KEYS.contains(&k.as_str())).collect();
    if !unknown.is_empty() {
        unknown.sort();
        bail!("relocating_mm: unknown parameter(s) {unknown:?}");
    }
    for key in ["D_ticks_median", "quote_notional"] {
        if !spec.contains_key(key) {
            bail!("relocating_mm: missing parameter {key:?}");
        }
    }
    Ok(())
}

/// The inventory limit in lots: from `inventory_limit_notional` at the start price, or the group's.
fn parse_inventory_limit(
    spec: &Map<String, Value>,
    start_price_ticks: i64,
    lot_value: Ratio,
    default_limit_lots: Option<i64>,
) -> Result<i64> {
    Ok(match spec.get("inventory_limit_notional") {
        Some(Value::Null) => bail!("relocating_mm: inventory_limit_notional is required"),
        Some(v) => {
            if start_price_ticks <= 0 {
                bail!("start_price_ticks must be positive, got {start_price_ticks}");
            }
            let limit = py_decimal(v, "inventory_limit_notional")?;
            let lots = limit
                .div(Ratio::from_int(start_price_ticks as i128).mul(lot_value))
                .floor();
            i64::try_from(lots).map_err(|_| anyhow!("relocating_mm: inventory_limit_lots overflow"))?
        }
        None => default_limit_lots.ok_or_else(|| anyhow!("relocating_mm: inventory_limit_notional is required"))?,
    })
}

/// The message budget: `(rate in milli-messages per second, burst)`, both set or both absent.
fn parse_message_budget(spec: &Map<String, Value>) -> Result<(Option<i64>, Option<i64>)> {
    let budget = spec.get("msg_budget_per_s").filter(|v| !v.is_null());
    let burst_raw = spec.get("msg_burst").filter(|v| !v.is_null());
    let (mut rate_milli, mut burst) = (None, None);
    match budget {
        None => {
            if burst_raw.is_some() {
                bail!("relocating_mm: msg_burst requires msg_budget_per_s");
            }
        }
        Some(b) => {
            let bf = py_float(b, "msg_budget_per_s")?;
            let r = round_i64(bf * 1000.0);
            if r <= 0 {
                bail!("relocating_mm: msg_budget_per_s must be > 0");
            }
            let bu = match burst_raw {
                None => (2 * BUDGET_RESERVE_MSGS).max(bf.trunc() as i64),
                Some(v) => py_int(v, "msg_burst")?,
            };
            if bu <= BUDGET_RESERVE_MSGS {
                bail!("relocating_mm: msg_burst must be > {BUDGET_RESERVE_MSGS} (the reserve)");
            }
            rate_milli = Some(r);
            burst = Some(bu);
        }
    }
    Ok((rate_milli, burst))
}

/// The fill re-centre window settings (the rule itself is not supported, see [`parse_fill_recentre`]).
struct FillRecentre {
    ticks: i64,
    window_ms: f64,
    gated: bool,
}

/// Validates the `fill_recentre_*` keys. A positive `fill_recentre_notional` enables a fill-triggered
/// re-centre that this implementation does not support, so it is refused.
fn parse_fill_recentre(spec: &Map<String, Value>, lot_value: Ratio) -> Result<FillRecentre> {
    let fill_notional = py_decimal(
        spec.get("fill_recentre_notional").unwrap_or(&Value::from(0)),
        "fill_recentre_notional",
    )?;
    let ticks = get_int(spec, "fill_recentre_ticks", 200)?;
    let window_ms = get_float(spec, "fill_recentre_window_ms", 100.0)?;
    let gated = spec.get("fill_recentre_gated").cloned().unwrap_or(Value::Bool(true));
    if fill_notional.num < 0 || ticks < 1 || window_ms <= 0.0 || !gated.is_boolean() {
        bail!("relocating_mm: fill_recentre_notional >= 0, fill_recentre_ticks >= 1, fill_recentre_window_ms > 0, fill_recentre_gated boolean");
    }
    if fill_notional.num > 0 {
        if fill_notional.div(lot_value).floor() < 1 {
            bail!("relocating_mm: fill_recentre_notional is below one tick x lot");
        }
        bail!("relocating_mm: fill_recentre_notional > 0 (fill-triggered re-centre, TRADES subscription) is not supported");
    }
    Ok(FillRecentre {
        ticks,
        window_ms,
        gated: gated == Value::Bool(true),
    })
}

/// Settings of the reference-feed following: perception delay, herd and block triggers, priority.
struct Following {
    delay_ms: f64,
    delay_sigma: f64,
    herd_phi: Frac,
    herd_ticks: i64,
    ft_window_ms: f64,
    block_p_milli: i64,
    block_ticks: i64,
    ft_priority: bool,
    ft_priority_window: bool,
}

/// Validates the delay, herd, block and priority keys.
fn parse_following(spec: &Map<String, Value>) -> Result<Following> {
    let delay_ms = get_float(spec, "perp_delay_ms_median", 0.0)?;
    let delay_sigma = get_float(spec, "perp_delay_sigma", 0.15)?;
    let herd_phi = match spec.get("herd_phi") {
        None => Frac::new(0, 1),
        Some(Value::Number(n)) => match n.as_i64() {
            Some(i) => {
                if i != 0 {
                    bail!("herd_phi must be in [0, 1)");
                }
                Frac::new(0, 1)
            }
            None => herd_fraction(n.as_f64().unwrap())?,
        },
        Some(other) => bail!("relocating_mm: herd_phi must be a number, got {other}"),
    };
    let herd_ticks = get_int(spec, "herd_ticks", 150)?;
    let ft_window_ms = get_float(spec, "ft_window_ms", 100.0)?;
    let block_p = get_float(spec, "block_p", 0.0)?;
    let block_ticks = get_int(spec, "block_ticks", 300)?;
    let ft_priority = spec.get("ft_priority_retarget").cloned().unwrap_or(Value::Bool(false));
    let ft_priority_window = spec.get("ft_priority_window").cloned().unwrap_or(Value::Bool(false));
    if delay_ms < 0.0
        || delay_sigma < 0.0
        || herd_ticks < 1
        || ft_window_ms <= 0.0
        || !(0.0..=1.0).contains(&block_p)
        || block_ticks < 1
        || !ft_priority.is_boolean()
        || !ft_priority_window.is_boolean()
        || (ft_priority == Value::Bool(true) && ft_priority_window == Value::Bool(true))
    {
        bail!(
            "relocating_mm: perp_delay_ms_median >= 0, perp_delay_sigma >= 0, herd_ticks >= 1, ft_window_ms > 0, 0 <= block_p <= 1, \
             block_ticks >= 1, ft_priority_retarget boolean, ft_priority_window boolean and not together with ft_priority_retarget"
        );
    }
    let block_p_milli = round_i64(block_p * 1000.0);
    if block_p > 0.0 && block_p_milli < 1 {
        bail!("relocating_mm: block_p is below 1e-3");
    }
    match spec.get("basis_init") {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) if s == "none" => {}
        Some(Value::String(s)) if s == "template" => {} // forbidden by the midema check later
        Some(other) => bail!("relocating_mm: basis_init must be 'template' or 'none', got {other}"),
    }
    Ok(Following {
        delay_ms,
        delay_sigma,
        herd_phi,
        herd_ticks,
        ft_window_ms,
        block_p_milli,
        block_ticks,
        ft_priority: ft_priority == Value::Bool(true),
        ft_priority_window: ft_priority_window == Value::Bool(true),
    })
}

/// `snap_ticks`: a non-negative integer (0 = snapping off).
fn parse_snap_ticks(spec: &Map<String, Value>) -> Result<i64> {
    Ok(match spec.get("snap_ticks") {
        None => 0,
        Some(v) => {
            if matches!(v, Value::Bool(_)) || int_differs(v)? || py_int(v, "snap_ticks")? < 0 {
                bail!("relocating_mm: snap_ticks must be an integer >= 0");
            }
            py_int(v, "snap_ticks")?
        }
    })
}

/// Validates the fair-value keys and requires them to be neutral: this anchor mode has its own
/// price filter and no flow term.
fn check_neutral_endo(spec: &Map<String, Value>) -> Result<()> {
    let (w_milli, kappa_milli, qi) = validate_endo(spec)?;
    if kappa_milli > 0 {
        bail!("relocating_mm: anchor_mode midema has no flow (G) term: the flow keys must be off");
    }
    if !(w_milli == 1000 && kappa_milli == 0 && qi == 0) {
        bail!("relocating_mm: a non-neutral endo fair is not supported");
    }
    Ok(())
}

impl RelocatingMmParams {
    /// Reads the group's sidecar mapping `ext` (with its `behaviour` key) against the symbol facts of
    /// `env`. Without an `inventory_limit_notional` key the replaced MarketMaker group's own limit is
    /// used.
    ///
    /// # Errors
    /// Fails on unknown keys, invalid values, or options this implementation does not support.
    pub fn from_ext(ext: &Value, group: &ResolvedGroup, env: &AgentEnv) -> Result<RelocatingMmParams> {
        let spec = ext.as_object().ok_or_else(|| {
            anyhow!(
                "relocating_mm: group {:?}: the sidecar entry must be a mapping",
                group.name
            )
        })?;
        let (lv_num, lv_den) = env.lot_ratio.ok_or_else(|| {
            anyhow!("relocating_mm: AgentEnv without the exact tick_size*step_size (use AgentEnv::from_resolved)")
        })?;
        let lot_value = Ratio::new(lv_num as i128, lv_den as i128);
        let default_limit = match &group.params {
            ResolvedParams::MarketMaker(m) => Some(m.inventory_limit_lots),
            _ => None,
        };
        Self::from_spec(
            spec,
            env.start_price_ticks,
            lot_value,
            &env.base_asset,
            env.base_units_per_lot,
            env.min_notional_ticks,
            group.reference_feed_symbol.clone(),
            default_limit,
        )
    }

    /// [`RelocatingMmParams::from_ext`] with explicit symbol facts. `lot_value` is the exact
    /// `tick * step`; `default_limit_lots` the group's resolved inventory limit in lots.
    ///
    /// # Errors
    /// Fails on unknown keys, invalid values, or options this implementation does not support.
    #[allow(clippy::too_many_arguments)]
    pub fn from_spec(
        spec: &Map<String, Value>,
        start_price_ticks: i64,
        lot_value: Ratio,
        base_asset: &str,
        base_units_per_lot: i64,
        min_notional_ticks: i64,
        reference_symbol: Option<String>,
        default_limit_lots: Option<i64>,
    ) -> Result<RelocatingMmParams> {
        check_keys(spec)?;
        let inventory_limit_lots = parse_inventory_limit(spec, start_price_ticks, lot_value, default_limit_lots)?;
        let d_median = py_float(&spec["D_ticks_median"], "D_ticks_median")?;
        let d_sigma = get_float(spec, "D_sigma", 0.0)?;
        if d_median <= 0.0 || d_sigma < 0.0 {
            bail!("relocating_mm: D_ticks_median must be > 0 and D_sigma >= 0");
        }
        let half_life_ms = get_float(spec, "basis_half_life_ms", 3000.0)?;
        if half_life_ms <= 0.0 {
            bail!("relocating_mm: basis_half_life_ms must be > 0");
        }
        let retarget_ms = get_float(spec, "retarget_min_interval_ms", 0.0)?;
        if retarget_ms < 0.0 {
            bail!("relocating_mm: retarget_min_interval_ms must be >= 0");
        }
        let (rate_milli, burst) = parse_message_budget(spec)?;
        let fill = parse_fill_recentre(spec, lot_value)?;
        let follow = parse_following(spec)?;
        let snap_ticks = parse_snap_ticks(spec)?;
        let qi_visible_own = match spec.get("qi_visible_own") {
            None => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => bail!("relocating_mm: qi_visible_own must be a boolean"),
        };
        let block = parse_block_repricing(spec, snap_ticks, follow.delay_ms)?;
        check_neutral_endo(spec)?;
        let quote_notional = py_decimal(&spec["quote_notional"], "quote_notional")?;
        let lots = quote_notional.div(lot_value);
        Ok(RelocatingMmParams {
            d_ticks_median: d_median,
            d_sigma,
            basis_half_life_ns: ms_to_ns_min1(half_life_ms),
            lots_num: (lots.num, lots.den),
            refill_delay_ns: ms_to_ns(get_float(spec, "refill_delay_ms", 20.0)?),
            skew_ticks_per_lot: get_float(spec, "skew_ticks_per_lot", 0.0)?,
            min_interval_ns: ms_to_ns(get_float(spec, "min_interval_ms", 50.0)?),
            inventory_limit_lots,
            base_asset: base_asset.to_string(),
            base_units_per_lot,
            min_notional_ticks,
            reference_symbol,
            retarget_min_interval_ns: ms_to_ns(retarget_ms),
            msg_rate_milli_per_s: rate_milli,
            msg_burst: burst,
            fill_ticks: fill.ticks,
            fill_window_ns: ms_to_ns_min1(fill.window_ms),
            fill_gated: fill.gated,
            perp_delay_median_ms: follow.delay_ms,
            perp_delay_sigma: follow.delay_sigma,
            herd_phi: follow.herd_phi,
            herd_ticks: follow.herd_ticks,
            ft_window_ns: ms_to_ns_min1(follow.ft_window_ms),
            block_p_milli: follow.block_p_milli,
            block_ticks: follow.block_ticks,
            ft_priority: follow.ft_priority,
            ft_priority_window: follow.ft_priority_window,
            snap_ticks,
            qi_visible_own,
            gain_fast_milli: block.gain_fast_milli,
            gain_long_milli: block.gain_long_milli,
            gain_half_life_ns: block.gain_half_life_ns,
            gain_long2_milli: block.gain_long2_milli,
            gain2_half_life_ns: block.gain2_half_life_ns,
            perp_delay_low_ms: block.perp_delay_low_ms,
            perp_delay_high_ms: block.perp_delay_high_ms,
            snap_direction: block.snap_direction,
            refill_at_anchor: block.refill_at_anchor,
            rejoin_ticks: block.rejoin_ticks,
            rejoin_min_lots: block.rejoin_min_lots,
            live_continuation: block.live_continuation,
            mid_half_life_ns: block.mid_half_life_ns,
            deadband_ref_target: block.deadband_ref_target,
        })
    }
}
