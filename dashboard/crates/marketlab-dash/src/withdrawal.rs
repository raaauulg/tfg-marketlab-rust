//! Sweep of the liquidity withdrawal of the market makers (`marketlab_live::withdrawal`).
//!
//! One world (the reference model on the synthetic perpetual, or the 600 s window of real data) runs
//! from start to horizon with probes; at hundreds of instants `T` it is forked, and each fork receives a
//! withdrawal of a fraction of the groups `mm` and `mmq` for a duration `D`. Each fork is followed to
//! `T + D + after` and checked:
//!
//! * (a) no panic, and the rejections of the window compared with the same window of the untouched
//!   world;
//! * (b) the withdrawn makers leave the book, emit nothing while frozen, and quote both sides again
//!   after the resume (time until both sides rest again, measured on the locked balances: a resting
//!   bid locks quote asset, a resting ask base asset);
//! * (c) the depth of the book (queue at the touch, depth within 1 and 5 bp of the mid) during the
//!   freeze and after the resume, against the book before `T` and against the untouched world at the
//!   same instant;
//! * (d) determinism: a few forks are rebuilt from the specification and the action log, and must end
//!   with the same event-log hash and event count;
//! * (e) the untouched world, which received a withdrawal of nobody at the first instant, still ends
//!   with the reference hashes (the pinned ones for the real window).
//!
//! It is an ignored test configured through environment variables:
//!
//! ```text
//! WD_TARGET=synthetic|real   WD_POINTS=200   WD_DURATIONS_S=1,10,60   WD_FRACTIONS=0.5,1
//! WD_AFTER_MS=2000   WD_REPLAYS=2   WD_SALT=0   WD_MODE=freeze|raw|retire
//! cargo test --release -p marketlab-dash --bin marketlab-dash withdrawal::sweep -- --ignored --nocapture
//! ```
//!
//! `WD_MODE=raw` freezes with the diagnostic command `freeze-raw` (no adjustment of the replay), and
//! `WD_MODE=retire` withdraws for good (plan B: nobody comes back; only the depth is meaningful).

use anyhow::{bail, Context, Result};
use marketlab_core::types::{RejectReason, Side};
use marketlab_live::probe::{CMD_FREEZE_RAW, CMD_RESUME};
use marketlab_live::reference::{self, RealWindowPaths};
use marketlab_live::{
    BuildDeps, HoldState, ProbeMode, RejectEv, TapMode, TapeCache, Withdrawal, World, WorldAction, WorldSpec,
};
use std::collections::BTreeMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

const MS: i64 = 1_000_000;
const SECOND: i64 = 1_000_000_000;

/// How the makers are withdrawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// `WorldAction::Withdrawal` with a duration (plan A).
    Freeze,
    /// The diagnostic `freeze-raw` and `resume` commands, without the adjustments of the replay.
    Raw,
    /// `WorldAction::Withdrawal` without end (plan B).
    Retire,
}

struct Cfg {
    target: String,
    points: usize,
    durations_s: Vec<i64>,
    fractions: Vec<f64>,
    after_ns: i64,
    replays: usize,
    salt: u64,
    mode: Mode,
}

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| default.to_string())
}

impl Cfg {
    fn from_env() -> Result<Cfg> {
        let list = |name: &str, default: &str| -> Result<Vec<String>> {
            Ok(env_or(name, default).split(',').map(|s| s.trim().to_string()).collect())
        };
        let mode = match env_or("WD_MODE", "freeze").as_str() {
            "freeze" => Mode::Freeze,
            "raw" => Mode::Raw,
            "retire" => Mode::Retire,
            other => bail!("WD_MODE: unknown mode {other:?}"),
        };
        Ok(Cfg {
            target: env_or("WD_TARGET", "synthetic"),
            points: env_or("WD_POINTS", "200").parse().context("WD_POINTS")?,
            durations_s: list("WD_DURATIONS_S", "1,10,60")?
                .iter()
                .map(|s| s.parse().context("WD_DURATIONS_S"))
                .collect::<Result<_>>()?,
            fractions: list("WD_FRACTIONS", "0.5,1")?
                .iter()
                .map(|s| s.parse().context("WD_FRACTIONS"))
                .collect::<Result<_>>()?,
            after_ns: env_or("WD_AFTER_MS", "2000").parse::<i64>().context("WD_AFTER_MS")? * MS,
            replays: env_or("WD_REPLAYS", "2").parse().context("WD_REPLAYS")?,
            salt: env_or("WD_SALT", "0").parse().context("WD_SALT")?,
            mode,
        })
    }
}

