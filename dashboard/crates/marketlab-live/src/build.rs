//! Replica of the simulator's runner up to the point where the kernel is ready to run.
//!
//! `run_simulation` (`marketlab-host/src/runner.rs:751-873`) builds a kernel from a configuration, runs
//! it to the end and writes a run directory; the phases that build the kernel are private to it. This
//! module repeats them with the same public calls in the same order, so the kernel it returns produces
//! the same event log, bit for bit, as the simulator's run of the same configuration, seed and horizon:
//!
//! 1. configuration (with the factory's custom types) and the command-line overlay of mode, duration,
//!    seed and speed (`runner.rs:263-268`); the seed of the specification is the authoritative one;
//! 2. symbol filters, start price and fee schedule (`:274-276`);
//! 3. the perpetual tape of a `replay` fundamental (`:282-294`), then the tape transformation;
//! 4. `resolve` (`:759`);
//! 5. `BuildEnv` and `factory.shared_process` before any agent is built (`:761-772`);
//! 6. the population, in group then replica order, agent ids `0..` (`:306-325`);
//! 7. the exchange with the per-agent fees and the account of the initial liquidity (`:328-362`);
//! 8. the initial liquidity, placed straight against the exchange (`:366-404`);
//! 9. the reference feeds (`:408-442`);
//! 10. the kernel, the feeds, the observer and the hosting of every agent with its latency samplers,
//!     then the seats, then the scheduled withdrawal of the initial liquidity (`:452-517`).
//!
//! Running (step 11) and the final balances (step 12) belong to [`crate::world::World`].
//!
//! The private helpers of the runner are copied literally below, each with its provenance. What is not
//! replicated is everything that only feeds the run directory: the manifest, the samples, the parquet
//! writers and the profiling marks.

use crate::config::{effective_config_value, load_sidecar, parse_config, patch_sidecar, resolve_path};
use crate::probe::{ProbeBoard, ProbeFactory, ProbeHandle};
use crate::seat::host_seats;
use crate::spec::{ProbeMode, WorldSpec};
use crate::tap::{LiveTap, TapMode};
use crate::tape::{load_base_tape, transform_tape, TapeCache};
use anyhow::{bail, Context, Result};
use marketlab_config::{
    resolve, start_price, AgentKind, Config, FundamentalConfig, Resolved, RunMode, StartPrice, SymbolConfig,
};
use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use marketlab_core::kernel::{
    Agent, DynAgent, EventLog, ExchangeTap, HostConfig, Kernel, LatencyDist as KDist, LatencyProfile as KProfile,
    LogSink, ReferenceFeed, Sampler,
};
use marketlab_core::rng::{initial_liquidity_rng, stream_rng};
use marketlab_core::types::{Order, OrderType, Side, StpMode, TimeInForce};
use marketlab_host::aggtrades::{replay_manifest, ReplayTape};
use marketlab_host::ext::{ExtFactory, ExtRegistry};
use marketlab_host::runner::INITIAL_LIQUIDITY_AGENT_ID;
use marketlab_host::{factory_with, AgentFactory, AgentRegistry, BuildEnv};
use rand::Rng;
use rand_distr::{Distribution, LogNormal};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;

// Copied from marketlab-host/src/runner.rs:55
const INITIAL_LIQUIDITY_BALANCE_UNITS: i64 = 10_000_000_000_000_000;

/// What the event log of a world keeps.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LogMode {
    /// Count and hash the events (what a live world needs).
    #[default]
    HashOnly,
    /// Also keep every record in memory, to compare two logs record by record. Short runs only.
    Memory,
}

/// What a build needs besides the specification: nothing here changes what the world does.
#[derive(Clone, Default)]
pub struct BuildDeps {
    /// How much the observer of the world records.
    pub tap: TapMode,
    /// What the event log keeps.
    pub log: LogMode,
    /// Base tapes already loaded, shared between builds.
    pub tape_cache: Option<Arc<TapeCache>>,
}

/// One population group of a world.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GroupInfo {
    /// Group name.
    pub name: String,
    /// The `type:` of the group in the configuration.
    pub type_name: String,
    /// Id of the first agent of the group.
    pub first_agent: i64,
    /// Number of agents.
    pub count: i64,
    /// Name of the latency profile.
    pub latency: String,
}

