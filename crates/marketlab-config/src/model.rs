//! Typed config sections other than the population (run, fees, exchange, latency, liquidity,
//! fundamental, health, overrides). Each type has `parse` (validation) and `dump` (the JSON form written
//! to `manifest["config"]`).

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Map, Value};

use crate::clock::parse_duration_ns;
use crate::decimal::Decimal;
use crate::yamlx::*;

/// JSON number of a finite float.
///
/// # Panics
/// If `f` is NaN or infinite.
pub fn num(f: f64) -> Value {
    Value::Number(serde_json::Number::from_f64(f).expect("finite float"))
}

fn dec_json(d: &Decimal) -> Value {
    Value::String(d.to_canonical_string())
}

fn opt_dec_json(d: &Option<Decimal>) -> Value {
    d.as_ref().map(dec_json).unwrap_or(Value::Null)
}

/// `_rename_duration`: the duration key `X` (text or int ns) or the already-converted `X_ns`.
fn duration_field(o: &Obj, key: &str) -> Result<i64> {
    let ns_key = format!("{key}_ns");
    let from_ns = o.get(&ns_key);
    if let Some(v) = o.get(key) {
        return match v {
            Value::String(s) => parse_duration_ns(s).with_context(|| o.p(key)),
            Value::Number(n) if n.is_i64() => {
                let i = n.as_i64().unwrap();
                if i < 0 {
                    bail!("{}: duration must not be negative, got {i}", o.p(key));
                }
                Ok(i)
            }
            other => bail!("{}: invalid duration {}", o.p(key), describe(other)),
        };
    }
    match from_ns {
        Some(v) => i64_lax(v, &o.p(&ns_key)),
        None => bail!("{}: missing required key {key:?} (duration)", o.path),
    }
}

// ------------------------------------------------------------------------------ distributions

/// A size/rate distribution as written in YAML (`{dist: constant|uniform|lognormal|empirical}`).
/// `Empirical` only exists inside agent `params` (never in `initial_liquidity`).
#[derive(Clone, Debug, PartialEq)]
pub enum DistSpec {
    /// Always `value`.
    Constant {
        /// The constant.
        value: f64,
    },
    /// Uniform on `[low, high]`.
    Uniform {
        /// Lower bound.
        low: f64,
        /// Upper bound.
        high: f64,
    },
    /// Log-normal with the given median.
    Lognormal {
        /// Median of the distribution.
        median: f64,
        /// Shape parameter (standard deviation of the log).
        sigma: f64,
    },
    /// Empirical quantile grid stored in a file.
    Empirical {
        /// Path of the quantile-grid file.
        path: String,
        /// Expected SHA-256 of the file.
        sha256: String,
    },
}

impl DistSpec {
    /// Distribution (the three parametric shapes only).
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    pub fn parse_parametric(v: &Value, path: &str) -> Result<DistSpec> {
        let o = obj(v, path)?;
        let kind = str_strict(o.req("dist")?, &o.p("dist"))?;
        let d = match kind.as_str() {
            "constant" => DistSpec::Constant {
                value: f64_lax(o.req("value")?, &o.p("value"))?,
            },
            "uniform" => {
                let low = f64_lax(o.req("low")?, &o.p("low"))?;
                let high = f64_lax(o.req("high")?, &o.p("high"))?;
                if low > high {
                    bail!("{path}: low must not be greater than high");
                }
                DistSpec::Uniform { low, high }
            }
            "lognormal" => {
                let median = f64_lax(o.req("median")?, &o.p("median"))?;
                let sigma = f64_lax(o.req("sigma")?, &o.p("sigma"))?;
                if (median.is_nan() || median <= 0.0) || (sigma.is_nan() || sigma <= 0.0) {
                    bail!("{path}: median and sigma must be > 0");
                }
                DistSpec::Lognormal { median, sigma }
            }
            other => bail!("{path}: unknown dist {other:?} (expected constant, uniform or lognormal)"),
        };
        o.finish()?;
        Ok(d)
    }

    /// `parse_distribution` of an agent param: the parametric shapes plus `empirical`.
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    pub fn parse(v: &Value, path: &str) -> Result<DistSpec> {
        if let Value::Object(m) = v {
            if m.get("dist").and_then(|d| d.as_str()) == Some("empirical") {
                let o = obj(v, path)?;
                o.get("dist");
                let p = non_empty_str(o.req("path")?, &o.p("path"))
                    .with_context(|| "empirical distribution: path is required (a string)")?;
                let s = non_empty_str(o.req("sha256")?, &o.p("sha256"))
                    .with_context(|| "empirical distribution: sha256 is required (a string)")?;
                o.finish().context("empirical distribution")?;
                return Ok(DistSpec::Empirical { path: p, sha256: s });
            }
        }
        DistSpec::parse_parametric(v, path)
    }

    /// JSON form of the distribution, as written to the manifest.
    pub fn dump(&self) -> Value {
        match self {
            DistSpec::Constant { value } => json!({"dist": "constant", "value": num(*value)}),
            DistSpec::Uniform { low, high } => json!({"dist": "uniform", "low": num(*low), "high": num(*high)}),
            DistSpec::Lognormal { median, sigma } => {
                json!({"dist": "lognormal", "median": num(*median), "sigma": num(*sigma)})
            }
            DistSpec::Empirical { path, sha256 } => json!({"dist": "empirical", "path": path, "sha256": sha256}),
        }
    }
}

// ------------------------------------------------------------------------------------ latency

/// Distribution of one latency, in integer nanoseconds.
#[derive(Clone, Debug, PartialEq)]
pub enum LatencyDist {
    /// Always `value_ns`.
    Constant {
        /// The constant, in nanoseconds.
        value_ns: i64,
    },
    /// Uniform on `[low_ns, high_ns]`.
    Uniform {
        /// Lower bound in nanoseconds.
        low_ns: i64,
        /// Upper bound in nanoseconds.
        high_ns: i64,
    },
    /// Log-normal with the given median.
    Lognormal {
        /// Median in nanoseconds.
        median_ns: i64,
        /// Shape parameter (standard deviation of the log).
        sigma: f64,
    },
}

/// C99H1 `population._perception_delay_ns` of one named profile's INBOUND distribution:
/// `constant` -> `value_ns`, `uniform` -> `(low_ns + high_ns) // 2`, else `median_ns`.
pub fn perception_delay_ns(inbound: &LatencyDist) -> i64 {
    match inbound {
        LatencyDist::Constant { value_ns } => *value_ns,
        LatencyDist::Uniform { low_ns, high_ns } => (low_ns + high_ns).div_euclid(2),
        LatencyDist::Lognormal { median_ns, .. } => *median_ns,
    }
}