/// The world of the sweep (probes on) and, when pinned, its reference values at the horizon.
fn target_spec(cfg: &Cfg, repo_root: &Path) -> Result<(WorldSpec, Option<reference::Expected>)> {
    let (mut spec, expected) = match cfg.target.as_str() {
        "synthetic" => {
            let mut spec = reference::synthetic_2s(repo_root).spec;
            spec.duration_ns = 600 * SECOND;
            (spec, None)
        }
        "real" => {
            let paths = RealWindowPaths::from_env();
            if let Some(missing) = paths.missing() {
                bail!("the real window cannot be swept here: {missing}");
            }
            let run = reference::real_600s(&paths);
            (run.spec, Some(run.expected))
        }
        other => bail!("WD_TARGET: unknown target {other:?}"),
    };
    spec.probe = ProbeMode::On;
    Ok((spec, expected))
}

/// SplitMix64 finaliser (instant jitter).
fn mix(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

// ---- book ---------------------------------------------------------------------------------------

/// Depth of the book at an instant, in lots.
#[derive(Clone, Copy, Debug, Default)]
struct Depth {
    /// Lots at the best bid plus lots at the best ask.
    touch: i64,
    /// Lots within 1 bp of the mid, both sides.
    d1: i64,
    /// Lots within 5 bp of the mid, both sides.
    d5: i64,
}

impl Depth {
    fn of(world: &World) -> Depth {
        let book = world.book();
        let (bids, asks) = (book.bid_levels(), book.ask_levels());
        let (Some(bb), Some(ba)) = (bids.first(), asks.first()) else {
            return Depth::default();
        };
        let mid = (bb.price + ba.price) as f64 / 2.0;
        let within = |bp: f64| {
            let lo = mid * (1.0 - bp / 1e4);
            let hi = mid * (1.0 + bp / 1e4);
            bids.iter()
                .take_while(|l| l.price as f64 >= lo)
                .map(|l| l.quantity)
                .sum::<i64>()
                + asks
                    .iter()
                    .take_while(|l| l.price as f64 <= hi)
                    .map(|l| l.quantity)
                    .sum::<i64>()
        };
        Depth {
            touch: bb.quantity + ba.quantity,
            d1: within(1.0),
            d5: within(5.0),
        }
    }

    fn get(&self, metric: usize) -> i64 {
        [self.touch, self.d1, self.d5][metric]
    }
}

const METRICS: [&str; 3] = ["cola del toque", "profundidad a 1 pb", "profundidad a 5 pb"];

/// Whether `agent` has a bid and an ask resting (from its locked balances).
fn two_sided(world: &World, agent: i64) -> bool {
    let b = world.balances(agent);
    b.quote_locked > 0 && b.base_locked > 0
}

/// Whether `agent` has anything resting.
fn resting(world: &World, agent: i64) -> bool {
    let b = world.balances(agent);
    b.quote_locked > 0 || b.base_locked > 0
}

/// Orders of `agent` in the book, counted by scanning it (cross-check of the balances).
fn resting_orders(world: &World, agent: i64) -> usize {
    let book = world.book();
    [(Side::Buy, book.bid_levels()), (Side::Sell, book.ask_levels())]
        .into_iter()
        .map(|(side, levels)| {
            levels
                .iter()
                .map(|l| {
                    book.level_orders(side, l.price)
                        .iter()
                        .filter(|o| o.agent_id == agent)
                        .count()
                })
                .sum::<usize>()
        })
        .sum()
}

// ---- one fork -----------------------------------------------------------------------------------

/// Sampling points of a fork, relative to the resume `T + D` (the first one is during the freeze).
fn sample_offsets(after_ns: i64) -> [i64; 4] {
    [-MS, 100 * MS, SECOND.min(after_ns), after_ns]
}
const SAMPLE_NAMES: [&str; 4] = ["T+D−1 ms (congelados)", "T+D+100 ms", "T+D+1 s", "T+D+after"];

#[derive(Default)]
struct Outcome {
    targets: usize,
    two_sided_pre: Vec<bool>,
    /// Time from the resume until both sides rest again, per target (`None` = not within the window).
    back: Vec<Option<i64>>,
    two_sided_end: Vec<bool>,
    /// Every withdrawn maker had nothing resting 50 ms after `T` (book scan and balances agree).
    withdrawn_ok: bool,
    /// No withdrawn maker rested or emitted anything until `T + D − 1 ms`.
    quiet_ok: bool,
    pre: Depth,
    samples: [Depth; 4],
    rejections: BTreeMap<(bool, RejectReason), u64>,
    cancels_sent: u64,
    forced: u64,
    dropped_actions: u64,
    held: u64,
    max_held: u64,
    resume_actions: u64,
    outstanding_end: u64,
    not_active_end: u64,
    end_ns: i64,
    log_hash: String,
    event_count: u64,
}

fn step(world: &mut World, until: i64, out: &mut Vec<RejectEv>) {
    world.step_until(until);
    out.extend(world.drain().rejections);
}

fn run_fork(base: &World, t: i64, d: i64, fraction: f64, cfg: &Cfg) -> Result<(Outcome, World)> {
    let mut w = base.fork()?;
    let mut wd = Withdrawal::market_makers(fraction, (cfg.mode != Mode::Retire).then_some(d));
    wd.salt = cfg.salt;
    let targets = w.withdrawal_targets(&wd)?;
    let mut o = Outcome {
        targets: targets.len(),
        pre: Depth::of(&w),
        two_sided_pre: targets.iter().map(|&id| two_sided(&w, id)).collect(),
        ..Outcome::default()
    };
    match cfg.mode {
        Mode::Freeze | Mode::Retire => {
            w.inject(t, WorldAction::Withdrawal(wd))?;
        }
        Mode::Raw => {
            for &id in &targets {
                let command = CMD_FREEZE_RAW.to_string();
                w.inject(t, WorldAction::ProbeControl { agent_id: id, command })?;
            }
            for &id in &targets {
                let command = CMD_RESUME.to_string();
                w.inject(t + d, WorldAction::ProbeControl { agent_id: id, command })?;
            }
        }
    }
    let emitted = |w: &World, id: i64| {
        let s = w.probe_stats(id).expect("probed");
        s.submits + s.amends + s.cancels
    };
    let mut rej = Vec::new();
    step(&mut w, t + 50 * MS, &mut rej);
    o.withdrawn_ok = targets
        .iter()
        .all(|&id| !resting(&w, id) && resting_orders(&w, id) == 0);
    let emitted_0: Vec<u64> = targets.iter().map(|&id| emitted(&w, id)).collect();
    let resume = t + d;
    let offsets = sample_offsets(cfg.after_ns);
    step(&mut w, resume + offsets[0], &mut rej);
    o.samples[0] = Depth::of(&w);
    o.quiet_ok = targets
        .iter()
        .zip(&emitted_0)
        .all(|(&id, &e)| !resting(&w, id) && emitted(&w, id) == e);
    step(&mut w, resume, &mut rej);
    o.back = vec![None; targets.len()];
    let end = resume + cfg.after_ns;
    let mut now = resume;
    let mut next_sample = 1;
    while now < end {
        let all_back = o.back.iter().all(Option::is_some) || cfg.mode == Mode::Retire;
        let fine = if now - resume < 10 * MS { 100_000 } else { MS };
        let mut next = if all_back { end } else { now + fine };
        if next_sample < offsets.len() {
            next = next.min(resume + offsets[next_sample]);
        }
        step(&mut w, next, &mut rej);
        now = next;
        for (i, &id) in targets.iter().enumerate() {
            if o.back[i].is_none() && two_sided(&w, id) {
                o.back[i] = Some(now - resume);
            }
        }
        while next_sample < offsets.len() && now == resume + offsets[next_sample] {
            o.samples[next_sample] = Depth::of(&w);
            next_sample += 1;
        }
    }
    o.two_sided_end = targets.iter().map(|&id| two_sided(&w, id)).collect();
    for r in rej.iter().filter(|r| r.time_ns >= t) {
        *o.rejections.entry((targets.contains(&r.agent), r.reason)).or_insert(0) += 1;
    }
    for &id in &targets {
        let s = w.withdrawal_stats(id).expect("probed");
        o.cancels_sent += s.cancels_sent;
        o.forced += s.forced_terminals;
        o.dropped_actions += s.dropped_actions;
        o.held += s.held;
        o.max_held = o.max_held.max(s.max_held);
        o.resume_actions += s.last_resume_actions;
        o.outstanding_end += s.outstanding;
        let expected_state = if cfg.mode == Mode::Retire {
            HoldState::Retired
        } else {
            HoldState::Active
        };
        if s.state != expected_state {
            o.not_active_end += 1;
        }
    }
    o.end_ns = end;
    o.log_hash = w.log_hash();
    o.event_count = w.event_count();
    Ok((o, w))
}

// ---- aggregation --------------------------------------------------------------------------------

fn quantile(sorted: &[f64], q: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let rank = (q * (sorted.len() - 1) as f64).round() as usize;
    sorted[rank.min(sorted.len() - 1)]
}

fn sorted(mut v: Vec<f64>) -> Vec<f64> {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v
}

#[derive(Default)]
struct Cell {
    runs: usize,
    panics: usize,
    errors: Vec<String>,
    targets: usize,
    two_sided_pre: usize,
    back_ms: Vec<f64>,
    not_back_two_sided_pre: usize,
    not_back_any: usize,
    one_sided_end: usize,
    withdrawn_ok: usize,
    quiet_ok: usize,
    /// Ratios fork / before `T`, per sample and metric.
    vs_pre: [[Vec<f64>; 3]; 4],
    /// Ratios fork / untouched world at the same instant, per sample and metric.
    vs_base: [[Vec<f64>; 3]; 4],
    rejections: BTreeMap<(bool, RejectReason), u64>,
    base_rejections: BTreeMap<(bool, RejectReason), u64>,
    cancels_sent: u64,
    forced: u64,
    dropped_actions: u64,
    held: u64,
    max_held: u64,
    resume_actions: u64,
    outstanding_end: u64,
    not_active_end: u64,
    replays: usize,
    replays_equal: usize,
    stuck: Vec<String>,
}

fn ratio(a: i64, b: i64) -> Option<f64> {
    (b > 0).then(|| a as f64 / b as f64)
}

// ---- the sweep ----------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum Ev {
    /// Record the depth of the untouched world for `(point, duration index, sample)`.
    Sample(usize, usize, usize),
    /// Fork the untouched world at a point.
    Fork(usize),
}