/// Immutable description of a built world.
#[derive(Clone, Debug)]
pub struct WorldMeta {
    /// The specification the world was built from.
    pub spec: WorldSpec,
    /// The effective configuration (paths absolute, overrides and command-line overlay applied).
    pub config: Config,
    /// Exchange filters of the traded symbol.
    pub symbol: SymbolConfig,
    /// Start price in ticks.
    pub start_price_ticks: i64,
    /// Number of agents of the population (seats excluded).
    pub n_agents: usize,
    /// Population groups in declaration order.
    pub groups: Vec<GroupInfo>,
    /// Index into `groups` of every population agent, by agent id.
    pub group_of_agent: Vec<usize>,
    /// Agent ids of the seats, in specification order.
    pub seat_ids: Vec<i64>,
    /// Symbols of the reference feeds, in kernel order.
    pub feed_symbols: Vec<String>,
    /// Start of the replayed window in epoch nanoseconds (`None` without a `replay` fundamental).
    pub window_start_ns: Option<i64>,
    /// Number of orders of the initial liquidity.
    pub seeded_orders: usize,
    /// SHA-256 of the sidecar as parsed (`None` without a sidecar).
    pub sidecar_sha256: Option<String>,
    /// Provenance of the replayed perpetual as the simulator records it in its manifest (input files,
    /// counters, `v0_ticks`, `start_gap_ticks`, ...); empty without a `replay` fundamental.
    pub replay_provenance: Map<String, Value>,
    /// Wall seconds spent obtaining the perpetual tape (reading and verifying the zips, or a cache
    /// lookup); 0 without a replayed perpetual.
    pub tape_load_s: f64,
}

impl WorldMeta {
    /// Name of the group of a population agent (`None` for seats and unknown ids).
    pub fn group_name(&self, agent_id: i64) -> Option<&str> {
        let gi = *self.group_of_agent.get(usize::try_from(agent_id).ok()?)?;
        Some(&self.groups[gi].name)
    }
}

/// A kernel ready to run, with its observer and probes.
pub struct Built {
    /// The kernel at `t = 0`.
    pub kernel: Kernel,
    /// The observer installed in the kernel (`None` with [`TapMode::Off`]).
    pub tap: Option<Rc<RefCell<LiveTap>>>,
    /// The cells of the probes, by agent id (`None` with [`ProbeMode::Off`]).
    pub probes: Option<Vec<ProbeHandle>>,
    /// Description of the world.
    pub meta: WorldMeta,
}

// Copied from marketlab-host/src/runner.rs:145-159
fn kernel_profile(p: &marketlab_config::LatencyProfile) -> Result<KProfile> {
    let conv = |d: &marketlab_config::LatencyDist| -> Result<KDist> {
        Ok(match d {
            marketlab_config::LatencyDist::Constant { value_ns } => KDist::Constant(*value_ns),
            marketlab_config::LatencyDist::Uniform { low_ns, high_ns } => KDist::uniform(*low_ns, *high_ns),
            marketlab_config::LatencyDist::Lognormal { median_ns, sigma } => {
                KDist::lognormal(*median_ns as f64, *sigma).map_err(anyhow::Error::msg)?
            }
        })
    };
    Ok(KProfile {
        inbound: conv(&p.inbound)?,
        outbound: conv(&p.outbound)?,
    })
}

// Copied from marketlab-host/src/runner.rs:161-170
/// `sample_distribution` for the shapes an initial-liquidity size can take.
fn sample_dist(d: &marketlab_config::Dist, rng: &mut impl Rng) -> Result<f64> {
    use marketlab_config::Dist;
    Ok(match d {
        Dist::Constant(v) => *v,
        Dist::Uniform { low, high } => low + (high - low) * rng.random::<f64>(),
        Dist::Lognormal { median, sigma } => LogNormal::new(median.ln(), *sigma)?.sample(rng),
        Dist::Empirical { .. } => bail!("empirical distribution is not valid for initial_liquidity"),
    })
}

// Copied from marketlab-host/src/runner.rs:240-250
/// What `load_inputs` produces: everything derived from the configuration file and the replay
/// inputs, before the population exists.
struct Inputs {
    config: Config,
    symbol: SymbolConfig,
    start: StartPrice,
    fees: FeeSchedule,
    replay: Option<Arc<ReplayTape>>,
    /// Replay provenance for the manifest (empty without a replay process).
    replay_extra: Map<String, Value>,
}