impl LatencyDist {
    /// Parses a latency distribution from its YAML mapping.
    ///
    /// # Errors
    /// If the mapping is malformed or has unknown keys; messages carry `path`.
    pub fn parse(v: &Value, path: &str) -> Result<LatencyDist> {
        let o = obj(v, path)?;
        let kind = str_strict(o.req("dist")?, &o.p("dist"))?;
        let d = match kind.as_str() {
            "constant" => {
                let value_ns = duration_field(&o, "value")?;
                if value_ns < 0 {
                    bail!("{path}: value_ns must be >= 0");
                }
                LatencyDist::Constant { value_ns }
            }
            "uniform" => {
                let low_ns = duration_field(&o, "low")?;
                let high_ns = duration_field(&o, "high")?;
                if low_ns < 0 || high_ns < 0 {
                    bail!("{path}: bounds must be >= 0");
                }
                if low_ns > high_ns {
                    bail!("{path}: low_ns must not be greater than high_ns");
                }
                LatencyDist::Uniform { low_ns, high_ns }
            }
            "lognormal" => {
                let median_ns = duration_field(&o, "median")?;
                let sigma = f64_lax(o.req("sigma")?, &o.p("sigma"))?;
                if median_ns <= 0 || (sigma.is_nan() || sigma <= 0.0) {
                    bail!("{path}: median must be > 0 and sigma > 0");
                }
                LatencyDist::Lognormal { median_ns, sigma }
            }
            other => bail!("{path}: unknown latency dist {other:?}"),
        };
        o.finish()?;
        Ok(d)
    }

    /// JSON form of the distribution, as written to the manifest.
    pub fn dump(&self) -> Value {
        match self {
            LatencyDist::Constant { value_ns } => json!({"dist": "constant", "value_ns": value_ns}),
            LatencyDist::Uniform { low_ns, high_ns } => {
                json!({"dist": "uniform", "low_ns": low_ns, "high_ns": high_ns})
            }
            LatencyDist::Lognormal { median_ns, sigma } => {
                json!({"dist": "lognormal", "median_ns": median_ns, "sigma": num(*sigma)})
            }
        }
    }
}

/// Inbound and outbound latency distributions of one profile.
#[derive(Clone, Debug, PartialEq)]
pub struct LatencyProfile {
    /// Latency from the agent to the exchange.
    pub inbound: LatencyDist,
    /// Latency from the exchange to the agent.
    pub outbound: LatencyDist,
}

impl LatencyProfile {
    /// Parses a profile from its YAML mapping.
    ///
    /// # Errors
    /// If the mapping is malformed; messages carry `path`.
    pub fn parse(v: &Value, path: &str) -> Result<LatencyProfile> {
        let o = obj(v, path)?;
        let inbound = LatencyDist::parse(o.req("inbound")?, &o.p("inbound"))?;
        let outbound = LatencyDist::parse(o.req("outbound")?, &o.p("outbound"))?;
        o.finish()?;
        Ok(LatencyProfile { inbound, outbound })
    }
    /// JSON form of the profile, as written to the manifest.
    pub fn dump(&self) -> Value {
        json!({"inbound": self.inbound.dump(), "outbound": self.outbound.dump()})
    }
}

/// Latency section: the default profile plus named profiles.
#[derive(Clone, Debug, PartialEq)]
pub struct LatencyConfig {
    /// Profile used by groups that do not name another.
    pub default: LatencyProfile,
    /// Named profiles in file order.
    pub profiles: Vec<(String, LatencyProfile)>,
}

impl LatencyConfig {
    /// Parses the latency section.
    ///
    /// # Errors
    /// If the section is malformed; messages carry `path`.
    pub fn parse(v: &Value, path: &str) -> Result<LatencyConfig> {
        let o = obj(v, path)?;
        let default = LatencyProfile::parse(o.req("default")?, &o.p("default"))?;
        let mut profiles = Vec::new();
        if let Some(p) = o.get("profiles") {
            let po = obj(p, &o.p("profiles"))?;
            for k in po.keys() {
                profiles.push((k.clone(), LatencyProfile::parse(po.req(k)?, &po.p(k))?));
            }
            po.finish()?;
        }
        o.finish()?;
        Ok(LatencyConfig { default, profiles })
    }

    /// The named profile (`"default"` is [`LatencyConfig::default`]).
    pub fn resolve(&self, name: &str) -> Option<&LatencyProfile> {
        if name == "default" {
            return Some(&self.default);
        }
        self.profiles.iter().find(|(n, _)| n == name).map(|(_, p)| p)
    }

    /// JSON form of the section, as written to the manifest.
    pub fn dump(&self) -> Value {
        let mut profiles = Map::new();
        for (n, p) in &self.profiles {
            profiles.insert(n.clone(), p.dump());
        }
        json!({"default": self.default.dump(), "profiles": Value::Object(profiles)})
    }
}

// ------------------------------------------------------------------------------- run / fees

/// How the run is paced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunMode {
    /// As fast as possible, no wall-clock pacing.
    Fast,
    /// Paced against the wall clock.
    Realtime,
}

impl RunMode {
    /// Name used in YAML and manifests.
    pub fn as_str(&self) -> &'static str {
        match self {
            RunMode::Fast => "fast",
            RunMode::Realtime => "realtime",
        }
    }
    /// Parses the mode name.
    ///
    /// # Errors
    /// If the value is not a known mode.
    pub fn parse(v: &Value, path: &str) -> Result<RunMode> {
        match str_strict(v, path)?.as_str() {
            "fast" => Ok(RunMode::Fast),
            "realtime" => Ok(RunMode::Realtime),
            other => bail!("{path}: mode must be 'fast' or 'realtime', got {other:?}"),
        }
    }
}

/// Self-trade-prevention mode, as written in the config.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StpMode {
    /// No prevention.
    None,
    /// Expire the incoming order.
    ExpireTaker,
    /// Expire the resting order.
    ExpireMaker,
    /// Expire both orders.
    ExpireBoth,
}

impl StpMode {
    /// Name used in YAML and manifests.
    pub fn as_str(&self) -> &'static str {
        match self {
            StpMode::None => "NONE",
            StpMode::ExpireTaker => "EXPIRE_TAKER",
            StpMode::ExpireMaker => "EXPIRE_MAKER",
            StpMode::ExpireBoth => "EXPIRE_BOTH",
        }
    }
    /// Parses the mode name.
    ///
    /// # Errors
    /// If the value is not a known mode.
    pub fn parse(v: &Value, path: &str) -> Result<StpMode> {
        match str_strict(v, path)?.as_str() {
            "NONE" => Ok(StpMode::None),
            "EXPIRE_TAKER" => Ok(StpMode::ExpireTaker),
            "EXPIRE_MAKER" => Ok(StpMode::ExpireMaker),
            "EXPIRE_BOTH" => Ok(StpMode::ExpireBoth),
            other => bail!("{path}: invalid STP mode {other:?}"),
        }
    }
}

/// A timezone-aware UTC instant, normalised like the manifest's JSON output
/// (`2026-09-28T02:49:00Z`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UtcInstant {
    /// ISO-8601 text, `YYYY-MM-DDTHH:MM:SSZ`.
    pub iso: String,
    /// Seconds since midnight UTC.
    pub second_of_day: u32,
    /// Seconds since the Unix epoch.
    pub epoch_s: i64,
}

fn is_leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

fn days_in_month(y: i64, m: i64) -> i64 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if is_leap(y) {
                29
            } else {
                28
            }
        }
    }
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn parse_fixed(s: &str, what: &str) -> Result<i64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        bail!("invalid {what} {s:?}");
    }
    Ok(s.parse()?)
}

