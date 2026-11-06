//! The full simulation configuration (`SimulationConfig`) with its cross-section validations,
//! the CLI overlay and the manifest dump.

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::path::Path;

use crate::custom::CustomAgentTypes;
use crate::group::*;
use crate::model::*;
use crate::symbol::SymbolConfig;
use crate::yamlx::*;

/// A fully parsed and validated simulation configuration.
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    /// Run settings: symbol, seed, duration, pacing.
    pub run: RunConfig,
    /// Overrides of the symbol filters.
    pub symbol_overrides: SymbolOverrides,
    /// Default maker and taker fees.
    pub fees: FeeConfig,
    /// Exchange settings.
    pub exchange: ExchangeConfig,
    /// Latency profiles.
    pub latency: LatencyConfig,
    /// Initial book seeding.
    pub initial_liquidity: InitialLiquidityConfig,
    /// Fundamental-value process.
    pub fundamental: FundamentalConfig,
    /// Agent groups, in declaration order.
    pub population: Vec<AgentGroupConfig>,
    /// Thresholds of the health check.
    pub health: HealthThresholds,
}

impl Config {
    /// Load and validate a simulation YAML (`SimulationConfig.from_yaml`).
    ///
    /// # Errors
    /// Returns an error if the file cannot be read or parsed, or if its content fails validation; the message names the offending path or key.
    pub fn from_yaml(path: &Path) -> Result<Config> {
        Self::from_yaml_with(path, None)
    }

    /// [`Config::from_yaml`] accepting, besides the built-in agent types, the custom types of
    /// `types` (`None` = built-ins only, exactly `from_yaml`).
    ///
    /// # Errors
    /// Returns an error if the file cannot be read or parsed, or if its content fails validation; the message names the offending path or key.
    pub fn from_yaml_with(path: &Path, types: Option<&dyn CustomAgentTypes>) -> Result<Config> {
        let v = load_yaml_file(path)?;
        Config::parse_with(&v, types).with_context(|| format!("invalid simulation config {}", path.display()))
    }

    /// Parses and validates a simulation YAML held in memory.
    ///
    /// # Errors
    /// If the text is not valid YAML or the configuration is invalid.
    pub fn from_yaml_str(text: &str) -> Result<Config> {
        Config::parse(&parse_yaml_str(text)?)
    }

    /// Like [`Config::from_yaml_str`], accepting the custom agent types of `types`.
    ///
    /// # Errors
    /// If the text is not valid YAML or the configuration is invalid.
    pub fn from_yaml_str_with(text: &str, types: Option<&dyn CustomAgentTypes>) -> Result<Config> {
        Config::parse_with(&parse_yaml_str(text)?, types)
    }

    /// Parses and validates a configuration already read into a JSON value.
    ///
    /// # Errors
    /// If the configuration is invalid: unknown or missing keys, out-of-range values or forbidden combinations.
    pub fn parse(v: &Value) -> Result<Config> {
        Self::parse_with(v, None)
    }

    /// Like [`Config::parse`], accepting the custom agent types of `types`.
    ///
    /// # Errors
    /// If the configuration is invalid.
    pub fn parse_with(v: &Value, types: Option<&dyn CustomAgentTypes>) -> Result<Config> {
        let o = obj(v, "")?;
        let run = RunConfig::parse(o.req("run")?, "run")?;
        let symbol_overrides = match o.get("symbol_overrides") {
            None => SymbolOverrides::default(),
            Some(v) => SymbolOverrides::parse(v, "symbol_overrides")?,
        };
        let fees = FeeConfig::parse(o.req("fees")?, "fees")?;
        let exchange = ExchangeConfig::parse(o.req("exchange")?, "exchange")?;
        let latency = LatencyConfig::parse(o.req("latency")?, "latency")?;
        let initial_liquidity = InitialLiquidityConfig::parse(o.req("initial_liquidity")?, "initial_liquidity")?;
        let fundamental = FundamentalConfig::parse(o.req("fundamental")?, "fundamental")?;
        let pop_v = list(o.req("population")?, "population")?;
        if pop_v.is_empty() {
            bail!("population: must have at least one group");
        }
        let mut population = Vec::new();
        for (i, g) in pop_v.iter().enumerate() {
            population.push(AgentGroupConfig::parse_with(g, &format!("population[{i}]"), types)?);
        }
        let health = HealthThresholds::parse(o.req("health")?, "health")?;
        o.finish()?;
        let mut cfg = Config {
            run,
            symbol_overrides,
            fees,
            exchange,
            latency,
            initial_liquidity,
            fundamental,
            population,
            health,
        };
        cfg.validate()?;
        Ok(cfg)
    }