// Copied from marketlab-host/src/runner.rs:252-257
/// The built agents with the group and replica each one came from, indexed by agent id.
struct Population {
    agents: Vec<Box<dyn DynAgent>>,
    group_of_agent: Vec<usize>,
    replica_of_agent: Vec<u64>,
}

/// Counterpart of `load_inputs` (marketlab-host/src/runner.rs:261-303). Same calls in the same order,
/// with three differences that do not change the result: the configuration comes from the effective
/// YAML value (paths made absolute) instead of the file, the base tape may come from a cache, and the
/// tape transformation of the specification is applied to the loaded tape.
fn load_inputs(spec: &WorldSpec, deps: &BuildDeps, factory: &dyn AgentFactory) -> Result<(Inputs, f64)> {
    let duration_ns = spec.duration_ns;
    let value = effective_config_value(spec)?;
    let config = parse_config(&value, factory.custom_agent_types(), &spec.base_config)?.with_cli_overrides(
        RunMode::Fast,
        duration_ns,
        spec.seed,
        1.0,
    );
    if let Some(w) = config.initial_liquidity.withdraw_at() {
        if w >= duration_ns {
            bail!("initial_liquidity.withdraw_at ({w} ns) must be below the run duration ({duration_ns} ns)");
        }
    }
    let symbol = config.load_symbol()?;
    let start = start_price(&config, &symbol)?;
    let fees = FeeSchedule::from_bps(config.fees.maker_bps, config.fees.taker_bps).map_err(anyhow::Error::msg)?;

    // replay inputs are verified and loaded before anything is built
    let mut replay_extra: Map<String, Value> = Map::new();
    let mut replay = None;
    let mut tape_load_s = 0.0;
    if let FundamentalConfig::Replay(rc) = &config.fundamental {
        let began = Instant::now();
        let replay_dir: Option<PathBuf> = spec.replay_dir.as_deref().map(|d| resolve_path(spec, d)).transpose()?;
        let base = load_base_tape(
            rc,
            &symbol.tick_size,
            &symbol.step_size,
            duration_ns,
            replay_dir.as_deref(),
            deps.tape_cache.as_deref(),
        )?;
        tape_load_s = began.elapsed().as_secs_f64();
        // called for its checks (V(0) must exist), like the runner does before building anything
        replay_extra = replay_manifest(&base, rc, start.ticks, tape_load_s)?;
        replay = Some(transform_tape(base, rc.window_start_ns(), &spec.tape)?);
    } else if !spec.tape.is_identity() {
        bail!(
            "a tape transformation needs fundamental.process: replay, got {:?}",
            config.fundamental.process()
        );
    }
    Ok((
        Inputs {
            config,
            symbol,
            start,
            fees,
            replay,
            replay_extra,
        },
        tape_load_s,
    ))
}

// Copied from marketlab-host/src/runner.rs:305-325
/// Builds the population: agent ids 0.. in group then replica order.
fn build_population(factory: &mut dyn AgentFactory, resolved: &Resolved, env: &BuildEnv) -> Result<Population> {
    let mut pop = Population {
        agents: Vec::new(),
        group_of_agent: Vec::new(),
        replica_of_agent: Vec::new(),
    };
    for (gi, g) in resolved.groups.iter().enumerate() {
        for replica in 0..g.count as u64 {
            let id = pop.agents.len() as i64;
            pop.agents.push(
                factory
                    .build(g, replica, id, env)
                    .with_context(|| format!("building agent {id} of group {:?}", g.name))?,
            );
            pop.group_of_agent.push(gi);
            pop.replica_of_agent.push(replica);
        }
    }
    Ok(pop)
}

// Copied from marketlab-host/src/runner.rs:327-362
/// Creates the exchange with the per-agent fee overrides and the initial-liquidity account.
fn build_exchange(
    inputs: &Inputs,
    resolved: &Resolved,
    group_of_agent: &[usize],
    symbol_name: &Arc<str>,
) -> Result<SimulatedExchange> {
    let (config, symbol) = (&inputs.config, &inputs.symbol);
    let mut agent_fees = HashMap::new();
    for (id, &gi) in group_of_agent.iter().enumerate() {
        if let Some(f) = resolved.groups[gi].fees {
            agent_fees.insert(
                id as i64,
                FeeSchedule::new(f.maker_rate_e8, f.taker_rate_e8).map_err(anyhow::Error::msg)?,
            );
        }
    }
    let stp_default = StpMode::from_name(config.exchange.stp_default.as_str()).context("unknown stp mode")?;
    let params = SymbolParams {
        symbol: symbol_name.clone(),
        base_asset: Arc::from(symbol.base_asset.as_str()),
        quote_asset: Arc::from(symbol.quote_asset.as_str()),
        base_units_per_lot: resolved.base_units_per_lot,
        quote_units_per_notional: resolved.quote_units_per_notional,
        min_notional_native: resolved.min_notional_ticks,
    };
    let mut exchange = SimulatedExchange::new(params, inputs.fees, agent_fees, stp_default);
    exchange
        .open_account(
            INITIAL_LIQUIDITY_AGENT_ID,
            INITIAL_LIQUIDITY_BALANCE_UNITS,
            INITIAL_LIQUIDITY_BALANCE_UNITS,
        )
        .map_err(anyhow::Error::msg)?;
    Ok(exchange)
}