impl UtcInstant {
    /// Parse `YYYY-MM-DD[T ]HH:MM[:SS[.ffffff]]` followed by `Z` / `+00:00` / `-00:00`.
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    pub fn parse(text: &str) -> Result<UtcInstant> {
        let s = text.trim();
        let bad = || anyhow!("invalid datetime {text:?}");
        if s.len() < 16 {
            return Err(bad());
        }
        let (date, rest) = s.split_at(10);
        let rest = rest.strip_prefix(['T', 't', ' ']).ok_or_else(bad)?;
        let dparts: Vec<&str> = date.split('-').collect();
        if dparts.len() != 3 || dparts[0].len() != 4 || dparts[1].len() != 2 || dparts[2].len() != 2 {
            return Err(bad());
        }
        let (y, mo, d) = (
            parse_fixed(dparts[0], "year")?,
            parse_fixed(dparts[1], "month")?,
            parse_fixed(dparts[2], "day")?,
        );
        if !(1..=12).contains(&mo) || d < 1 || d > days_in_month(y, mo) {
            return Err(bad());
        }
        // time and zone
        let tz_at = rest.find(['Z', 'z', '+', '-']);
        let (time, tz) = match tz_at {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, ""),
        };
        if tz.is_empty() {
            bail!(
                "window_start must be timezone-aware UTC (e.g. 2026-09-28T02:49:00Z); got the naive timestamp {text:?}"
            );
        }
        if !matches!(tz, "Z" | "z" | "+00:00" | "-00:00" | "+0000" | "-0000" | "+00" | "-00") {
            bail!("window_start must be in UTC (offset +00:00 or Z), got {text:?}");
        }
        let (hms, frac) = match time.split_once('.') {
            Some((a, b)) => (a, b),
            None => (time, ""),
        };
        let tparts: Vec<&str> = hms.split(':').collect();
        if tparts.len() < 2 || tparts.len() > 3 || tparts.iter().any(|p| p.len() != 2) {
            return Err(bad());
        }
        let h = parse_fixed(tparts[0], "hour")?;
        let mi = parse_fixed(tparts[1], "minute")?;
        let sec = if tparts.len() == 3 {
            parse_fixed(tparts[2], "second")?
        } else {
            0
        };
        if h > 23 || mi > 59 || sec > 59 {
            return Err(bad());
        }
        let micros: i64 = if frac.is_empty() {
            0
        } else {
            if frac.len() > 9 || !frac.bytes().all(|b| b.is_ascii_digit()) {
                return Err(bad());
            }
            let padded = format!("{:0<6}", &frac[..frac.len().min(6)]);
            padded.parse()?
        };
        let mut iso = format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{sec:02}");
        if micros != 0 {
            iso.push_str(&format!(".{micros:06}"));
        }
        iso.push('Z');
        Ok(UtcInstant {
            iso,
            second_of_day: (h * 3600 + mi * 60 + sec) as u32,
            epoch_s: days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + sec,
        })
    }
}

/// Where the run's start price came from (recorded in the manifest only).
#[derive(Clone, Debug, PartialEq)]
pub struct StartPriceProvenance {
    /// `manual` or `capture` (`rest` is rejected).
    pub source: String,
    /// Symbol the price refers to.
    pub symbol: Option<String>,
    /// Start of the capture window the price was taken from.
    pub window_start: Option<UtcInstant>,
    /// Command that produced the value.
    pub command: Option<String>,
    /// Free-form note.
    pub note: Option<String>,
}

impl StartPriceProvenance {
    /// Parses the provenance block.
    ///
    /// # Errors
    /// If the block is malformed or its source is not `manual` or `capture`.
    pub fn parse(v: &Value, path: &str) -> Result<StartPriceProvenance> {
        let o = obj(v, path)?;
        let source = str_strict(o.req("source")?, &o.p("source"))?;
        if !matches!(source.as_str(), "manual" | "capture" | "rest") {
            bail!("{}: source must be manual, capture or rest, got {source:?}", path);
        }
        let opt_str = |k: &str| -> Result<Option<String>> { o.opt(k).map(|v| str_strict(v, &o.p(k))).transpose() };
        let symbol = opt_str("symbol")?;
        let window_start = match o.opt("window_start") {
            None => None,
            Some(v) => {
                Some(UtcInstant::parse(&str_strict(v, &o.p("window_start"))?).with_context(|| o.p("window_start"))?)
            }
        };
        let command = opt_str("command")?;
        if let Some(c) = &command {
            if c.trim().is_empty() {
                bail!("{}: command must not be empty", path);
            }
        }
        let note = opt_str("note")?;
        o.finish()?;
        if source == "rest" {
            bail!("start_price_provenance.source 'rest' is not implemented yet; use 'manual' or 'capture'");
        }
        if source == "capture" {
            let missing: Vec<&str> = [
                ("symbol", symbol.is_none()),
                ("window_start", window_start.is_none()),
                ("command", command.is_none()),
            ]
            .iter()
            .filter(|(_, m)| *m)
            .map(|(n, _)| *n)
            .collect();
            if !missing.is_empty() {
                bail!(
                    "start_price_provenance.source 'capture' requires symbol, window_start and command; missing: {}",
                    missing.join(", ")
                );
            }
        }
        Ok(StartPriceProvenance {
            source,
            symbol,
            window_start,
            command,
            note,
        })
    }

    /// JSON form of the block, as written to the manifest.
    pub fn dump(&self) -> Value {
        json!({
            "source": self.source,
            "symbol": self.symbol,
            "window_start": self.window_start.as_ref().map(|w| w.iso.clone()),
            "command": self.command,
            "note": self.note,
        })
    }

    /// `model_dump(mode="json", exclude_none=True)` (merged into the manifest's start-price record).
    pub fn dump_exclude_none(&self) -> Map<String, Value> {
        match self.dump() {
            Value::Object(m) => m.into_iter().filter(|(_, v)| !v.is_null()).collect(),
            _ => unreachable!(),
        }
    }
}

/// Normalise a path like `str(Path(text))` on POSIX (collapse `//`, drop `.` components).
pub fn normalize_path(text: &str) -> String {
    if text.is_empty() {
        return ".".into();
    }
    let absolute = text.starts_with('/');
    let lead = if text.starts_with("//") && !text.starts_with("///") {
        "//"
    } else if absolute {
        "/"
    } else {
        ""
    };
    let parts: Vec<&str> = text.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    if parts.is_empty() {
        return if lead.is_empty() { ".".into() } else { lead.into() };
    }
    format!("{lead}{}", parts.join("/"))
}

/// The `run` section: symbol, seed, duration and pacing.
#[derive(Clone, Debug, PartialEq)]
pub struct RunConfig {
    /// Symbol traded in the run.
    pub symbol: String,
    /// Relative to the process working directory.
    pub symbol_config: String,
    /// Start price in quote currency, if given explicitly.
    pub start_price: Option<Decimal>,
    /// Provenance of `start_price`.
    pub start_price_provenance: Option<StartPriceProvenance>,
    /// Price used when `start_price` is null (a run never does a network lookup).
    pub start_price_fallback: Decimal,
    /// Global seed of the run.
    pub seed: u64,
    /// Simulated duration in nanoseconds.
    pub duration_ns: i64,
    /// Pacing mode.
    pub mode: RunMode,
    /// Pacing factor of the realtime mode (1.0 = real time).
    pub speed: f64,
}

