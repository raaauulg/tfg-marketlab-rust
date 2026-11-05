//! `run_simulation`: builds a simulation from a configuration, runs it and writes the run
//! directory.
//!
//! A run goes through these phases, each a function of this module:
//!
//! 1. `load_inputs`: configuration, symbol filters, start price, fees and the replay tape (all
//!    verified before anything is written).
//! 2. `build_population`: one agent per `(group, replica)`, agent ids in group then replica order.
//! 3. `build_exchange` and `seed_initial_liquidity`: the exchange with its accounts, and the
//!    resting orders placed at t = 0 straight against it (no kernel, no log events).
//! 4. `build_reference_feeds`: the perpetual reference feeds some groups consume.
//! 5. `open_kernel` and `open_writers`: run directory, kernel with its hosted agents, observer
//!    and incremental writers.
//! 6. `run_and_sample`: the one-second sampling loop (optionally paced to the wall clock).
//! 7. `write_outputs`: closes the writers and writes samples, final balances and the economic
//!    hash.
//! 8. `build_manifest`: assembles `manifest.json`, which is written last.
//!
//! The phases only borrow from each other through plain parameters; the sequence is in
//! `run_simulation`.

use crate::aggtrades::{load_replay_tape, replay_manifest, ReplayTape};
use crate::economic_hash::compute_economic_hash;
use crate::factory::{AgentFactory, BuildEnv};
use crate::json_compat;
use crate::outputs::*;
use crate::tap::RunTap;
use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use marketlab_config::{
    dump_manifest_config, resolve, start_price, AgentKind, Config, FundamentalConfig, Resolved, ResolvedParams,
    RunMode, StartPrice, SymbolConfig,
};
use marketlab_core::exchange::{FeeSchedule, SimulatedExchange, SymbolParams};
use marketlab_core::kernel::{
    Agent, DynAgent, EventLog, ExchangeTap, HostConfig, Kernel, LatencyDist as KDist, LatencyProfile as KProfile,
    LogSink, ReferenceFeed, Sampler,
};
use marketlab_core::rng::{initial_liquidity_rng, stream_rng};
use marketlab_core::types::{Order, OrderType, Side, StpMode, TimeInForce};
use rand::Rng;
use rand_distr::{Distribution, LogNormal};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Agent id of the pseudo-agent that owns the initial liquidity.
pub const INITIAL_LIQUIDITY_AGENT_ID: i64 = -1_000;
/// Key under which the initial-liquidity owner appears in per-group manifest tables.
pub const INITIAL_LIQUIDITY_KEY: &str = "_initial_liquidity";
const INITIAL_LIQUIDITY_BALANCE_UNITS: i64 = 10_000_000_000_000_000;
const BUCKET_NS: i64 = 1_000_000_000;

/// Options of one run.
#[derive(Clone, Debug)]
pub struct RunOptions {
    /// Path of the simulation YAML.
    pub config: PathBuf,
    /// `fast` runs as quickly as possible; `realtime` paces the sampling loop to the wall clock.
    pub mode: RunMode,
    /// Simulated duration, in nanoseconds.
    pub duration_ns: i64,
    /// Global seed (authoritative over the one in the configuration).
    pub seed: u64,
    /// Parent directory; the run creates a fresh sub-directory in it.
    pub out_dir: PathBuf,
    /// Pacing factor of `realtime` mode (1.0 = simulated time equals wall time).
    pub speed: f64,
    /// Also write `l1_changes.parquet` (one row per change of the best bid/ask and their sizes).
    pub l1_change_log: bool,
    /// Also write `depth_samples.parquet` (book depth once per simulated second).
    pub depth_samples: bool,
    /// Depth cut for `depth_samples`, in ticks from each best price.
    pub depth_samples_max_ticks: i64,
    /// Directory with the replay zips; overrides `$MARKETLAB_REPLAY_DIR` (and its default) when set.
    pub replay_dir: Option<PathBuf>,
    /// What happens to the event log (default: the parquet chunks).
    pub event_log: EventLogMode,
}