// Copied from marketlab-host/src/runner.rs:364-404
/// Places the initial liquidity straight against the exchange at t = 0 (no kernel, no log events)
/// and returns the manifest record of the seeded orders.
fn seed_initial_liquidity(
    exchange: &mut SimulatedExchange,
    resolved: &Resolved,
    seed: u64,
    start_ticks: i64,
    symbol_name: &Arc<str>,
) -> Result<Vec<Value>> {
    let mut seeded: Vec<Value> = Vec::new();
    let liq = &resolved.liquidity;
    let mut rng = initial_liquidity_rng(seed);
    for level in 1..=liq.levels_per_side {
        let off = level * liq.spacing_ticks;
        for (side, price) in [(Side::Buy, start_ticks - off), (Side::Sell, start_ticks + off)] {
            let draw = sample_dist(&liq.qty_per_level_lots, &mut rng)?;
            let qty = (draw as i64).max(1);
            let order_id = exchange.next_order_id();
            let order = Order {
                order_id,
                client_order_id: Arc::from(format!("seed-{}-{}", side.as_str(), level)),
                agent_id: INITIAL_LIQUIDITY_AGENT_ID,
                symbol: symbol_name.clone(),
                side,
                otype: OrderType::Limit,
                quantity: qty,
                created_ns: 0,
                price: Some(price),
                stop_price: None,
                time_in_force: Some(TimeInForce::Gtc),
                post_only: false,
                stp_mode: StpMode::default(),
                accepted_ns: None,
                replaces_order_id: None,
            };
            let _ = exchange.submit(order, 0);
            seeded.push(json!({"order_id": order_id, "side": side.as_str(), "price_ticks": price, "qty_lots": qty}));
        }
    }
    Ok(seeded)
}

// Copied from marketlab-host/src/runner.rs:406-442
/// The reference feeds of the run (pure: computed before the run directory exists). Built from the
/// replay tape when there is one, otherwise by the factory.
fn build_reference_feeds(
    factory: &mut dyn AgentFactory,
    env: &BuildEnv,
    resolved: &Resolved,
    config: &Config,
    replay: Option<&Arc<ReplayTape>>,
) -> Result<Vec<ReferenceFeed>> {
    let mut feed_symbols: Vec<String> = Vec::new();
    for g in &resolved.groups {
        if let Some(s) = &g.reference_feed_symbol {
            if !feed_symbols.contains(s) {
                feed_symbols.push(s.clone());
            }
        }
    }
    Ok(if feed_symbols.is_empty() {
        Vec::new()
    } else if let (Some(tape), FundamentalConfig::Replay(rc)) = (replay, &config.fundamental) {
        let ws = rc.window_start_ns();
        let t: Arc<[i64]> = tape.t_ns.iter().map(|x| x - ws).collect();
        let sign: Arc<[i8]> = tape.last_sign.clone();
        feed_symbols
            .iter()
            .map(|s| ReferenceFeed::new(Arc::from(s.as_str()), t.clone(), tape.price_ticks.clone(), sign.clone()))
            .collect()
    } else {
        let f = factory.reference_feeds(env)?;
        for sym in &feed_symbols {
            if !f.iter().any(|x| x.symbol.as_ref() == sym.as_str()) {
                bail!("a group needs the reference feed {sym:?} (reference_tape / v_conditioning) but none is available for fundamental.process {:?}", config.fundamental.process());
            }
        }
        f
    })
}