impl RunConfig {
    /// Parses the `run` section.
    ///
    /// # Errors
    /// If the section is malformed; messages carry `path`.
    pub fn parse(v: &Value, path: &str) -> Result<RunConfig> {
        let o = obj(v, path)?;
        let symbol = str_strict(o.req("symbol")?, &o.p("symbol"))?;
        let symbol_config = normalize_path(&str_strict(o.req("symbol_config")?, &o.p("symbol_config"))?);
        let start_price = match o.opt("start_price") {
            None => None,
            Some(v @ (Value::Bool(_) | Value::Number(_))) if !v.is_i64() && !v.is_u64() => bail!(
                "run.start_price must be an exact decimal, got {}: write it as a quoted string (start_price: \"87395.27\") or an integer, because a float cannot hold a decimal price exactly",
                describe(v)
            ),
            Some(v) => {
                let d = decimal(v, &o.p("start_price"))?;
                if !d.gt_zero() {
                    bail!("run.start_price must be > 0");
                }
                Some(d)
            }
        };
        let start_price_provenance = match o.opt("start_price_provenance") {
            None => None,
            Some(v) => Some(StartPriceProvenance::parse(v, &o.p("start_price_provenance"))?),
        };
        let start_price_fallback = decimal(o.req("start_price_fallback")?, &o.p("start_price_fallback"))?;
        let seed = i64_lax(o.req("seed")?, &o.p("seed"))?;
        if seed < 0 {
            bail!("run.seed must be >= 0");
        }
        let duration_ns = duration_field(&o, "duration")?;
        if duration_ns <= 0 {
            bail!("run.duration must be > 0");
        }
        let mode = RunMode::parse(o.req("mode")?, &o.p("mode"))?;
        let speed = match o.get("speed") {
            None => 1.0,
            Some(v) => f64_lax(v, &o.p("speed"))?,
        };
        if speed.is_nan() || speed <= 0.0 {
            bail!("run.speed must be > 0");
        }
        o.finish()?;
        if let Some(prov) = &start_price_provenance {
            if start_price.is_none() {
                bail!("start_price_provenance was given without a pinned start_price: pin the price (start_price: \"87395.27\") or drop the provenance block (a null start_price uses start_price_fallback and is recorded as such)");
            }
            if prov.source == "capture" && prov.symbol.as_deref() != Some(symbol.as_str()) {
                bail!(
                    "start_price_provenance.symbol {:?} must equal run.symbol {:?}: a capture-derived price is only valid for its own symbol",
                    prov.symbol, symbol
                );
            }
        }
        Ok(RunConfig {
            symbol,
            symbol_config,
            start_price,
            start_price_provenance,
            start_price_fallback,
            seed: seed as u64,
            duration_ns,
            mode,
            speed,
        })
    }

    /// JSON form of the section, as written to the manifest.
    pub fn dump(&self) -> Value {
        json!({
            "symbol": self.symbol,
            "symbol_config": self.symbol_config,
            "start_price": opt_dec_json(&self.start_price),
            "start_price_provenance": self.start_price_provenance.as_ref().map(|p| p.dump()),
            "start_price_fallback": dec_json(&self.start_price_fallback),
            "seed": self.seed,
            "duration_ns": self.duration_ns,
            "mode": self.mode.as_str(),
            "speed": num(self.speed),
        })
    }
}

/// Maker and taker fees in basis points.
#[derive(Clone, Debug, PartialEq)]
pub struct FeeConfig {
    /// Maker fee in basis points.
    pub maker_bps: i64,
    /// Taker fee in basis points.
    pub taker_bps: i64,
}

impl FeeConfig {
    /// Parses the `fees` section.
    ///
    /// # Errors
    /// If the section is malformed or a fee is out of range.
    pub fn parse(v: &Value, path: &str) -> Result<FeeConfig> {
        let o = obj(v, path)?;
        let rd = |k: &str| -> Result<i64> {
            let x = i64_lax(o.req(k)?, &o.p(k))?;
            if !(0..=10_000).contains(&x) {
                bail!("{}: must be in [0, 10000], got {x}", o.p(k));
            }
            Ok(x)
        };
        let f = FeeConfig {
            maker_bps: rd("maker_bps")?,
            taker_bps: rd("taker_bps")?,
        };
        o.finish()?;
        Ok(f)
    }
}

/// The `exchange` section.
#[derive(Clone, Debug, PartialEq)]
pub struct ExchangeConfig {
    /// Self-trade-prevention mode applied when an order does not choose one.
    pub stp_default: StpMode,
    /// Interval between L2 snapshots, in milliseconds.
    pub l2_snapshot_interval_ms: i64,
}

impl ExchangeConfig {
    /// Parses the `exchange` section.
    ///
    /// # Errors
    /// If the section is malformed; messages carry `path`.
    pub fn parse(v: &Value, path: &str) -> Result<ExchangeConfig> {
        let o = obj(v, path)?;
        let stp_default = StpMode::parse(o.req("stp_default")?, &o.p("stp_default"))?;
        let l2 = i64_lax(o.req("l2_snapshot_interval_ms")?, &o.p("l2_snapshot_interval_ms"))?;
        if l2 <= 0 {
            bail!("exchange.l2_snapshot_interval_ms must be > 0");
        }
        o.finish()?;
        Ok(ExchangeConfig {
            stp_default,
            l2_snapshot_interval_ms: l2,
        })
    }
}

// ---------------------------------------------------------------------------- liquidity

/// The `initial_liquidity` section: the book seeded before the agents start.
#[derive(Clone, Debug, PartialEq)]
pub struct InitialLiquidityConfig {
    /// Number of price levels seeded on each side.
    pub levels_per_side: i64,
    /// Distance between levels in basis points.
    pub level_spacing_bps: f64,
    /// USDT notional per seeded level (constant / uniform / lognormal).
    pub qty_per_level_notional: DistSpec,
    /// Identifier of the passive pseudo-agent that owns the seeded orders and never re-quotes.
    pub owner: String,
    /// `None` = key absent (omitted from the dump); `Some(None)` = explicit `null`; `Some(Some(ns))`.
    pub withdraw_at_ns: Option<Option<i64>>,
}