/// What a run does with its event log.
///
/// `Parquet` (the default) writes `events-NNNNN.parquet` chunks; `HashOnly` keeps `event_count`
/// and `log_hash` but writes no chunks; `None` only counts events (no serialisation, `log_hash` is
/// `null`). The non-default modes add `"event_log": "hash-only" | "none"` to the manifest.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum EventLogMode {
    /// Write the parquet chunks and the hash.
    #[default]
    Parquet,
    /// Hash the log but write no chunks.
    HashOnly,
    /// Only count events.
    None,
}

impl EventLogMode {
    /// The name used on the command line and in the manifest.
    pub fn as_str(self) -> &'static str {
        match self {
            EventLogMode::Parquet => "parquet",
            EventLogMode::HashOnly => "hash-only",
            EventLogMode::None => "none",
        }
    }
}

fn iso_now() -> String {
    let now: DateTime<Utc> = Utc::now();
    let micros = now.timestamp_subsec_micros();
    if micros == 0 {
        format!("{}+00:00", now.format("%Y-%m-%dT%H:%M:%S"))
    } else {
        format!("{}.{:06}+00:00", now.format("%Y-%m-%dT%H:%M:%S"), micros)
    }
}

fn fresh_run_dir(out_dir: &Path, seed: u64) -> Result<PathBuf> {
    std::fs::create_dir_all(out_dir)?;
    let stamp = Utc::now().format("%Y%m%dT%H%M%S%6f").to_string();
    let suffix: u32 = rand::rng().random();
    let dir = out_dir.join(format!("{stamp}-{seed}-{suffix:08x}"));
    std::fs::create_dir(&dir).with_context(|| format!("create {}", dir.display()))?;
    Ok(dir)
}

/// Git revision the binary was built from (recorded at build time; `unknown` outside a repository).
fn git_commit() -> &'static str {
    env!("MARKETLAB_GIT_COMMIT")
}

/// Whether tracked files differed from the revision at build time (`null` when unknown).
fn git_dirty() -> Option<bool> {
    match env!("MARKETLAB_GIT_DIRTY") {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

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

fn per_asset(ledger: &[(Arc<str>, i64)], symbol: &SymbolConfig) -> Value {
    let get = |a: &str| ledger.iter().find(|(n, _)| &**n == a).map_or(0, |(_, v)| *v);
    json!({ symbol.base_asset.clone(): get(&symbol.base_asset), symbol.quote_asset.clone(): get(&symbol.quote_asset) })
}

fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let tmp = dir.join(format!(".{name}.tmp"));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, dir.join(name))?;
    Ok(())
}

fn libc_version() -> Value {
    // glibc version of the C library the binary is linked against, from `ldd --version`'s first line
    let out = std::process::Command::new("ldd").arg("--version").output().ok();
    let text = out
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let first = text.lines().next().unwrap_or("");
    if first.contains("GLIBC") || first.contains("GNU libc") {
        if let Some(v) = first.split_whitespace().last() {
            return json!(["glibc", v]);
        }
    }
    Value::Null
}

fn cpu_flags() -> Value {
    let text = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    for line in text.lines() {
        if line.starts_with("flags") {
            let flags: Vec<&str> = line.split_once(':').map_or("", |x| x.1).split_whitespace().collect();
            return json!({"avx2": flags.contains(&"avx2"), "fma": flags.contains(&"fma")});
        }
    }
    json!({"avx2": null, "fma": null})
}

fn platform_info() -> Value {
    let digest = std::env::var("MARKETLAB_IMAGE_DIGEST").ok().filter(|s| !s.is_empty());
    json!({
        "implementation": "marketlab-rs",
        "rustc": env!("MARKETLAB_RUSTC_VERSION"),
        "python_version": null,
        "python_implementation": null,
        "machine": std::env::consts::ARCH,
        "system": if std::env::consts::OS == "linux" { "Linux" } else { std::env::consts::OS },
        "libc": libc_version(),
        "cpu_flags": cpu_flags(),
        "container_image_digest": digest,
    })
}

fn package_versions() -> Value {
    json!({
        "marketlab-host": env!("CARGO_PKG_VERSION"),
        "marketlab-core": marketlab_core::version(),
        "arrow": "56",
        "parquet": "56",
    })
}

struct Sampled {
    rows: Vec<SampleRow>,
    violations: String,
    speed_factor: f64,
}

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