/// Counterpart of `open_kernel` (marketlab-host/src/runner.rs:452-517): the hosting loop and the
/// scheduling of the withdrawal are copied literally; the log sink and the observer are the world's
/// own, and the seats are hosted between the population and the withdrawal.
#[allow(clippy::too_many_arguments)]
fn open_kernel(
    spec: &WorldSpec,
    sink: LogSink,
    tap: Option<&Rc<RefCell<LiveTap>>>,
    exchange: SimulatedExchange,
    feeds: &[ReferenceFeed],
    resolved: &Resolved,
    inputs: &Inputs,
    pop: Population,
    factory: &dyn AgentFactory,
) -> Result<(Kernel, Vec<i64>)> {
    let seed = spec.seed;
    let config = &inputs.config;
    let mut kernel = Kernel::new(exchange, EventLog::new(sink));
    for f in feeds {
        kernel.add_reference_feed(f.clone());
    }
    if let Some(tap) = tap {
        kernel.set_tap(tap.clone() as Rc<RefCell<dyn ExchangeTap>>);
    }
    let n_agents = pop.agents.len();

    // Copied from marketlab-host/src/runner.rs:480-500
    for (id, logic) in pop.agents.into_iter().enumerate() {
        let g = &resolved.groups[pop.group_of_agent[id]];
        let replica = pop.replica_of_agent[id];
        let profile = config.latency.resolve(&g.latency).context("unknown latency profile")?;
        let profile = kernel_profile(profile)?;
        let sampler = Sampler::random(profile.clone(), stream_rng(seed, &g.name, replica, "latency"));
        let mut cfg = HostConfig::new(sampler);
        let has_feed = g.reference_feed_symbol.is_some() || factory.extra_reference_feed(g).is_some();
        if has_feed {
            cfg.ref_sampler = Some(Sampler::random(
                profile,
                stream_rng(seed, &g.name, replica, "reference_feed"),
            ));
        }
        cfg.quote = g.quote_balance_units;
        cfg.base = g.base_balance_units;
        cfg.l1_min_interval_ns = g.l1_min_interval_ns;
        cfg.l1_price_changes_only = g.l1_price_changes_only;
        cfg.ordered_market_data = g.ordered_market_data;
        kernel.host(id as i64, Agent::Dyn(logic), cfg)?;
    }

    let seat_ids = host_seats(&mut kernel, &spec.seats, n_agents as i64, seed)?;

    // Copied from marketlab-host/src/runner.rs:501-515
    if let Some(w) = resolved.liquidity.withdraw_at_ns {
        let resting = resolved
            .groups
            .iter()
            .zip(0i64..)
            .scan(0i64, |first, (g, _)| {
                let id = *first;
                *first += g.count;
                Some((g, id))
            })
            .find(|(g, _)| g.kind == AgentKind::RestingPopulation)
            .map(|(_, id)| id)
            .context("initial_liquidity.withdraw_at needs a RestingPopulation group")?;
        kernel.schedule_initial_liquidity_withdrawal(w, INITIAL_LIQUIDITY_AGENT_ID, resting)?;
    }
    Ok((kernel, seat_ids))
}

/// The agent factory of a world and what the build keeps from its construction.
struct WorldFactory {
    factory: Box<dyn AgentFactory>,
    /// The cells of the probes, filled while the population is built (`None` without probes).
    board: Option<ProbeBoard>,
    sidecar_sha256: Option<String>,
}

/// The factory of a world: the built-in agent types and those of its model, the behaviours of the model
/// applied through the sidecar when there is one, and the probes as the outermost decorator.
fn make_factory(spec: &WorldSpec) -> Result<WorldFactory> {
    let model = crate::model::get(spec.model)?;
    let mut agents = AgentRegistry::new();
    let mut behaviours = ExtRegistry::new();
    model.register(&mut agents, &mut behaviours)?;
    let mut factory = factory_with(agents);
    let mut sidecar_sha256 = None;
    if spec.base_sidecar.is_none() {
        if let Some(id) = spec.overrides.values.keys().find(|id| {
            model
                .param(id)
                .is_some_and(|d| matches!(d.target, crate::params::Target::Sidecar | crate::params::Target::Both))
        }) {
            bail!("parameter {id} patches the behaviour sidecar, and this world has none");
        }
    }
    if let Some(sidecar) = &spec.base_sidecar {
        let mut ext = load_sidecar(&resolve_path(spec, sidecar)?)?;
        patch_sidecar(spec, &mut ext)?;
        sidecar_sha256 = Some(ext.sha256.clone());
        factory = Box::new(ExtFactory::new(factory, ext, behaviours)?);
    }
    let mut board = None;
    if spec.probe == ProbeMode::On {
        let probes = ProbeFactory::new(factory);
        board = Some(probes.board());
        factory = Box::new(probes);
    }
    Ok(WorldFactory {
        factory,
        board,
        sidecar_sha256,
    })
}