impl InitialLiquidityConfig {
    /// Parses the section.
    ///
    /// # Errors
    /// If the section is malformed or uses a retired key.
    pub fn parse(v: &Value, path: &str) -> Result<InitialLiquidityConfig> {
        let o = obj(v, path)?;
        if let Some(old) = o.get("qty_per_level") {
            bail!("initial_liquidity.qty_per_level (a base-asset amount) was replaced by qty_per_level_notional, the seeded order size in USDT: write qty_per_level_notional: <USDT distribution> instead of qty_per_level: {old}");
        }
        let levels = i64_lax(o.req("levels_per_side")?, &o.p("levels_per_side"))?;
        if levels <= 0 {
            bail!("initial_liquidity.levels_per_side must be > 0");
        }
        let spacing = f64_lax(o.req("level_spacing_bps")?, &o.p("level_spacing_bps"))?;
        if spacing.is_nan() || spacing <= 0.0 {
            bail!("initial_liquidity.level_spacing_bps must be > 0");
        }
        let qty = DistSpec::parse_parametric(o.req("qty_per_level_notional")?, &o.p("qty_per_level_notional"))?;
        let owner = str_strict(o.req("owner")?, &o.p("owner"))?;
        let withdraw = if o.has("withdraw_at") || o.has("withdraw_at_ns") {
            match o.get("withdraw_at") {
                Some(Value::Null) => {
                    o.get("withdraw_at_ns");
                    Some(None)
                }
                _ => {
                    let ns = duration_field(&o, "withdraw_at")?;
                    if ns <= 0 {
                        bail!("initial_liquidity.withdraw_at must be > 0");
                    }
                    Some(Some(ns))
                }
            }
        } else {
            None
        };
        o.finish()?;
        Ok(InitialLiquidityConfig {
            levels_per_side: levels,
            level_spacing_bps: spacing,
            qty_per_level_notional: qty,
            owner,
            withdraw_at_ns: withdraw,
        })
    }

    /// The seed withdrawal instant (`None` = never or unset).
    pub fn withdraw_at(&self) -> Option<i64> {
        self.withdraw_at_ns.flatten()
    }

    /// JSON form of the section, as written to the manifest.
    pub fn dump(&self) -> Value {
        let mut m = Map::new();
        m.insert("levels_per_side".into(), json!(self.levels_per_side));
        m.insert("level_spacing_bps".into(), num(self.level_spacing_bps));
        m.insert("qty_per_level_notional".into(), self.qty_per_level_notional.dump());
        m.insert("owner".into(), json!(self.owner));
        if let Some(w) = self.withdraw_at_ns {
            m.insert("withdraw_at_ns".into(), json!(w));
        }
        Value::Object(m)
    }
}

// ------------------------------------------------------------------------------ fundamental

/// Parameters of the Ornstein-Uhlenbeck / geometric-Brownian fundamental processes.
#[derive(Clone, Debug, PartialEq)]
pub struct OuParams {
    /// Mean-reversion speed.
    pub mean_reversion: f64,
    /// Annualised volatility.
    pub sigma_annual: f64,
    /// Annualised drift.
    pub drift_annual: f64,
    /// Jump intensity per hour.
    pub jump_intensity_per_hour: f64,
    /// Standard deviation of the jump size.
    pub jump_sigma: f64,
}

/// A data file of a replay fundamental, identified by name and hash.
#[derive(Clone, Debug, PartialEq)]
pub struct ReplayFile {
    /// File name, relative to the replay directory.
    pub name: String,
    /// Expected SHA-256 of the file.
    pub sha256: String,
}

/// A fundamental driven by a recorded price series.
#[derive(Clone, Debug, PartialEq)]
pub struct ReplayConfig {
    /// Origin of the series (for example `capture`).
    pub source: String,
    /// Symbol of the recorded series.
    pub symbol: String,
    /// `YYYY-MM-DDTHH:MM:SSZ` as written.
    pub window_start: String,
    /// Data files of the window.
    pub files: Vec<ReplayFile>,
    /// Price, in ticks, the series is anchored to at the window start.
    pub base_ticks: i64,
    /// Provenance strings in file order.
    pub base_provenance: Vec<(String, String)>,
}

impl ReplayConfig {
    /// `window_start` as epoch nanoseconds.
    ///
    /// # Panics
    /// Only if `window_start` is not a valid instant, which parsing rules out.
    pub fn window_start_ns(&self) -> i64 {
        UtcInstant::parse(&self.window_start)
            .expect("validated at load")
            .epoch_s
            * 1_000_000_000
    }
}

/// `<SYMBOL>-aggTrades-YYYY-MM-DD.zip` -> `(symbol, day)`.
fn split_aggtrades_name(name: &str) -> Option<(String, String)> {
    let stem = name.strip_suffix(".zip")?;
    if stem.len() < 10 {
        return None;
    }
    let (head, day) = stem.split_at(stem.len() - 10);
    let sym = head.strip_suffix("-aggTrades-")?;
    if sym.is_empty() || !sym.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    let db = day.as_bytes();
    let ok = db.len() == 10
        && db[4] == b'-'
        && db[7] == b'-'
        && db
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit());
    if !ok {
        return None;
    }
    Some((sym.to_string(), day.to_string()))
}

impl ReplayConfig {
    /// Parses a `replay` fundamental.
    ///
    /// # Errors
    /// If the block is malformed; messages carry `path`.
    pub fn parse(v: &Value, path: &str) -> Result<ReplayConfig> {
        let o = obj(v, path)?;
        let source = str_strict(o.req("source")?, &o.p("source"))?;
        if source != "binance_um_aggtrades" {
            bail!("{path}: source must be 'binance_um_aggtrades', got {source:?}");
        }
        let symbol = str_strict(o.req("symbol")?, &o.p("symbol"))?;
        if symbol.is_empty() {
            bail!("{path}.symbol must not be empty");
        }
        let window_start = str_strict(o.req("window_start")?, &o.p("window_start"))?;
        let wb = window_start.as_bytes();
        if wb.len() != 20 || wb[19] != b'Z' || wb[10] != b'T' {
            bail!("{path}.window_start must be ISO-8601 UTC, YYYY-MM-DDTHH:MM:SSZ");
        }
        UtcInstant::parse(&window_start)
            .with_context(|| format!("{path}.window_start {window_start:?} is not a valid instant"))?;
        let files_v = list(o.req("files")?, &o.p("files"))?;
        if files_v.is_empty() {
            bail!("{path}.files must have at least one entry");
        }
        let mut files = Vec::new();
        for (i, f) in files_v.iter().enumerate() {
            let fp = format!("{path}.files[{i}]");
            let fo = obj(f, &fp)?;
            let name = str_strict(fo.req("name")?, &fo.p("name"))?;
            let sha = str_strict(fo.req("sha256")?, &fo.p("sha256"))?;
            fo.finish()?;
            let (fsym, day) = split_aggtrades_name(&name)
                .ok_or_else(|| anyhow!("{fp}: {name:?} is not <SYMBOL>-aggTrades-YYYY-MM-DD.zip"))?;
            let (y, m, d) = (
                day[0..4].parse::<i64>()?,
                day[5..7].parse::<i64>()?,
                day[8..10].parse::<i64>()?,
            );
            if !(1..=12).contains(&m) || d < 1 || d > days_in_month(y, m) {
                bail!("{fp}: {name:?} has an invalid date");
            }
            if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                bail!("{fp}: sha256 must be 64 lowercase hex digits");
            }
            if fsym != symbol {
                bail!("{path}: file {name:?} is not an aggTrades file of {symbol:?}");
            }
            files.push(ReplayFile { name, sha256: sha });
        }
        let base_ticks = i64_strict(o.req("base_ticks")?, &o.p("base_ticks"))?;
        let bp = o.req("base_provenance")?;
        let bpo = obj(bp, &o.p("base_provenance"))?;
        let mut base_provenance = Vec::new();
        for k in bpo.keys() {
            base_provenance.push((k.clone(), str_strict(bpo.req(k)?, &bpo.p(k))?));
        }
        bpo.finish()?;
        o.finish()?;
        Ok(ReplayConfig {
            source,
            symbol,
            window_start,
            files,
            base_ticks,
            base_provenance,
        })
    }

    /// JSON form of the block, as written to the manifest.
    pub fn dump(&self) -> Value {
        let mut bp = Map::new();
        for (k, v) in &self.base_provenance {
            bp.insert(k.clone(), json!(v));
        }
        json!({
            "source": self.source,
            "symbol": self.symbol,
            "window_start": self.window_start,
            "files": self.files.iter().map(|f| json!({"name": f.name, "sha256": f.sha256})).collect::<Vec<_>>(),
            "base_ticks": self.base_ticks,
            "base_provenance": Value::Object(bp),
        })
    }
}