/// The built agents with the group and replica each one came from, indexed by agent id.
struct Population {
    agents: Vec<Box<dyn DynAgent>>,
    group_of_agent: Vec<usize>,
    replica_of_agent: Vec<u64>,
}

/// Loads the configuration (with the command-line overrides applied), the symbol filters, the
/// start price, the fee schedule and, for `replay` fundamentals, the verified price tape.
fn load_inputs(opts: &RunOptions, factory: &dyn AgentFactory, t0: Instant) -> Result<Inputs> {
    let duration_ns = opts.duration_ns;
    let config = Config::from_yaml_with(&opts.config, factory.custom_agent_types())?.with_cli_overrides(
        opts.mode,
        duration_ns,
        opts.seed,
        opts.speed,
    );
    if let Some(w) = config.initial_liquidity.withdraw_at() {
        if w >= duration_ns {
            bail!("initial_liquidity.withdraw_at ({w} ns) must be below the run duration ({duration_ns} ns)");
        }
    }
    let symbol = config.load_symbol()?;
    let start = start_price(&config, &symbol)?;
    let fees = FeeSchedule::from_bps(config.fees.maker_bps, config.fees.taker_bps).map_err(anyhow::Error::msg)?;
    marketlab_core::prof::wall("config_loaded", t0.elapsed().as_secs_f64());

    // replay inputs are verified and loaded before anything is written
    let mut replay_extra: Map<String, Value> = Map::new();
    let mut replay = None;
    if let FundamentalConfig::Replay(rc) = &config.fundamental {
        let began = Instant::now();
        let tape = load_replay_tape(
            rc,
            &symbol.tick_size,
            &symbol.step_size,
            duration_ns,
            opts.replay_dir.as_deref(),
        )?;
        let wall = began.elapsed().as_secs_f64();
        replay_extra = replay_manifest(&tape, rc, start.ticks, wall)?;
        replay = Some(Arc::new(tape));
    }
    Ok(Inputs {
        config,
        symbol,
        start,
        fees,
        replay,
        replay_extra,
    })
}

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

/// The exchange as seeded at t = 0 and the reference feeds that will be replayed into the kernel.
struct World {
    exchange: SimulatedExchange,
    feeds: Vec<ReferenceFeed>,
}

/// Creates the kernel over the exchange, installs the observer, hosts every agent with its latency
/// samplers and schedules the initial-liquidity withdrawal when configured.
fn open_kernel(
    run_dir: &Path,
    opts: &RunOptions,
    world: World,
    resolved: &Resolved,
    inputs: &Inputs,
    pop: Population,
    factory: &dyn AgentFactory,
) -> Result<(Kernel, Rc<RefCell<RunTap>>)> {
    let seed = opts.seed;
    let config = &inputs.config;
    let sink = match opts.event_log {
        EventLogMode::Parquet => LogSink::Parquet(run_dir.to_path_buf()),
        EventLogMode::HashOnly => LogSink::HashOnly,
        EventLogMode::None => LogSink::CountOnly,
    };
    let World { exchange, feeds } = world;
    let mut kernel = Kernel::new(exchange, EventLog::new(sink));
    for f in &feeds {
        kernel.add_reference_feed(f.clone());
    }
    let count_rejections = resolved
        .groups
        .iter()
        .any(|g| matches!(&g.params, ResolvedParams::MarketMaker(m) if m.maker_only));
    let tap = Rc::new(RefCell::new(RunTap::new(count_rejections)));
    kernel.set_tap(tap.clone() as Rc<RefCell<dyn ExchangeTap>>);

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
    Ok((kernel, tap))
}

/// The incremental writers of a run.
struct Writers {
    tape: TapeWriter,
    depth: Option<DepthWriter>,
}