fn repo_root() -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    root.canonicalize().unwrap_or(root)
}

fn sweep(cfg: &Cfg) -> Result<bool> {
    let repo_root = repo_root();
    let (spec, expected) = target_spec(cfg, &repo_root)?;
    let horizon = spec.duration_ns;
    let d_max = cfg.durations_s.iter().copied().max().unwrap_or(1) * SECOND;
    let (t_lo, t_hi) = (5 * SECOND, horizon - d_max - cfg.after_ns - SECOND);
    if t_hi <= t_lo || cfg.points == 0 {
        bail!("no room for the instants: horizon {horizon} ns, longest duration {d_max} ns");
    }
    let spacing = (t_hi - t_lo) / cfg.points as i64;
    let points: Vec<i64> = (0..cfg.points)
        .map(|i| t_lo + spacing * i as i64 + (mix(i as u64 ^ 0x5eed) % SECOND as u64) as i64)
        .collect();
    let offsets = sample_offsets(cfg.after_ns);
    let mut events: Vec<(i64, Ev)> = Vec::new();
    for (pi, &t) in points.iter().enumerate() {
        events.push((t, Ev::Fork(pi)));
        for (di, &ds) in cfg.durations_s.iter().enumerate() {
            for (si, off) in offsets.iter().enumerate() {
                events.push((t + ds * SECOND + off, Ev::Sample(pi, di, si)));
            }
        }
    }
    events.sort_by_key(|&(t, ev)| (t, matches!(ev, Ev::Fork(_))));

    let deps = BuildDeps {
        tap: TapMode::Full,
        tape_cache: Some(Arc::new(TapeCache::new())),
        ..BuildDeps::default()
    };
    let replay_deps = BuildDeps {
        tap: TapMode::Hashes,
        ..deps.clone()
    };
    let began = Instant::now();
    let mut base = World::build(&spec, &deps)?;
    println!(
        "## {} — modo {:?}: {} instantes en [{:.1} s, {:.1} s], D = {:?} s, fracciones {:?}, ventana tras reanudar {} ms",
        cfg.target,
        cfg.mode,
        cfg.points,
        points[0] as f64 / 1e9,
        points[points.len() - 1] as f64 / 1e9,
        cfg.durations_s,
        cfg.fractions,
        cfg.after_ns / MS
    );
    let mut base_rej: Vec<RejectEv> = Vec::new();
    let mut base_samples: BTreeMap<(usize, usize, usize), Depth> = BTreeMap::new();
    let mut cells: BTreeMap<(usize, usize), Cell> = BTreeMap::new();
    let mut outcomes: Vec<(usize, usize, usize, Outcome)> = Vec::new();
    let mut sim_ns: i128 = 0;
    for (t, ev) in events {
        step(&mut base, t, &mut base_rej);
        match ev {
            Ev::Sample(pi, di, si) => {
                base_samples.insert((pi, di, si), Depth::of(&base));
            }
            Ev::Fork(pi) => {
                if pi == 0 {
                    // (e): a withdrawal of nobody must leave the untouched world as it is
                    let nobody = Withdrawal::market_makers(0.0, Some(SECOND));
                    let ack = base.inject(t, WorldAction::Withdrawal(nobody))?;
                    assert_eq!(ack.seq, -1);
                }
                for (di, &ds) in cfg.durations_s.iter().enumerate() {
                    for (fi, &f) in cfg.fractions.iter().enumerate() {
                        let cell = cells.entry((di, fi)).or_default();
                        cell.runs += 1;
                        let res = catch_unwind(AssertUnwindSafe(|| run_fork(&base, t, ds * SECOND, f, cfg)));
                        match res {
                            Err(_) => cell.panics += 1,
                            Ok(Err(e)) => cell.errors.push(format!("T = {t} ns: {e:#}")),
                            Ok(Ok((o, w))) => {
                                sim_ns += (o.end_ns - t) as i128;
                                if pi < cfg.replays {
                                    cell.replays += 1;
                                    let r = World::replay(&spec, &replay_deps, w.action_log(), o.end_ns)?;
                                    if r.log_hash() == o.log_hash && r.event_count() == o.event_count {
                                        cell.replays_equal += 1;
                                    }
                                    sim_ns += o.end_ns as i128;
                                }
                                outcomes.push((pi, di, fi, o));
                            }
                        }
                    }
                }
            }
        }
    }
    step(&mut base, horizon, &mut base_rej);
    let wall_s = began.elapsed().as_secs_f64();

    // (e)
    let mut ok = true;
    println!();
    println!(
        "Mundo sin tocar (con la retirada de nadie en T₀) en el horizonte: `log_hash {}`, {} eventos.",
        base.log_hash(),
        base.event_count()
    );
    if let Some(exp) = expected {
        let same = base.log_hash() == exp.log_hash
            && base.event_count() == exp.event_count
            && base.economic_hash()? == exp.economic_hash;
        println!(
            "Referencia fijada: {} (`log_hash`, `economic_hash` y recuento).",
            if same { "coincide" } else { "NO COINCIDE" }
        );
        ok &= same;
    }

    // aggregate
    for (pi, di, fi, o) in &outcomes {
        let t = points[*pi];
        let ds = cfg.durations_s[*di];
        let cell = cells.get_mut(&(*di, *fi)).unwrap();
        cell.targets += o.targets;
        cell.withdrawn_ok += usize::from(o.withdrawn_ok);
        cell.quiet_ok += usize::from(o.quiet_ok);
        for i in 0..o.targets {
            if o.two_sided_pre[i] {
                cell.two_sided_pre += 1;
                match o.back[i] {
                    Some(ns) => cell.back_ms.push(ns as f64 / 1e6),
                    None => {
                        cell.not_back_two_sided_pre += 1;
                        if cell.stuck.len() < 12 {
                            cell.stuck.push(format!("T = {:.6} s, maker #{i}", t as f64 / 1e9));
                        }
                    }
                }
            }
            if o.back[i].is_none() {
                cell.not_back_any += 1;
            }
            if !o.two_sided_end[i] {
                cell.one_sided_end += 1;
            }
        }
        for si in 0..offsets.len() {
            let b = base_samples[&(*pi, *di, si)];
            for m in 0..METRICS.len() {
                if let Some(r) = ratio(o.samples[si].get(m), o.pre.get(m)) {
                    cell.vs_pre[si][m].push(r);
                }
                if let Some(r) = ratio(o.samples[si].get(m), b.get(m)) {
                    cell.vs_base[si][m].push(r);
                }
            }
        }
        for (k, v) in &o.rejections {
            *cell.rejections.entry(*k).or_insert(0) += v;
        }
        let mut wd = Withdrawal::market_makers(cfg.fractions[*fi], Some(ds * SECOND));
        wd.salt = cfg.salt;
        let targets = base.withdrawal_targets(&wd)?;
        for r in base_rej.iter().filter(|r| r.time_ns >= t && r.time_ns < o.end_ns) {
            *cell
                .base_rejections
                .entry((targets.contains(&r.agent), r.reason))
                .or_insert(0) += 1;
        }
        cell.cancels_sent += o.cancels_sent;
        cell.forced += o.forced;
        cell.dropped_actions += o.dropped_actions;
        cell.held += o.held;
        cell.max_held = cell.max_held.max(o.max_held);
        cell.resume_actions += o.resume_actions;
        cell.outstanding_end += o.outstanding_end;
        cell.not_active_end += o.not_active_end;
    }

    println!();
    println!(
        "Tiempo de reloj {wall_s:.0} s; simulados {:.0} s en bifurcaciones y reejecuciones, más los {} s del mundo base.",
        sim_ns as f64 / 1e9,
        horizon / SECOND
    );
    println!();
    println!("### (a), (b) y (d): por D y fracción");
    println!();
    println!(
        "| D | fracción | corridas | pánicos / errores | creadores retirados | con dos lados antes de T | fuera del libro a T+50 ms | callados hasta T+D | vuelven (de los de dos lados) | tiempo hasta volver: mediana / p95 / máx (ms) | no vuelven | con un lado o ninguno al final | reejecuciones iguales |"
    );
    println!("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (&(di, fi), c) in &cells {
        let back = sorted(c.back_ms.clone());
        println!(
            "| {} s | {:.0} % | {} | {} / {} | {} | {} | {} / {} | {} / {} | {} | {:.2} / {:.2} / {:.2} | {} | {} | {} / {} |",
            cfg.durations_s[di],
            cfg.fractions[fi] * 100.0,
            c.runs,
            c.panics,
            c.errors.len(),
            c.targets,
            c.two_sided_pre,
            c.withdrawn_ok,
            c.runs,
            c.quiet_ok,
            c.runs,
            back.len(),
            quantile(&back, 0.5),
            quantile(&back, 0.95),
            back.last().copied().unwrap_or(f64::NAN),
            c.not_back_two_sided_pre,
            c.one_sided_end,
            c.replays_equal,
            c.replays
        );
        ok &= c.panics == 0 && c.errors.is_empty() && c.replays_equal == c.replays;
        if cfg.mode != Mode::Retire {
            ok &= c.withdrawn_ok == c.runs && c.quiet_ok == c.runs;
        }
    }
    println!();
    println!("### Lo que hicieron las sondas (sumas por D y fracción)");
    println!();
    println!("| D | fracción | cancelaciones de la sonda | terminales forzados | acciones tragadas | retenidos | máx. retenidos por sonda | acciones en la reanudación (media por creador) | retiradas pendientes al final | sondas fuera de su estado final |");
    println!("|---|---|---|---|---|---|---|---|---|---|");
    for (&(di, fi), c) in &cells {
        println!(
            "| {} s | {:.0} % | {} | {} | {} | {} | {} | {:.2} | {} | {} |",
            cfg.durations_s[di],
            cfg.fractions[fi] * 100.0,
            c.cancels_sent,
            c.forced,
            c.dropped_actions,
            c.held,
            c.max_held,
            c.resume_actions as f64 / c.targets.max(1) as f64,
            c.outstanding_end,
            c.not_active_end
        );
    }
    println!();
    println!("### (a) Rechazos en la ventana [T, T+D+after): bifurcación frente al mundo sin tocar");
    println!();
    println!("| D | fracción | de quién | motivo | con retirada | sin tocar |");
    println!("|---|---|---|---|---|---|");
    for (&(di, fi), c) in &cells {
        let mut keys: Vec<(bool, RejectReason)> =
            c.rejections.keys().chain(c.base_rejections.keys()).copied().collect();
        keys.sort();
        keys.dedup();
        for k in keys {
            println!(
                "| {} s | {:.0} % | {} | {} | {} | {} |",
                cfg.durations_s[di],
                cfg.fractions[fi] * 100.0,
                if k.0 { "retirados" } else { "resto" },
                k.1.as_str(),
                c.rejections.get(&k).copied().unwrap_or(0),
                c.base_rejections.get(&k).copied().unwrap_or(0)
            );
        }
    }
    for (label, pick) in [
        ("respecto al libro en T (antes de retirar)", 0usize),
        ("respecto al mundo sin tocar en el mismo instante", 1usize),
    ] {
        println!();
        println!("### (c) Profundidad {label}: mediana [p5, p95] del cociente");
        println!();
        print!("| D | fracción | medida |");
        for name in SAMPLE_NAMES {
            print!(" {name} |");
        }
        println!();
        println!("|---|---|---|---|---|---|---|");
        for (&(di, fi), c) in &cells {
            for (m, metric) in METRICS.iter().enumerate() {
                print!(
                    "| {} s | {:.0} % | {metric} |",
                    cfg.durations_s[di],
                    cfg.fractions[fi] * 100.0
                );
                for si in 0..offsets.len() {
                    let v = sorted(if pick == 0 {
                        c.vs_pre[si][m].clone()
                    } else {
                        c.vs_base[si][m].clone()
                    });
                    print!(
                        " {:.2} [{:.2}, {:.2}] |",
                        quantile(&v, 0.5),
                        quantile(&v, 0.05),
                        quantile(&v, 0.95)
                    );
                }
                println!();
            }
        }
    }
    for (&(di, fi), c) in &cells {
        for e in &c.errors {
            println!("ERROR D = {} s, f = {}: {e}", cfg.durations_s[di], cfg.fractions[fi]);
        }
        if !c.stuck.is_empty() {
            println!(
                "No vuelven (D = {} s, f = {:.0} %, primeros casos): {}",
                cfg.durations_s[di],
                cfg.fractions[fi] * 100.0,
                c.stuck.join("; ")
            );
        }
    }
    Ok(ok)
}