/// Validate `[+-]?\d+(\.\d+)?([eE][+-]?\d+)?` and return the exact decimal.
///
/// # Errors
/// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
pub fn finite_decimal_text(text: &str) -> Result<Decimal> {
    let b = text.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let ds = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == ds {
        bail!("{text:?} is not a decimal text");
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let fs = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == fs {
            bail!("{text:?} is not a decimal text");
        }
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let es = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == es {
            bail!("{text:?} is not a decimal text");
        }
    }
    if i != b.len() {
        bail!("{text:?} is not a decimal text");
    }
    Decimal::parse(text)
}

/// Slow stochastic-volatility factor of the `sv_jumps` process; decimals kept as text.
#[derive(Clone, Debug, PartialEq)]
pub struct SvSlowFactor {
    /// Mean-reversion rate per second.
    pub kappa_per_s: String,
    /// Volatility of the factor per square-root second.
    pub xi_per_sqrt_s: String,
}

/// `sv_jumps` block; decimal-valued keys are kept as the quoted text of the YAML (use
/// [`finite_decimal_text`] to read them exactly).
#[derive(Clone, Debug, PartialEq)]
pub struct SvJumpsConfig {
    /// Simulation step in milliseconds.
    pub step_ms: i64,
    /// Mean-reversion rate of the log-variance per second.
    pub kappa_per_s: String,
    /// Long-run mean of the log-variance.
    pub mu_logvar: String,
    /// Volatility of the log-variance per square-root second.
    pub xi_per_sqrt_s: String,
    /// Jump intensity per second.
    pub jump_rate_per_s: String,
    /// Probability that a jump is upward.
    pub jump_up_prob: String,
    /// Mean size of an upward jump in basis points.
    pub jump_up_mean_bps: String,
    /// Mean size of a downward jump in basis points.
    pub jump_down_mean_bps: String,
    /// Intraday volatility multipliers, one per bucket, if any.
    pub intraday_profile: Option<Vec<String>>,
    /// How the parameters were estimated, as key/value pairs.
    pub estimation_provenance: Vec<(String, String)>,
    /// Optional slow volatility factor.
    pub slow_factor: Option<SvSlowFactor>,
    /// First-order autocorrelation of returns, if modelled.
    pub return_ar1_phi: Option<String>,
    /// Second of the UTC day at which the simulation starts.
    pub utc_origin_s_of_day: i64,
}

impl SvJumpsConfig {
    /// Parses an `sv_jumps` fundamental.
    ///
    /// # Errors
    /// If the block is malformed or a value is not a finite decimal.
    pub fn parse(v: &Value, path: &str) -> Result<SvJumpsConfig> {
        let o = obj(v, path)?;
        let step_ms = i64_strict(o.req("step_ms")?, &o.p("step_ms"))?;
        if step_ms <= 0 || 1000 % step_ms != 0 {
            bail!("sv_jumps.step_ms must be > 0 and divide 1000, got {step_ms}");
        }
        let s = |k: &str| -> Result<String> { str_strict(o.req(k)?, &o.p(k)) };
        let kappa_per_s = s("kappa_per_s")?;
        let mu_logvar = s("mu_logvar")?;
        let xi_per_sqrt_s = s("xi_per_sqrt_s")?;
        let jump_rate_per_s = s("jump_rate_per_s")?;
        let jump_up_prob = s("jump_up_prob")?;
        let jump_up_mean_bps = s("jump_up_mean_bps")?;
        let jump_down_mean_bps = s("jump_down_mean_bps")?;
        let intraday_profile = match o.opt("intraday_profile") {
            None => None,
            Some(v) => Some(
                list(v, &o.p("intraday_profile"))?
                    .iter()
                    .enumerate()
                    .map(|(i, x)| str_strict(x, &format!("{}[{i}]", o.p("intraday_profile"))))
                    .collect::<Result<Vec<_>>>()?,
            ),
        };
        let ep = obj(o.req("estimation_provenance")?, &o.p("estimation_provenance"))?;
        let mut estimation_provenance = Vec::new();
        for k in ep.keys() {
            estimation_provenance.push((k.clone(), str_strict(ep.req(k)?, &ep.p(k))?));
        }
        ep.finish()?;
        let slow_factor = match o.opt("slow_factor") {
            None => None,
            Some(v) => {
                let so = obj(v, &o.p("slow_factor"))?;
                let sf = SvSlowFactor {
                    kappa_per_s: str_strict(so.req("kappa_per_s")?, &so.p("kappa_per_s"))?,
                    xi_per_sqrt_s: str_strict(so.req("xi_per_sqrt_s")?, &so.p("xi_per_sqrt_s"))?,
                };
                so.finish()?;
                let k = finite_decimal_text(&sf.kappa_per_s).with_context(|| "sv_jumps.slow_factor.kappa_per_s")?;
                if !k.gt_zero() {
                    bail!("sv_jumps.slow_factor.kappa_per_s must be > 0, got {}", sf.kappa_per_s);
                }
                let xi =
                    finite_decimal_text(&sf.xi_per_sqrt_s).with_context(|| "sv_jumps.slow_factor.xi_per_sqrt_s")?;
                if xi.is_negative() {
                    bail!(
                        "sv_jumps.slow_factor.xi_per_sqrt_s must be >= 0, got {}",
                        sf.xi_per_sqrt_s
                    );
                }
                Some(sf)
            }
        };
        let return_ar1_phi = match o.opt("return_ar1_phi") {
            None => None,
            Some(v) => Some(str_strict(v, &o.p("return_ar1_phi"))?),
        };
        let utc_origin = match o.get("utc_origin_s_of_day") {
            None => 0,
            Some(v) => i64_strict(v, &o.p("utc_origin_s_of_day"))?,
        };
        if !(0..=86_399).contains(&utc_origin) {
            bail!("sv_jumps.utc_origin_s_of_day must be in [0, 86399]");
        }
        o.finish()?;
        let cfg = SvJumpsConfig {
            step_ms,
            kappa_per_s,
            mu_logvar,
            xi_per_sqrt_s,
            jump_rate_per_s,
            jump_up_prob,
            jump_up_mean_bps,
            jump_down_mean_bps,
            intraday_profile,
            estimation_provenance,
            slow_factor,
            return_ar1_phi,
            utc_origin_s_of_day: utc_origin,
        };
        cfg.validate_domains()?;
        Ok(cfg)
    }

