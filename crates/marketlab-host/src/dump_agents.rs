//! `marketlab sim dump-agents`: a diagnostic dump of the DETERMINISTIC parameters of every agent
//! as the factory builds them (internal units: ticks, lots, ns, factors), plus the list of the
//! parameters that are drawn per agent with their distribution (never the drawn value).
//! Useful to check that a configuration resolves to the intended population before running it.

use anyhow::{anyhow, bail, Result};
use marketlab_agents::AgentEnv;
use marketlab_config::resolve::{ResolvedChartist, ResolvedFundamentalist, ResolvedNoise, ResolvedZi};
use marketlab_config::{resolve, start_price, Config, Dist, FileRef, MetaordersConfig, ResolvedGroup, ResolvedParams};
use serde_json::{json, Map, Value};
use std::path::Path;

fn snake(debug: &str) -> String {
    let mut out = String::new();
    for (i, c) in debug.chars().enumerate() {
        if c.is_uppercase() {
            if i > 0 {
                out.push('_');
            }
            out.extend(c.to_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

fn file_ref(f: &Option<FileRef>) -> Value {
    f.as_ref()
        .map_or(Value::Null, |f| json!({"path": f.path, "sha256": f.sha256}))
}

fn sum_f64(v: &[f64]) -> f64 {
    marketlab_agents::common::fsum(v.iter().copied())
}

fn intensity(env: &AgentEnv, f: &Option<FileRef>) -> Result<Value> {
    Ok(match env.intensity(f)? {
        None => Value::Null,
        Some(i) => json!({
            "path": f.as_ref().unwrap().path, "sha256": f.as_ref().unwrap().sha256,
            "bin_ns": i.bin_ns, "n_cells": i.m_ppm.len(), "m_ppm_sum": i.m_ppm.iter().sum::<i64>(),
        }),
    })
}

fn metaorders(env: &AgentEnv, m: &Option<MetaordersConfig>) -> Result<Value> {
    Ok(match env.meta(m)? {
        None => Value::Null,
        Some(f) => {
            let p = &f.params;
            let (n, d) = env.lot_ratio.ok_or_else(|| anyhow!("no lot ratio"))?;
            json!({
                "alpha": p.alpha, "l_max": p.l_max, "child_rate_per_s": p.child_rate_per_s,
                "p_start": p.p_start, "log_cap": p.log_cap,
                "lot_value": [n.to_string(), d.to_string()],
                "n_sizes": p.sizes_usdt.len(), "sizes_sum": sum_f64(&p.sizes_usdt),
            })
        }
    })
}

fn base(env: &AgentEnv) -> Vec<(&'static str, Value)> {
    vec![
        ("base_asset", json!(&*env.base_asset)),
        ("base_units_per_lot", json!(env.base_units_per_lot)),
        ("min_notional_ticks", json!(env.min_notional_ticks)),
    ]
}

fn put(m: &mut Map<String, Value>, items: Vec<(&'static str, Value)>) {
    for (k, v) in items {
        m.insert(k.into(), v);
    }
}

fn zi(env: &AgentEnv, p: &ResolvedZi, fixed: &mut Map<String, Value>, sampled: &mut Map<String, Value>) -> Result<()> {
    sampled.insert("wakeup_rate_per_s".into(), p.wakeup_rate_per_s.to_json());
    put(fixed, base(env));
    put(
        fixed,
        vec![
            ("p_limit", json!(p.p_limit)),
            ("p_market", json!(p.p_market)),
            ("p_cancel", json!(p.p_cancel)),
            ("price_offset_bps", p.price_offset_bps.to_json()),
            ("size_lots", p.size_lots.to_json()),
            ("max_open_orders", json!(p.max_open_orders)),
            ("inventory_limit_lots", json!(p.inventory_limit_lots)),
            ("no_resting_limits", json!(p.no_resting_limits)),
            (
                "market_size_lots",
                p.market_size_lots.as_ref().map_or(Value::Null, Dist::to_json),
            ),
            ("intensity_coupling", intensity(env, &p.intensity_coupling)?),
            ("metaorders", metaorders(env, &p.metaorders)?),
        ],
    );
    Ok(())
}

fn noise(
    env: &AgentEnv,
    p: &ResolvedNoise,
    fixed: &mut Map<String, Value>,
    sampled: &mut Map<String, Value>,
) -> Result<()> {
    sampled.insert("wakeup_rate_per_s".into(), p.wakeup_rate_per_s.to_json());
    put(fixed, base(env));
    put(
        fixed,
        vec![
            ("size_lots", p.size_lots.to_json()),
            ("inventory_limit_lots", json!(p.inventory_limit_lots)),
            ("reference_price_ticks", json!(p.reference_price_ticks)),
            ("intensity_coupling", intensity(env, &p.intensity_coupling)?),
            ("metaorders", metaorders(env, &p.metaorders)?),
        ],
    );
    Ok(())
}

fn fundamentalist(
    env: &AgentEnv,
    p: &ResolvedFundamentalist,
    fixed: &mut Map<String, Value>,
    sampled: &mut Map<String, Value>,
) {
    sampled.insert("wakeup_rate_per_s".into(), p.wakeup_rate_per_s.to_json());
    sampled.insert(
        "perception_noise_ticks".into(),
        p.perception_noise_bps.rescale(p.bps_to_ticks).to_json(),
    );
    sampled.insert(
        "threshold_ticks".into(),
        p.threshold_bps.rescale(p.bps_to_ticks).to_json(),
    );
    put(fixed, base(env));
    put(
        fixed,
        vec![
            ("aggressiveness", json!(p.aggressiveness)),
            ("mispricing_scale_ticks", json!(p.mispricing_scale_ticks)),
            ("size_lots", p.size_lots.to_json()),
            ("inventory_limit_lots", json!(p.inventory_limit_lots)),
            ("position_target_full_ticks", json!(p.position_target_full_ticks)),
            ("position_target_band_lots", json!(p.position_target_band_lots)),
        ],
    );
}

fn chartist(
    env: &AgentEnv,
    p: &ResolvedChartist,
    fixed: &mut Map<String, Value>,
    sampled: &mut Map<String, Value>,
) -> Result<()> {
    sampled.insert("wakeup_rate_per_s".into(), p.wakeup_rate_per_s.to_json());
    sampled.insert("fast_ema_s".into(), p.fast_ema_s.to_json());
    sampled.insert("slow_ema_s".into(), p.slow_ema_s.to_json());
    put(fixed, base(env));
    put(
        fixed,
        vec![
            ("signal_scale_ticks", json!(p.signal_scale_ticks)),
            ("size_lots", p.size_lots.to_json()),
            ("inventory_limit_lots", json!(p.inventory_limit_lots)),
            ("intensity_coupling", intensity(env, &p.intensity_coupling)?),
        ],
    );
    Ok(())
}

fn market_maker(
    g: &ResolvedGroup,
    m: &marketlab_config::resolve::ResolvedMarketMaker,
    env: &AgentEnv,
    symbol: &marketlab_config::SymbolConfig,
    fixed: &mut Map<String, Value>,
    sampled: &mut Map<String, Value>,
) {
    let mm_env = marketlab_agents_mm::MmEnv::from_symbol(symbol);
    let p = marketlab_agents_mm::MmParams::from_resolved(
        m,
        0.0,
        marketlab_agents_mm::SymbolConsts {
            tick_size: mm_env.tick_size,
            step_size: mm_env.step_size,
            base_asset: env.base_asset.clone(),
            base_units_per_lot: env.base_units_per_lot,
            min_notional_ticks: env.min_notional_ticks,
        },
        None,
    );
    sampled.insert("gamma".into(), m.gamma.to_json());
    if let Some(q) = &m.quoting_layer {
        sampled.insert(
            "ql_theta_j".into(),
            json!({"median_ticks": q.theta_j_median_ticks, "sigma": q.theta_j_sigma}),
        );
    }
    let _ = g;
    let items: Vec<(&'static str, Value)> = vec![
        ("kappa", json!(p.kappa)),
        ("tick_size", json!(p.tick_size)),
        ("step_size", json!(p.step_size)),
        ("horizon_ns", json!(p.horizon_ns)),
        ("sigma_bps_per_sqrt_s", json!(p.sigma_bps_per_sqrt_s)),
        ("quote_size_lots", p.quote_size_lots.to_json()),
        ("inventory_limit_lots", json!(p.inventory_limit_lots)),
        ("requote_interval_ns", json!(p.requote_interval_ns)),
        ("requote_on_mid_move_bps", json!(p.requote_on_mid_move_bps)),
        ("max_quote_distance_relative", json!(p.max_quote_distance_relative)),
        ("base_asset", json!(&*p.base_asset)),
        ("base_units_per_lot", json!(p.base_units_per_lot)),
        ("min_notional_ticks", json!(p.min_notional_ticks)),
        ("maker_only", json!(p.maker_only)),
        ("event_requote", json!(p.event_requote)),
        ("requote_threshold_ticks", json!(p.requote_threshold_ticks)),
        ("min_requote_interval_ns", json!(p.min_requote_interval_ns)),
        ("fallback_interval_ns", json!(p.fallback_interval_ns)),
        ("inventory_skew", json!(p.inventory_skew)),
        ("skew_coef", json!(p.skew_coef)),
        ("max_skew_ticks", json!(p.max_skew_ticks)),
        ("size_taper_start", json!(p.size_taper_start)),
        ("nominal_quote_lots", json!(p.nominal_quote_lots)),
        ("flow_fair", json!(p.flow_fair)),
        ("flow_source", json!(snake(&format!("{:?}", p.flow_source)))),
        ("flow_impact_ticks", json!(p.flow_impact_ticks)),
        ("flow_ref_lots", json!(p.flow_ref_lots)),
        ("flow_shape", json!(snake(&format!("{:?}", p.flow_shape)))),
        ("flow_cap", json!(p.flow_cap)),
        ("fair_half_life_ns", json!(p.fair_half_life_ns)),
        ("fair_max_dev_ticks", json!(p.fair_max_dev_ticks)),
        ("inventory_scale", json!(p.inventory_scale)),
        ("reference_tape", json!(p.reference_tape)),
        ("reference_symbol", json!(&*p.reference_symbol)),
        ("reference_pass_through", json!(p.reference_pass_through)),
        ("level_anchor", json!(p.level_anchor)),
        ("level_anchor_base_ticks", json!(p.level_anchor_base_ticks)),
        ("reaction_ppm", json!(p.reaction_ppm)),
        ("quoting_layer", json!(p.quoting_layer)),
        ("ql_clause2_expiry_ns", json!(p.ql_clause2_expiry_ns)),
    ];
    put(fixed, items);
}

fn file_digest(f: &FileRef) -> Value {
    json!({"path": f.path, "sha256": f.sha256})
}

/// The dump of the whole population of `config_path` (JSON). `seed` only selects the global seed
/// recorded in the dump (no deterministic parameter depends on it).
///
/// # Errors
/// Fails if the configuration cannot be loaded or resolved.
pub fn dump_agents(config_path: &Path, seed: u64) -> Result<Value> {
    dump_agents_with(config_path, seed, None)
}

/// [`dump_agents`] accepting registered custom types (their `fixed` entry is the raw `params`).
///
/// # Errors
/// Fails if the configuration cannot be loaded or resolved.
pub fn dump_agents_with(
    config_path: &Path,
    seed: u64,
    types: Option<&dyn marketlab_config::CustomAgentTypes>,
) -> Result<Value> {
    let config = Config::from_yaml_with(config_path, types)?;
    let symbol = config.load_symbol()?;
    let sp = start_price(&config, &symbol)?;
    let resolved = resolve(&config, &symbol, sp.ticks)?;
    let env = AgentEnv::from_resolved(seed, &resolved, &symbol, None)?.with_perception_delays(&config.latency);
    let mut agents: Vec<Value> = Vec::new();
    let mut id = 0i64;
    for g in &resolved.groups {
        for replica in 0..g.count {
            let mut fixed = Map::new();
            let mut sampled = Map::new();
            match &g.params {
                ResolvedParams::ZeroIntelligence(p) => zi(&env, p, &mut fixed, &mut sampled)?,
                ResolvedParams::Noise(p) => noise(&env, p, &mut fixed, &mut sampled)?,
                ResolvedParams::Fundamentalist(p) => fundamentalist(&env, p, &mut fixed, &mut sampled),
                ResolvedParams::Chartist(p) => chartist(&env, p, &mut fixed, &mut sampled)?,
                ResolvedParams::MarketMaker(m) => market_maker(g, m, &env, &symbol, &mut fixed, &mut sampled),
                ResolvedParams::RestingPopulation(rp) => {
                    let resting_env = marketlab_agents_resting::RestingEnv::from_symbol(&symbol)?;
                    let p = marketlab_agents_resting::resting_params(g, &env, &resting_env)?;
                    put(
                        &mut fixed,
                        vec![
                            ("inputs", file_digest(&rp.inputs)),
                            ("v_conditioning", json!(p.v_conditioning)),
                            ("v_feed_symbol", json!(p.v_feed_symbol.as_deref())),
                            ("deposit_scale", json!(p.deposit_scale)),
                            ("inverse", json!(p.inverse)),
                            ("min_notional_ticks", json!(p.min_notional_ticks)),
                            ("event_response", json!(p.event_response)),
                            ("trade_conditioning", json!(p.trade_conditioning)),
                            ("renewal_source", json!(snake(&format!("{:?}", p.renewal_source)))),
                            ("queue_granularity", json!(p.queue_granularity_name())),
                            ("v_anchor_bound_ppm", json!(p.v_anchor_bound_ppm)),
                            ("v_anchor_base_ticks", json!(p.v_anchor_base_ticks)),
                            ("gap_conditioning", json!(rp.gap_conditioning.is_some())),
                            ("renewal_by_move", file_ref(&rp.renewal_by_move)),
                        ],
                    );
                }
                ResolvedParams::Custom(c) => {
                    fixed.insert("params".into(), c.params.clone());
                }
                ResolvedParams::EventTaker(ep) => {
                    let resting_env = marketlab_agents_resting::RestingEnv::from_symbol(&symbol)?;
                    let p = marketlab_agents_resting::event_taker_params(g, &env, &resting_env)?;
                    put(
                        &mut fixed,
                        vec![
                            ("mode", json!(snake(&format!("{:?}", p.mode)))),
                            ("inputs", file_digest(&ep.inputs)),
                            ("n_sizes", json!(p.sizes_usdt.as_ref().map(|s| s.len()))),
                            ("sizes_sum", json!(p.sizes_usdt.as_ref().map(|s| sum_f64(s)))),
                            ("feed_symbol", json!(&*p.feed_symbol)),
                            ("inverse", json!(p.inverse)),
                            ("min_notional_ticks", json!(p.min_notional_ticks)),
                            ("conditional", json!(p.conditional.is_some())),
                        ],
                    );
                }
            }
            let mut a = Map::new();
            a.insert("agent_id".into(), json!(id));
            a.insert("group".into(), json!(g.name));
            a.insert("replica".into(), json!(replica));
            a.insert("type".into(), json!(g.type_name));
            a.insert("latency".into(), json!(g.latency));
            a.insert(
                "fees".into(),
                g.fees.map_or(
                    Value::Null,
                    |f| json!({"maker_rate_e8": f.maker_rate_e8, "taker_rate_e8": f.taker_rate_e8}),
                ),
            );
            a.insert("l1_min_interval_ns".into(), json!(g.l1_min_interval_ns));
            a.insert("l1_price_changes_only".into(), json!(g.l1_price_changes_only));
            a.insert("ordered_market_data".into(), json!(g.ordered_market_data));
            a.insert("reference_feed_symbol".into(), json!(g.reference_feed_symbol));
            a.insert(
                "balances".into(),
                json!({symbol.base_asset.clone(): g.base_balance_units, symbol.quote_asset.clone(): g.quote_balance_units}),
            );
            a.insert("fixed".into(), Value::Object(fixed));
            a.insert("sampled".into(), Value::Object(sampled));
            agents.push(Value::Object(a));
            id += 1;
        }
    }
    if agents.is_empty() {
        bail!("empty population");
    }
    Ok(json!({"start_price_ticks": sp.ticks, "agents": agents}))
}