/// Creates the trade-tape writer and the optional depth and L1 writers (the L1 writer lives in
/// the observer, which also records the book as seeded at t = 0).
fn open_writers(opts: &RunOptions, run_dir: &Path, kernel: &Kernel, tap: &Rc<RefCell<RunTap>>) -> Result<Writers> {
    let tape = TapeWriter::create(run_dir)?;
    let depth = if opts.depth_samples {
        Some(DepthWriter::create(run_dir, opts.depth_samples_max_ticks)?)
    } else {
        None
    };
    if opts.l1_change_log {
        let mut t = tap.borrow_mut();
        t.l1 = Some(L1Writer::create(run_dir)?);
        t.observe_l1(0, kernel.exchange()); // the initial liquidity seeding
    }
    Ok(Writers { tape, depth })
}

/// Rows that [`write_outputs`] reports back to the manifest.
struct WrittenOutputs {
    economic_hash: String,
    l1_entry: Option<Value>,
    depth_entry: Option<Value>,
}

/// Where and for whom [`write_outputs`] writes.
#[derive(Clone, Copy)]
struct OutputTarget<'a> {
    run_dir: &'a Path,
    symbol: &'a SymbolConfig,
    /// Agent ids whose final balances are reported (the initial-liquidity owner and every agent).
    tracked: &'a [i64],
    /// Start of the run, for the profiling marks.
    t0: Instant,
}

/// Closes the writers and writes market samples, the balance-violation log, final balances and the
/// economic hash.
fn write_outputs(
    target: &OutputTarget,
    kernel: &Kernel,
    tap: &Rc<RefCell<RunTap>>,
    writers: &mut Writers,
    sampled: &Sampled,
) -> Result<WrittenOutputs> {
    let OutputTarget {
        run_dir,
        symbol,
        tracked,
        t0,
    } = *target;
    writers.tape.close()?;
    let l1_entry = match tap.borrow_mut().l1.as_mut() {
        Some(l) => {
            let bytes = l.close()?;
            Some(json!({"rows": l.rows, "bytes": bytes}))
        }
        None => None,
    };
    let depth_entry = match writers.depth.as_mut() {
        Some(d) => {
            let bytes = d.close()?;
            Some(json!({"rows": d.rows, "bytes": bytes, "max_ticks": d.max_ticks}))
        }
        None => None,
    };
    write_market_samples(run_dir, &sampled.rows)?;
    write_atomic(run_dir, "balance_violations.jsonl", sampled.violations.as_bytes())?;

    // final balances: sorted agent ids x sorted assets
    let mut assets = vec![symbol.base_asset.clone(), symbol.quote_asset.clone()];
    assets.sort();
    assets.dedup();
    let mut balances = Vec::new();
    for &a in tracked {
        for asset in &assets {
            let acc = kernel.exchange().accounts();
            balances.push((
                a,
                Arc::<str>::from(asset.as_str()),
                acc.peek_free(a, asset),
                acc.peek_locked(a, asset),
            ));
        }
    }
    write_final_balances(run_dir, &balances)?;
    marketlab_core::prof::wall("before_econ", t0.elapsed().as_secs_f64());
    let economic_hash = compute_economic_hash(run_dir)?;
    marketlab_core::prof::wall("after_econ", t0.elapsed().as_secs_f64());
    Ok(WrittenOutputs {
        economic_hash,
        l1_entry,
        depth_entry,
    })
}

/// Signed fees and rejection counts per group, as manifest values.
fn group_accounting(
    tap: &RunTap,
    resolved: &Resolved,
    group_of_agent: &[usize],
    symbol: &SymbolConfig,
) -> (BTreeMap<String, BTreeMap<String, i64>>, Value) {
    let zero = || -> BTreeMap<String, i64> {
        [(symbol.base_asset.clone(), 0), (symbol.quote_asset.clone(), 0)]
            .into_iter()
            .collect()
    };
    let mut totals: BTreeMap<String, BTreeMap<String, i64>> =
        resolved.groups.iter().map(|g| (g.name.clone(), zero())).collect();
    totals.insert(INITIAL_LIQUIDITY_KEY.into(), zero());
    let name_of = |agent: i64| -> Option<String> {
        if agent == INITIAL_LIQUIDITY_AGENT_ID {
            Some(INITIAL_LIQUIDITY_KEY.to_string())
        } else {
            group_of_agent
                .get(usize::try_from(agent).ok()?)
                .map(|&gi| resolved.groups[gi].name.clone())
        }
    };
    for ((agent, asset), fee) in &tap.fees_by_agent {
        if let Some(n) = name_of(*agent) {
            *totals.get_mut(&n).unwrap().entry(asset.clone()).or_insert(0) += fee;
        }
    }
    let rejections: Value = match &tap.rejections {
        None => json!({}),
        Some(rej) => {
            let mut out: BTreeMap<String, BTreeMap<String, u64>> = BTreeMap::new();
            for ((agent, reason), n) in rej {
                if let Some(name) = name_of(*agent) {
                    *out.entry(name).or_default().entry(reason.clone()).or_insert(0) += n;
                }
            }
            json!(out)
        }
    };
    (totals, rejections)
}