    fn validate_domains(&self) -> Result<()> {
        let missing: Vec<&str> = ["command", "commit", "file"]
            .into_iter()
            .filter(|k| !self.estimation_provenance.iter().any(|(n, _)| n == k))
            .collect();
        if !missing.is_empty() {
            bail!(
                "sv_jumps.estimation_provenance must contain command, commit and file (missing: {})",
                missing.join(", ")
            );
        }
        let doms: [(&str, &str, &str); 7] = [
            ("kappa_per_s", &self.kappa_per_s, "gt0"),
            ("mu_logvar", &self.mu_logvar, "any"),
            ("xi_per_sqrt_s", &self.xi_per_sqrt_s, "ge0"),
            ("jump_rate_per_s", &self.jump_rate_per_s, "ge0"),
            ("jump_up_prob", &self.jump_up_prob, "prob"),
            ("jump_up_mean_bps", &self.jump_up_mean_bps, "gt0"),
            ("jump_down_mean_bps", &self.jump_down_mean_bps, "gt0"),
        ];
        for (key, text, dom) in doms {
            let v = finite_decimal_text(text).with_context(|| format!("sv_jumps.{key}"))?;
            let one = Decimal::from_i64(1);
            match dom {
                "gt0" if !v.gt_zero() => bail!("sv_jumps.{key} must be > 0, got {text}"),
                "ge0" if v.is_negative() => bail!("sv_jumps.{key} must be >= 0, got {text}"),
                "prob" if v.is_negative() || v.cmp_value(&one) == std::cmp::Ordering::Greater => {
                    bail!("sv_jumps.{key} must be in [0, 1], got {text}")
                }
                _ => {}
            }
        }
        if let Some(p) = &self.intraday_profile {
            if p.len() != 24 {
                bail!(
                    "sv_jumps.intraday_profile must have 24 entries (one per UTC hour), got {}",
                    p.len()
                );
            }
            for (i, t) in p.iter().enumerate() {
                let m = finite_decimal_text(t).with_context(|| format!("sv_jumps.intraday_profile[{i}]"))?;
                if !m.gt_zero() {
                    bail!("sv_jumps.intraday_profile[{i}] must be > 0, got {t:?}");
                }
            }
        }
        if let Some(sf) = &self.slow_factor {
            let slow = finite_decimal_text(&sf.kappa_per_s)?;
            let fast = finite_decimal_text(&self.kappa_per_s)?;
            if slow.cmp_value(&fast) != std::cmp::Ordering::Less {
                bail!(
                    "sv_jumps.slow_factor.kappa_per_s ({}) must be < kappa_per_s ({}): the main block is the fast factor",
                    sf.kappa_per_s, self.kappa_per_s
                );
            }
        }
        if let Some(t) = &self.return_ar1_phi {
            let phi = finite_decimal_text(t).with_context(|| "sv_jumps.return_ar1_phi")?;
            if phi.is_negative() || phi.cmp_value(&Decimal::from_i64(1)) != std::cmp::Ordering::Less {
                bail!("sv_jumps.return_ar1_phi must be in [0, 1), got {phi}");
            }
            if self.step_ms != 100 {
                bail!(
                    "sv_jumps.return_ar1_phi requires step_ms = 100, got step_ms = {}",
                    self.step_ms
                );
            }
        }
        Ok(())
    }

    /// JSON form of the block, as written to the manifest.
    pub fn dump(&self) -> Value {
        let mut ep = Map::new();
        for (k, v) in &self.estimation_provenance {
            ep.insert(k.clone(), json!(v));
        }
        json!({
            "step_ms": self.step_ms,
            "kappa_per_s": self.kappa_per_s,
            "mu_logvar": self.mu_logvar,
            "xi_per_sqrt_s": self.xi_per_sqrt_s,
            "jump_rate_per_s": self.jump_rate_per_s,
            "jump_up_prob": self.jump_up_prob,
            "jump_up_mean_bps": self.jump_up_mean_bps,
            "jump_down_mean_bps": self.jump_down_mean_bps,
            "intraday_profile": self.intraday_profile,
            "estimation_provenance": Value::Object(ep),
            "slow_factor": self.slow_factor.as_ref().map(|s| json!({"kappa_per_s": s.kappa_per_s, "xi_per_sqrt_s": s.xi_per_sqrt_s})),
            "return_ar1_phi": self.return_ar1_phi,
            "utc_origin_s_of_day": self.utc_origin_s_of_day,
        })
    }
}

/// The `fundamental` section: the exogenous value process agents react to.
#[derive(Clone, Debug, PartialEq)]
pub enum FundamentalConfig {
    /// Mean-reverting process.
    Ou(OuParams),
    /// Geometric Brownian motion with jumps.
    GbmJumps(OuParams),
    /// Replay of a recorded series.
    Replay(ReplayConfig),
    /// Stochastic volatility with jumps.
    SvJumps(SvJumpsConfig),
}

impl FundamentalConfig {
    /// Name of the process as written in YAML.
    pub fn process(&self) -> &'static str {
        match self {
            FundamentalConfig::Ou(_) => "ou",
            FundamentalConfig::GbmJumps(_) => "gbm_jumps",
            FundamentalConfig::Replay(_) => "replay",
            FundamentalConfig::SvJumps(_) => "sv_jumps",
        }
    }

    /// Parses the section.
    ///
    /// # Errors
    /// If the process is unknown or its block is malformed.
    pub fn parse(v: &Value, path: &str) -> Result<FundamentalConfig> {
        let o = obj(v, path)?;
        let process = str_strict(o.req("process")?, &o.p("process"))?;
        let out = match process.as_str() {
            "ou" | "gbm_jumps" => {
                let f = |k: &str| f64_lax(o.req(k)?, &o.p(k));
                let mean_reversion = f("mean_reversion")?;
                let sigma_annual = f("sigma_annual")?;
                let drift_annual = f("drift_annual")?;
                let jump_intensity_per_hour = f("jump_intensity_per_hour")?;
                let jump_sigma = match o.get("jump_sigma") {
                    None => 0.0,
                    Some(v) => f64_lax(v, &o.p("jump_sigma"))?,
                };
                if sigma_annual < 0.0 || jump_intensity_per_hour < 0.0 || jump_sigma < 0.0 {
                    bail!("{path}: sigma_annual, jump_intensity_per_hour and jump_sigma must be >= 0");
                }
                let p = OuParams {
                    mean_reversion,
                    sigma_annual,
                    drift_annual,
                    jump_intensity_per_hour,
                    jump_sigma,
                };
                if process == "ou" {
                    FundamentalConfig::Ou(p)
                } else {
                    FundamentalConfig::GbmJumps(p)
                }
            }
            "replay" => FundamentalConfig::Replay(ReplayConfig::parse(o.req("replay")?, &o.p("replay"))?),
            "sv_jumps" => FundamentalConfig::SvJumps(SvJumpsConfig::parse(o.req("sv_jumps")?, &o.p("sv_jumps"))?),
            other => bail!("{path}.process: unknown process {other:?} (expected ou, gbm_jumps, replay or sv_jumps)"),
        };
        o.finish()?;
        Ok(out)
    }

    /// JSON form of the section, as written to the manifest.
    pub fn dump(&self) -> Value {
        match self {
            FundamentalConfig::Ou(p) | FundamentalConfig::GbmJumps(p) => json!({
                "process": self.process(),
                "mean_reversion": num(p.mean_reversion),
                "sigma_annual": num(p.sigma_annual),
                "drift_annual": num(p.drift_annual),
                "jump_intensity_per_hour": num(p.jump_intensity_per_hour),
                "jump_sigma": num(p.jump_sigma),
            }),
            FundamentalConfig::Replay(r) => json!({"process": "replay", "replay": r.dump()}),
            FundamentalConfig::SvJumps(s) => json!({"process": "sv_jumps", "sv_jumps": s.dump()}),
        }
    }
}