    /// The model validators of `SimulationConfig`, in declaration order.
    fn validate(&mut self) -> Result<()> {
        self.check_latency_profiles()?;
        self.check_sv_origin()?;
        self.check_resting_last()?;
        self.link_event_takers()?;
        self.check_withdraw_at()?;
        self.check_unique_names()?;
        self.check_perpetual_consumers()?;
        self.check_anchor_bases()?;
        Ok(())
    }

    /// Validation step: every population group references a declared latency profile.
    fn check_latency_profiles(&self) -> Result<()> {
        for g in &self.population {
            if self.latency.resolve(&g.latency).is_none() {
                bail!(
                    "population group {:?} references unknown latency profile {:?}",
                    g.kind.name(),
                    g.latency
                );
            }
        }
        Ok(())
    }

    /// Validation step: an `sv_jumps` intraday profile starts at the UTC second of day of the pinned price window.
    fn check_sv_origin(&self) -> Result<()> {
        if let FundamentalConfig::SvJumps(sv) = &self.fundamental {
            if sv.intraday_profile.is_some() {
                if let Some(w) = self
                    .run
                    .start_price_provenance
                    .as_ref()
                    .and_then(|p| p.window_start.as_ref())
                {
                    if sv.utc_origin_s_of_day != w.second_of_day as i64 {
                        bail!(
                            "fundamental.sv_jumps.utc_origin_s_of_day ({}) must equal the UTC second of day of run.start_price_provenance.window_start ({}) when an intraday_profile is set",
                            sv.utc_origin_s_of_day, w.second_of_day
                        );
                    }
                }
            }
        }
        Ok(())
    }

    /// Validation step: a RestingPopulation group is the last group (only event_taker groups may follow).
    fn check_resting_last(&self) -> Result<()> {
        for (i, g) in self.population.iter().enumerate() {
            if g.kind == AgentKind::RestingPopulation
                && self.population[i + 1..].iter().any(|l| l.kind != AgentKind::EventTaker)
            {
                bail!(
                    "population group {:?}: a RestingPopulation group must be the last group of the population (it is group {} of {})",
                    g.name, i + 1, self.population.len()
                );
            }
        }
        Ok(())
    }

    /// Validation step: event_taker groups need the perpetual's public channel; they are assigned the feed symbol of the first group that already consumes one (default `<symbol>-PERP`).
    fn link_event_takers(&mut self) -> Result<()> {
        if self.population.iter().any(|g| g.kind == AgentKind::EventTaker) {
            let first = self
                .population
                .iter()
                .find(|g| g.kind == AgentKind::EventTaker)
                .unwrap();
            if !matches!(
                self.fundamental,
                FundamentalConfig::Replay(_) | FundamentalConfig::SvJumps(_)
            ) {
                bail!(
                    "population group {:?}: an event_taker group needs the perpetual's public channel, which requires fundamental.process: replay or sv_jumps, got {:?}",
                    first.name, self.fundamental.process()
                );
            }
            let shared = self
                .population
                .iter()
                .filter(|g| g.kind != AgentKind::EventTaker)
                .find_map(|g| g.reference_feed_symbol());
            let feed = shared.unwrap_or_else(|| format!("{}-PERP", self.run.symbol));
            for g in self.population.iter_mut().filter(|g| g.kind == AgentKind::EventTaker) {
                g.event_taker_feed = Some(feed.clone());
            }
        }
        Ok(())
    }

    /// Validation step: `initial_liquidity.withdraw_at` is given exactly when a RestingPopulation group exists.
    fn check_withdraw_at(&self) -> Result<()> {
        let has_resting = self.population.iter().any(|g| g.kind == AgentKind::RestingPopulation);
        if has_resting && self.initial_liquidity.withdraw_at_ns.is_none() {
            bail!("initial_liquidity.withdraw_at is mandatory and explicit with a RestingPopulation group (a duration such as \"60s\", or null for never)");
        }
        if !has_resting && self.initial_liquidity.withdraw_at().is_some() {
            bail!("initial_liquidity.withdraw_at is only valid with a RestingPopulation group; use null or omit it");
        }
        Ok(())
    }

    /// Validation step: group names are unique (they key the per-group RNG streams).
    fn check_unique_names(&self) -> Result<()> {
        let mut seen = BTreeSet::new();
        let mut dups: Vec<&str> = Vec::new();
        for g in &self.population {
            if !seen.insert(g.name.as_str()) && !dups.contains(&g.name.as_str()) {
                dups.push(&g.name);
            }
        }
        if !dups.is_empty() {
            bail!("population group names must be unique: duplicate name(s) {dups:?} (each group's RNG entity key is (name, replica index))");
        }
        Ok(())
    }