/// Builds the kernel of `spec`, ready to run from `t = 0`.
///
/// # Errors
/// Fails if the configuration, the sidecar or their inputs are invalid, an agent cannot be built, or
/// the specification itself is inconsistent (non-positive duration, a tape transformation without a
/// replayed perpetual, a malformed seat).
pub fn build(spec: &WorldSpec, deps: &BuildDeps) -> Result<Built> {
    if spec.duration_ns <= 0 {
        bail!("duration_ns must be positive, got {}", spec.duration_ns);
    }
    let seed = spec.seed;
    let WorldFactory {
        mut factory,
        board,
        sidecar_sha256,
    } = make_factory(spec)?;
    let factory: &mut dyn AgentFactory = factory.as_mut();

    // Sequence of marketlab-host/src/runner.rs:755-784 (`run_simulation`).
    // inputs, shared process and population
    let (inputs, tape_load_s) = load_inputs(spec, deps, factory)?;
    let (config, symbol) = (&inputs.config, &inputs.symbol);
    let start_ticks = inputs.start.ticks;
    let resolved = resolve(config, symbol, start_ticks)?;
    let symbol_name: Arc<str> = Arc::from(symbol.symbol.as_str());
    let mut env = BuildEnv {
        seed,
        start_price_ticks: start_ticks,
        duration_ns: spec.duration_ns,
        symbol,
        symbol_name: symbol_name.clone(),
        config,
        resolved: &resolved,
        fundamental: None,
        replay: inputs.replay.clone(),
    };
    env.fundamental = factory.shared_process(&env)?;
    let pop = build_population(factory, &resolved, &env)?;
    let n_agents = pop.agents.len();

    // exchange, initial liquidity and feeds
    let mut exchange = build_exchange(&inputs, &resolved, &pop.group_of_agent, &symbol_name)?;
    let seeded = seed_initial_liquidity(&mut exchange, &resolved, seed, start_ticks, &symbol_name)?;
    let feeds = build_reference_feeds(factory, &env, &resolved, config, inputs.replay.as_ref())?;

    // kernel, observer, agents and seats
    let sink = match deps.log {
        LogMode::HashOnly => LogSink::HashOnly,
        LogMode::Memory => LogSink::Memory,
    };
    let tap = match deps.tap {
        TapMode::Off => None,
        mode => Some(Rc::new(RefCell::new(LiveTap::new(
            mode == TapMode::Full,
            n_agents as i64,
            feeds.clone(),
        )))),
    };
    let group_of_agent = pop.group_of_agent.clone();
    let (kernel, seat_ids) = open_kernel(
        spec,
        sink,
        tap.as_ref(),
        exchange,
        &feeds,
        &resolved,
        &inputs,
        pop,
        factory,
    )?;

    let probes = board.map(|b| b.handles());
    if let Some(p) = &probes {
        if p.len() != n_agents {
            bail!("{} probes were built for {n_agents} agents", p.len());
        }
    }
    let mut groups = Vec::with_capacity(resolved.groups.len());
    let mut first_agent = 0i64;
    for g in &resolved.groups {
        groups.push(GroupInfo {
            name: g.name.clone(),
            type_name: g.type_name.clone(),
            first_agent,
            count: g.count,
            latency: g.latency.clone(),
        });
        first_agent += g.count;
    }
    let window_start_ns = match &config.fundamental {
        FundamentalConfig::Replay(rc) => Some(rc.window_start_ns()),
        _ => None,
    };
    drop(env);
    let Inputs {
        config,
        symbol,
        start,
        replay_extra,
        ..
    } = inputs;
    let meta = WorldMeta {
        spec: spec.clone(),
        config,
        symbol,
        start_price_ticks: start.ticks,
        n_agents,
        groups,
        group_of_agent,
        seat_ids,
        feed_symbols: feeds.iter().map(|f| f.symbol.to_string()).collect(),
        window_start_ns,
        seeded_orders: seeded.len(),
        sidecar_sha256,
        replay_provenance: replay_extra,
        tape_load_s,
    };
    Ok(Built {
        kernel,
        tap,
        probes,
        meta,
    })
}