/// Reference for the column «con un lado o ninguno al final»: in the untouched world, the share of
/// (maker, instant) pairs, sampled every 100 ms, in which a maker does not rest on both sides.
#[test]
#[ignore = "runs the whole untouched world; configure it through WD_TARGET and run with --ignored --nocapture"]
fn two_sided_share_of_the_untouched_world() {
    let cfg = Cfg::from_env().expect("configuration");
    let (spec, _) = target_spec(&cfg, &repo_root()).expect("target");
    let deps = BuildDeps {
        tap: TapMode::Hashes,
        ..BuildDeps::default()
    };
    let mut world = World::build(&spec, &deps).expect("build");
    let makers = world
        .withdrawal_targets(&Withdrawal::market_makers(1.0, None))
        .expect("makers");
    let (mut pairs, mut one_sided, mut instants_with_any) = (0u64, 0u64, 0u64);
    let mut t = 5 * SECOND;
    while t < spec.duration_ns {
        world.step_until(t);
        let n = makers.iter().filter(|&&id| !two_sided(&world, id)).count() as u64;
        pairs += makers.len() as u64;
        one_sided += n;
        instants_with_any += u64::from(n > 0);
        t += 100 * MS;
    }
    let instants = pairs / makers.len() as u64;
    println!(
        "{}: {one_sided} of {pairs} (maker, instant) pairs without both sides ({:.3} %); {instants_with_any} of {instants} instants with at least one ({:.2} %)",
        cfg.target,
        100.0 * one_sided as f64 / pairs as f64,
        100.0 * instants_with_any as f64 / instants as f64
    );
}

#[test]
#[ignore = "a sweep of minutes; configure it through the WD_* variables and run with --ignored --nocapture"]
fn sweep_withdrawal() {
    let cfg = Cfg::from_env().expect("configuration");
    let ok = sweep(&cfg).expect("sweep");
    assert!(ok, "some check of the sweep failed (see the tables)");
}