    /// Validation step: groups that consume the perpetual's prints need a replay or sv_jumps fundamental.
    fn check_perpetual_consumers(&self) -> Result<()> {
        if !matches!(
            self.fundamental,
            FundamentalConfig::Replay(_) | FundamentalConfig::SvJumps(_)
        ) {
            for g in &self.population {
                if g.reference_tape_enabled() {
                    bail!(
                        "population group {:?}: params.reference_tape.enabled requires fundamental.process: replay (the perpetual's tape), got {:?}",
                        g.name, self.fundamental.process()
                    );
                }
                if g.kind == AgentKind::Custom && g.reference_feed_symbol().is_some() {
                    bail!(
                        "population group {:?} (type {:?}): consumes the perpetual's prints (REFERENCE_TRADES), which requires fundamental.process: replay or sv_jumps, got {:?}",
                        g.name, g.type_name, self.fundamental.process()
                    );
                }
                if g.reference_feed_symbol().is_some() {
                    bail!(
                        "population group {:?}: params.v_conditioning requires fundamental.process: replay (the perpetual's tape), got {:?}",
                        g.name, self.fundamental.process()
                    );
                }
            }
        }
        Ok(())
    }

    /// Validation step: `level_anchor` and `gap_conditioning` need a replay fundamental and the same base ticks.
    fn check_anchor_bases(&self) -> Result<()> {
        for g in &self.population {
            if let Some(base) = g.level_anchor_base_ticks() {
                let w = format!("population group {:?}: params.reference_tape.level_anchor", g.name);
                match &self.fundamental {
                    FundamentalConfig::Replay(r) => {
                        if base != r.base_ticks {
                            bail!(
                                "{w}.base_ticks ({base}) must equal fundamental.replay.base_ticks ({})",
                                r.base_ticks
                            );
                        }
                    }
                    other => bail!("{w} requires fundamental.process: replay, got {:?}", other.process()),
                }
            }
        }
        for g in &self.population {
            if let GroupParams::RestingPopulation(r) = &g.params {
                if let Some(gap) = &r.gap_conditioning {
                    let w = format!("population group {:?}: params.gap_conditioning", g.name);
                    match &self.fundamental {
                        FundamentalConfig::Replay(rep) => {
                            if gap.base_ticks != rep.base_ticks {
                                bail!(
                                    "{w}.base_ticks ({}) must equal fundamental.replay.base_ticks ({})",
                                    gap.base_ticks,
                                    rep.base_ticks
                                );
                            }
                        }
                        other => bail!("{w} needs fundamental.process: replay, got {:?}", other.process()),
                    }
                }
            }
        }
        Ok(())
    }

    /// Total number of agents across every group.
    pub fn total_agents(&self) -> i64 {
        self.population.iter().map(|g| g.count).sum()
    }

    /// The CLI overlay of `sim run` (`--mode/--duration/--seed/--speed`, when given, replace the YAML
    /// values, without revalidation).
    pub fn with_cli_overrides(&self, mode: RunMode, duration_ns: i64, seed: u64, speed: f64) -> Config {
        let mut c = self.clone();
        c.run.mode = mode;
        c.run.duration_ns = duration_ns;
        c.run.seed = seed;
        c.run.speed = speed;
        c
    }

    /// `SymbolConfig.from_yaml(run.symbol_config).with_overrides(symbol_overrides)`; the path is
    /// relative to the process cwd.
    ///
    /// # Errors
    /// Returns an error if the file cannot be read or parsed, or if its content fails validation; the message names the offending path or key.
    pub fn load_symbol(&self) -> Result<SymbolConfig> {
        let base = SymbolConfig::from_yaml(Path::new(&self.run.symbol_config))?;
        base.with_overrides(&self.symbol_overrides)
    }
}

/// The `config` key of the run manifest: `SimulationConfig.model_dump(mode="json")`, with
/// mapping keys sorted (the manifest is written with sorted keys).
pub fn dump_manifest_config(cfg: &Config) -> Value {
    sort_keys(json!({
        "run": cfg.run.dump(),
        "symbol_overrides": cfg.symbol_overrides.dump(),
        "fees": {"maker_bps": cfg.fees.maker_bps, "taker_bps": cfg.fees.taker_bps},
        "exchange": {"stp_default": cfg.exchange.stp_default.as_str(), "l2_snapshot_interval_ms": cfg.exchange.l2_snapshot_interval_ms},
        "latency": cfg.latency.dump(),
        "initial_liquidity": cfg.initial_liquidity.dump(),
        "fundamental": cfg.fundamental.dump(),
        "population": cfg.population.iter().map(|g| g.dump()).collect::<Vec<_>>(),
        "health": cfg.health.dump(),
    }))
}