/// Everything [`build_manifest`] needs besides the kernel and the observer.
struct ManifestInputs<'a> {
    opts: &'a RunOptions,
    inputs: &'a Inputs,
    resolved: &'a Resolved,
    group_of_agent: &'a [usize],
    n_agents: usize,
    started_at: String,
    economic_hash: String,
    seeded: Vec<Value>,
    speed_factor: f64,
}

/// The common keys of `manifest.json` (factory extras and optional-output entries are merged by
/// the caller). Finishes the event log, so it must run after the last event.
fn build_manifest(m: ManifestInputs, kernel: &mut Kernel, tap: &Rc<RefCell<RunTap>>) -> Result<Map<String, Value>> {
    let (opts, inputs, resolved) = (m.opts, m.inputs, m.resolved);
    let (config, symbol) = (&inputs.config, &inputs.symbol);
    let summary = kernel.log_mut().finish().map_err(anyhow::Error::msg)?;
    let ex = kernel.exchange();

    // fees by group (signed, from the tape rows) and rejections
    let (totals, rejections) = group_accounting(&tap.borrow(), resolved, m.group_of_agent, symbol);
    let withdrawal = match kernel.withdrawal() {
        Some(w) => json!({
            "at_ns": w.at_ns, "orders_cancelled": w.orders_cancelled, "lots_cancelled": w.lots_cancelled,
            "i5_lots_at_best_bid": w.resting_lots_at_best_bid, "i5_lots_at_best_ask": w.resting_lots_at_best_ask,
        }),
        None => Value::Null,
    };

    let mut manifest = Map::new();
    let mut put = |k: &str, v: Value| {
        manifest.insert(k.to_string(), v);
    };
    put("started_at", json!(m.started_at));
    put("finished_at", json!(iso_now()));
    put("config", dump_manifest_config(config));
    put("economic_hash", json!(m.economic_hash));
    put("seed", json!(opts.seed));
    put("git_commit", json!(git_commit()));
    put("git_dirty", json!(git_dirty()));
    put("package_versions", package_versions());
    put("platform", platform_info());
    put("implementation", json!("marketlab-rs"));
    put("symbol", json!(symbol.symbol));
    put("symbol_config", symbol.dump());
    put("start_price_ticks", json!(inputs.start.ticks));
    put("start_price_provenance", inputs.start.manifest_value());
    put("mode", json!(opts.mode.as_str()));
    put("duration_ns", json!(opts.duration_ns));
    put("speed_factor", json!(m.speed_factor));
    put("agent_count", json!(m.n_agents));
    put("initial_liquidity_orders", Value::Array(m.seeded));
    put("initial_liquidity_withdrawal", withdrawal);
    put(
        "fee_ledger",
        json!({"final": per_asset(ex.fee_ledger(), symbol), "min": per_asset(ex.fee_ledger_min(), symbol)}),
    );
    put("fees_by_group", json!(totals));
    put("rejections_by_group", rejections);
    put("event_count", json!(summary.event_count));
    put(
        "log_hash",
        if kernel.log().hashes() {
            json!(summary.log_hash)
        } else {
            Value::Null
        },
    );
    put("chunk_files", json!(summary.chunk_files));
    if opts.event_log != EventLogMode::Parquet {
        put("event_log", json!(opts.event_log.as_str()));
    }
    Ok(manifest)
}