// -------------------------------------------------------------------------------- health

/// Thresholds of the post-run health check.
#[derive(Clone, Debug, PartialEq)]
pub struct HealthThresholds {
    /// Minimum fraction of time the book is two-sided.
    pub two_sided_min_fraction: f64,
    /// Maximum median spread in basis points.
    pub median_spread_bps_max: f64,
    /// Minimum trades per minute.
    pub trades_per_minute_min: f64,
    /// Allowed `(low, high)` band for the price, as multiples of the start price.
    pub price_band: (f64, f64),
    /// Maximum absolute one-minute log return.
    pub max_abs_1m_log_return: f64,
    /// Minimum relative price range of a minute to count as active.
    pub active_minute_min_relative_range: f64,
    /// Minimum fraction of active minutes.
    pub active_minute_fraction_min: f64,
    /// Maximum 95th-percentile spread in basis points.
    pub spread_p95_bps_max: f64,
    /// Maximum absolute one-second log return.
    pub max_abs_1s_log_return: f64,
}

impl HealthThresholds {
    /// Parses the `health` section.
    ///
    /// # Errors
    /// If the section is malformed or a threshold is out of range.
    pub fn parse(v: &Value, path: &str) -> Result<HealthThresholds> {
        let o = obj(v, path)?;
        let f = |k: &str, lo: f64, hi: f64| -> Result<f64> {
            let x = f64_lax(o.req(k)?, &o.p(k))?;
            if x < lo || x > hi {
                bail!("{}: must be in [{lo}, {hi}], got {x}", o.p(k));
            }
            Ok(x)
        };
        let fd = |k: &str, default: f64, lo: f64, hi: f64| -> Result<f64> {
            match o.get(k) {
                None => Ok(default),
                Some(v) => {
                    let x = f64_lax(v, &o.p(k))?;
                    if x < lo || x > hi {
                        bail!("{}: must be in [{lo}, {hi}], got {x}", o.p(k));
                    }
                    Ok(x)
                }
            }
        };
        let inf = f64::INFINITY;
        let two_sided_min_fraction = f("two_sided_min_fraction", 0.0, 1.0)?;
        let median_spread_bps_max = f("median_spread_bps_max", 0.0, inf)?;
        let trades_per_minute_min = f("trades_per_minute_min", 0.0, inf)?;
        let band = list(o.req("price_band")?, &o.p("price_band"))?;
        if band.len() != 2 {
            bail!("{}: must have exactly 2 entries", o.p("price_band"));
        }
        let lo = f64_lax(&band[0], "health.price_band[0]")?;
        let hi = f64_lax(&band[1], "health.price_band[1]")?;
        if lo >= hi {
            bail!("price_band must be an ordered (low, high) pair");
        }
        let max_abs_1m_log_return = f("max_abs_1m_log_return", 0.0, inf)?;
        let active_minute_min_relative_range = fd("active_minute_min_relative_range", 0.0001, 0.0, inf)?;
        let active_minute_fraction_min = fd("active_minute_fraction_min", 0.5, 0.0, 1.0)?;
        let spread_p95_bps_max = fd("spread_p95_bps_max", 25.0, 0.0, inf)?;
        let max_abs_1s_log_return = fd("max_abs_1s_log_return", 0.05, 0.0, inf)?;
        o.finish()?;
        Ok(HealthThresholds {
            two_sided_min_fraction,
            median_spread_bps_max,
            trades_per_minute_min,
            price_band: (lo, hi),
            max_abs_1m_log_return,
            active_minute_min_relative_range,
            active_minute_fraction_min,
            spread_p95_bps_max,
            max_abs_1s_log_return,
        })
    }

    /// JSON form of the section, as written to the manifest.
    pub fn dump(&self) -> Value {
        json!({
            "two_sided_min_fraction": num(self.two_sided_min_fraction),
            "median_spread_bps_max": num(self.median_spread_bps_max),
            "trades_per_minute_min": num(self.trades_per_minute_min),
            "price_band": [num(self.price_band.0), num(self.price_band.1)],
            "max_abs_1m_log_return": num(self.max_abs_1m_log_return),
            "active_minute_min_relative_range": num(self.active_minute_min_relative_range),
            "active_minute_fraction_min": num(self.active_minute_fraction_min),
            "spread_p95_bps_max": num(self.spread_p95_bps_max),
            "max_abs_1s_log_return": num(self.max_abs_1s_log_return),
        })
    }
}

// ------------------------------------------------------------------------------ overrides

/// Overrides of the symbol filters (tick, step, quantity and notional limits).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SymbolOverrides {
    /// Price tick size.
    pub tick_size: Option<Decimal>,
    /// Lot step size.
    pub step_size: Option<Decimal>,
    /// Minimum order quantity.
    pub min_qty: Option<Decimal>,
    /// Maximum order quantity.
    pub max_qty: Option<Decimal>,
    /// Minimum order notional.
    pub min_notional: Option<Decimal>,
}

impl SymbolOverrides {
    /// Parses the `symbol_overrides` section.
    ///
    /// # Errors
    /// If the section is malformed.
    pub fn parse(v: &Value, path: &str) -> Result<SymbolOverrides> {
        let o = obj(v, path)?;
        let rd = |k: &str, strict_pos: bool| -> Result<Option<Decimal>> {
            match o.opt(k) {
                None => Ok(None),
                Some(v) => {
                    let d = decimal(v, &o.p(k))?;
                    if strict_pos && !d.gt_zero() || !strict_pos && !d.ge_zero() {
                        bail!("{}: must be {} 0", o.p(k), if strict_pos { ">" } else { ">=" });
                    }
                    Ok(Some(d))
                }
            }
        };
        let r = SymbolOverrides {
            tick_size: rd("tick_size", true)?,
            step_size: rd("step_size", true)?,
            min_qty: rd("min_qty", false)?,
            max_qty: rd("max_qty", false)?,
            min_notional: rd("min_notional", false)?,
        };
        o.finish()?;
        Ok(r)
    }

    /// JSON form of the section, as written to the manifest.
    pub fn dump(&self) -> Value {
        json!({
            "tick_size": opt_dec_json(&self.tick_size),
            "step_size": opt_dec_json(&self.step_size),
            "min_qty": opt_dec_json(&self.min_qty),
            "max_qty": opt_dec_json(&self.max_qty),
            "min_notional": opt_dec_json(&self.min_notional),
        })
    }
}