/// Runs one simulation end to end and returns the run directory.
///
/// `factory` builds the population (see [`crate::factory_with`] and [`crate::ExtFactory`]). The
/// run directory is created under `opts.out_dir` once the configuration, the replay inputs and the
/// population have been built successfully; if the run itself fails the partial output writers
/// are aborted and no `manifest.json` is written.
///
/// # Errors
/// Fails if the configuration or its inputs are invalid, an agent cannot be built, an output
/// cannot be written, or the exchange observer reports an inconsistency.
pub fn run_simulation(opts: &RunOptions, factory: &mut dyn AgentFactory) -> Result<PathBuf> {
    let pt0 = Instant::now();
    let seed = opts.seed;

    // inputs, shared process and population
    let inputs = load_inputs(opts, factory, pt0)?;
    let (config, symbol) = (&inputs.config, &inputs.symbol);
    let start_ticks = inputs.start.ticks;
    let resolved = resolve(config, symbol, start_ticks)?;
    let symbol_name: Arc<str> = Arc::from(symbol.symbol.as_str());
    let mut env = BuildEnv {
        seed,
        start_price_ticks: start_ticks,
        duration_ns: opts.duration_ns,
        symbol,
        symbol_name: symbol_name.clone(),
        config,
        resolved: &resolved,
        fundamental: None,
        replay: inputs.replay.clone(),
    };
    env.fundamental = factory.shared_process(&env)?;
    marketlab_core::prof::wall("replay_and_shared_process", pt0.elapsed().as_secs_f64());
    let pop = build_population(factory, &resolved, &env)?;
    let n_agents = pop.agents.len();
    marketlab_core::prof::wall("agents_built", pt0.elapsed().as_secs_f64());

    // exchange, initial liquidity and feeds
    let mut exchange = build_exchange(&inputs, &resolved, &pop.group_of_agent, &symbol_name)?;
    let seeded = seed_initial_liquidity(&mut exchange, &resolved, seed, start_ticks, &symbol_name)?;
    if opts.depth_samples && opts.depth_samples_max_ticks < 0 {
        bail!("depth_samples_max_ticks must be >= 0");
    }
    let feeds = build_reference_feeds(factory, &env, &resolved, config, inputs.replay.as_ref())?;

    // run directory, kernel and writers
    let run_dir = fresh_run_dir(&opts.out_dir, seed)?;
    let started_at = iso_now();
    let group_of_agent = pop.group_of_agent.clone();
    let (mut kernel, tap) = open_kernel(
        &run_dir,
        opts,
        World { exchange, feeds },
        &resolved,
        &inputs,
        pop,
        factory,
    )?;
    let tracked: Vec<i64> = std::iter::once(INITIAL_LIQUIDITY_AGENT_ID)
        .chain(0..n_agents as i64)
        .collect();
    let mut writers = open_writers(opts, &run_dir, &kernel, &tap)?;

    // run
    marketlab_core::prof::wall("setup_end", pt0.elapsed().as_secs_f64());
    let result = run_and_sample(
        opts,
        &mut kernel,
        &tap,
        &mut writers.tape,
        writers.depth.as_mut(),
        symbol,
        &tracked,
    );
    let sampled = match result {
        Ok(s) => s,
        Err(e) => {
            writers.tape.abort();
            if let Some(d) = writers.depth.as_mut() {
                d.abort();
            }
            if let Some(l) = tap.borrow_mut().l1.as_mut() {
                l.abort();
            }
            return Err(e);
        }
    };
    marketlab_core::prof::wall("run_end", pt0.elapsed().as_secs_f64());

    // outputs and manifest
    let target = OutputTarget {
        run_dir: &run_dir,
        symbol,
        tracked: &tracked,
        t0: pt0,
    };
    let written = write_outputs(&target, &kernel, &tap, &mut writers, &sampled)?;
    let mut manifest = build_manifest(
        ManifestInputs {
            opts,
            inputs: &inputs,
            resolved: &resolved,
            group_of_agent: &group_of_agent,
            n_agents,
            started_at,
            economic_hash: written.economic_hash,
            seeded,
            speed_factor: sampled.speed_factor,
        },
        &mut kernel,
        &tap,
    )?;
    // process-specific extras from the factory, then replay provenance, then optional outputs
    let extra = factory.manifest_extra(&kernel, &env)?;
    factory.write_extra_outputs(&run_dir, &kernel, &env)?;
    for (k, v) in extra {
        manifest.insert(k, v);
    }
    for (k, v) in inputs.replay_extra.clone() {
        manifest.insert(k, v);
    }
    if let Some(v) = written.l1_entry {
        manifest.insert("l1_change_log".into(), v);
    }
    if let Some(v) = written.depth_entry {
        manifest.insert("depth_samples".into(), v);
    }
    marketlab_core::prof::dump();
    marketlab_core::prof::wall("end", pt0.elapsed().as_secs_f64());
    let text = json_compat::dumps(&Value::Object(manifest), 2);
    write_atomic(&run_dir, "manifest.json", text.as_bytes())?;
    Ok(run_dir)
}

fn run_and_sample(
    opts: &RunOptions,
    kernel: &mut Kernel,
    tap: &Rc<RefCell<RunTap>>,
    tape: &mut TapeWriter,
    mut depth_log: Option<&mut DepthWriter>,
    symbol: &SymbolConfig,
    tracked: &[i64],
) -> Result<Sampled> {
    let duration_ns = opts.duration_ns;
    let num_buckets = duration_ns / BUCKET_NS;
    let remainder = duration_ns % BUCKET_NS;
    let mut rows = Vec::with_capacity(num_buckets as usize);
    let mut violations = String::new();
    let mut last_price: Option<i64> = None;
    let realtime = opts.mode == RunMode::Realtime;

    let scan = |kernel: &Kernel, out: &mut String, time_ns: i64| {
        let acc = kernel.exchange().accounts();
        for &a in tracked {
            for asset in [&symbol.base_asset, &symbol.quote_asset] {
                for amount in [acc.peek_free(a, asset), acc.peek_locked(a, asset)] {
                    if amount < 0 {
                        out.push_str(&format!(
                            "{{\"agent_id\": {a}, \"amount\": {amount}, \"asset\": \"{asset}\", \"time_ns\": {time_ns}}}\n"
                        ));
                    }
                }
            }
        }
    };

    let wall0 = Instant::now();
    for k in 0..num_buckets {
        let start = k * BUCKET_NS;
        let end = start + BUCKET_NS;
        kernel.run(end);
        if realtime {
            let target = Duration::from_secs_f64(((end as f64) / 1e9) / opts.speed);
            if let Some(rem) = target.checked_sub(wall0.elapsed()) {
                std::thread::sleep(rem);
            }
        }
        let new = tap.borrow_mut().drain_trades();
        if let Some(l) = new.last() {
            last_price = Some(l.price_ticks);
        }
        let count = new.len() as i64;
        tape.append(new)?;
        let book = kernel.exchange().book();
        let (bid, ask) = (book.best_bid(), book.best_ask());
        let (mid, spread) = match (bid, ask) {
            (Some(b), Some(a)) => {
                let mid = (b + a) as f64 / 2.0;
                (Some(mid), Some((a - b) as f64 / mid * 10_000.0))
            }
            _ => (None, None),
        };
        rows.push(SampleRow {
            ts_ns: start,
            has_bid: bid.is_some(),
            has_ask: ask.is_some(),
            best_bid: bid,
            best_ask: ask,
            mid,
            spread_bps: spread,
            trade_count: count,
            last_price,
        });
        if let Some(d) = depth_log.as_deref_mut() {
            let b: Vec<(i64, i64)> = book.bid_levels().into_iter().map(|l| (l.price, l.quantity)).collect();
            let a: Vec<(i64, i64)> = book.ask_levels().into_iter().map(|l| (l.price, l.quantity)).collect();
            d.sample(start, &b, &a)?;
        }
        scan(kernel, &mut violations, end);
        if let Some(e) = tap.borrow().error.clone() {
            bail!("observer failed: {e}");
        }
    }
    if remainder > 0 {
        kernel.run(duration_ns);
        let tail = tap.borrow_mut().drain_trades();
        tape.append(tail)?;
        scan(kernel, &mut violations, duration_ns);
    }
    let wall = wall0.elapsed().as_secs_f64().max(1e-9);
    Ok(Sampled {
        rows,
        violations,
        speed_factor: (duration_ns as f64 / 1e9) / wall,
    })
}
