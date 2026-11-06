//! Metaorder flow (split parent orders) and the observation counters of the agent mechanisms.

use super::files::read_checked;
use super::num::fsum;
use super::rng::{draw_side, u01, Draws};
use super::sizing::{draw_grid_value, exp_delay_ns};
use anyhow::{anyhow, bail, Context, Result};
use marketlab_config::{FileRef, MetaordersConfig};
use marketlab_core::types::Side;
use std::sync::{Arc, Mutex};

/// Aggressor-size grid (`quantiles`, 1001 finite positive non-decreasing values, USDT) of a
/// `metaorders.aggressor_sizes` reference; the file may be gzip-compressed.
///
/// # Errors
/// Returns an error if the file cannot be read, its SHA-256 differs, or the grid is not 1001 finite positive non-decreasing values.
pub fn load_aggressor_grid(f: &FileRef) -> Result<Vec<f64>> {
    let bytes = read_checked(&f.path, &f.sha256)?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).with_context(|| format!("{}: invalid JSON", f.path))?;
    let grid: Vec<f64> = v
        .get("quantiles")
        .and_then(|q| q.as_array())
        .ok_or_else(|| anyhow!("{}: no 'quantiles' list", f.path))?
        .iter()
        .map(|x| x.as_f64().ok_or_else(|| anyhow!("{}: non-numeric quantile", f.path)))
        .collect::<Result<_>>()?;
    if grid.len() != 1001 || !grid.iter().all(|g| g.is_finite() && *g > 0.0) || grid.windows(2).any(|w| w[1] < w[0]) {
        bail!("{}: invalid quantile grid", f.path);
    }
    Ok(grid)
}

/// Static metaorder parameters (shared between the agents of a group).
#[derive(Clone, Debug)]
pub struct MetaParams {
    /// Tail exponent of the parent-length distribution.
    pub alpha: f64,
    /// Maximum number of children of a parent.
    pub l_max: i64,
    /// Rate of children per second inside a parent.
    pub child_rate_per_s: f64,
    /// Probability that an idle wake-up starts a parent.
    pub p_start: f64,
    /// `ln(l_max + 1)`, the cap used when sampling the parent length.
    pub log_cap: f64,
    /// Aggressor-size grid in USDT.
    pub sizes_usdt: Arc<Vec<f64>>,
}

impl MetaParams {
    /// Derives the shared parameters from the configuration and the size grid.
    pub fn new(cfg: &MetaordersConfig, sizes_usdt: Arc<Vec<f64>>) -> Self {
        // math.fsum of l^-alpha (exactly rounded sum).
        let e_l: f64 = fsum((1..=cfg.l_max).map(|l| (l as f64).powf(-cfg.alpha)));
        MetaParams {
            alpha: cfg.alpha,
            l_max: cfg.l_max,
            child_rate_per_s: cfg.child_rate_per_s,
            p_start: 1.0 / e_l,
            log_cap: ((cfg.l_max + 1) as f64).ln(),
            sizes_usdt,
        }
    }
}

/// Counters of the `metaorders` mechanism of one agent (`MetaorderFlow.counters`); observation only.
#[derive(Clone, Debug, Default)]
pub struct MetaDiag {
    /// Parents started.
    pub parents: i64,
    /// Children sent.
    pub children: i64,
    /// Wake-ups that did not start a parent.
    pub wakes_no_parent: i64,
    /// Wake-ups that arrived during an active parent.
    pub wakes_parent_active: i64,
    /// Children reduced by the inventory limit.
    pub children_clipped: i64,
    /// Children skipped for lack of a reference price.
    pub children_no_price: i64,
}

impl MetaDiag {
    /// `(key, value)` pairs in the keys of the diagnostics output (the JSON writer sorts the keys).
    pub fn pairs(&self) -> [(&'static str, i64); 6] {
        [
            ("parents", self.parents),
            ("children", self.children),
            ("wakes_no_parent", self.wakes_no_parent),
            ("wakes_parent_active", self.wakes_parent_active),
            ("children_clipped", self.children_clipped),
            ("children_no_price", self.children_no_price),
        ]
    }
}

/// Shared handle of the [`MetaDiag`] counters.
pub type MetaDiagHandle = Arc<Mutex<MetaDiag>>;

/// Counters and end-of-10-minute-block series of the `position_target` mechanism of one
/// Fundamentalist (`_PositionTargetState`); observation only.
#[derive(Clone, Debug, Default)]
pub struct TargetDiag {
    /// Whether the dead-band variant is active.
    pub dead_band: bool,
    /// Wake-ups.
    pub wakeups: i64,
    /// Wake-ups already at the target.
    pub at_target: i64,
    /// Wake-ups blocked by the mispricing threshold.
    pub blocked_threshold: i64,
    /// Orders that open or extend a position.
    pub orders_open: i64,
    /// Orders that reduce a position.
    pub orders_reduce: i64,
    /// Lots sent by orders that open or extend a position.
    pub lots_open: i64,
    /// Lots sent by orders that reduce a position.
    pub lots_reduce: i64,
    /// Wake-ups inside the dead band.
    pub in_band: i64,
    /// Rebalance episodes started.
    pub rebalance_starts: i64,
    /// Gross lots filled.
    pub filled_lots_gross: i64,
    /// Absolute target in lots at the end of each 10-minute block.
    pub blocks: Vec<i64>,
    /// Gap to the target at the end of each 10-minute block (dead-band variant).
    pub gap_blocks: Vec<i64>,
}

const BLOCK_NS: i64 = 600 * 1_000_000_000;

impl TargetDiag {
    /// Records the absolute target of the 10-minute block containing `t_ns`.
    pub fn note_target(&mut self, t_ns: i64, target: i64) {
        let b = (t_ns / BLOCK_NS) as usize;
        if b >= self.blocks.len() {
            self.blocks.resize(b + 1, 0);
        }
        self.blocks[b] = target.abs();
    }

    /// Records the gap to the target in the 10-minute block containing `t_ns`.
    pub fn note_gap(&mut self, t_ns: i64, gap: i64) {
        let b = (t_ns / BLOCK_NS) as usize;
        if b >= self.gap_blocks.len() {
            self.gap_blocks.resize(b + 1, 0);
        }
        self.gap_blocks[b] = gap;
    }
}

/// Shared handle of the [`TargetDiag`] counters.
pub type TargetDiagHandle = Arc<Mutex<TargetDiag>>;

/// Per-agent metaorder state: the current parent's side and remaining children.
#[derive(Clone, Debug)]
pub struct MetaFlow {
    /// Shared static parameters.
    pub params: Arc<MetaParams>,
    /// Side of the current parent, `None` when idle.
    pub side: Option<Side>,
    /// Children still to send in the current parent.
    pub remaining: i64,
    /// Shared with the factory, which reads it after the run (observation only).
    pub diag: MetaDiagHandle,
}

impl MetaFlow {
    /// Creates an idle flow.
    pub fn new(params: Arc<MetaParams>) -> Self {
        MetaFlow {
            params,
            side: None,
            remaining: 0,
            diag: Arc::new(Mutex::new(MetaDiag::default())),
        }
    }

    /// A wake-up that arrived during an active parent (`note_active_wake`).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn note_active_wake(&self) {
        self.diag.lock().unwrap().wakes_parent_active += 1;
    }

    /// `counters["children_clipped"] += int(clipped)`, `counters["children"] += n` (`n` actions).
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn note_child(&self, clipped: bool, n_actions: i64) {
        let mut d = self.diag.lock().unwrap();
        d.children_clipped += i64::from(clipped);
        d.children += n_actions;
    }

    /// Counts a child skipped for lack of a reference price.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn note_no_price(&self) {
        self.diag.lock().unwrap().children_no_price += 1;
    }

    /// Whether a parent is in progress.
    pub fn active(&self) -> bool {
        self.remaining > 0
    }

    /// Start a parent when idle: 1 draw (start test), then side and length (2 more) if it starts.
    ///
    /// # Panics
    /// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
    pub fn start<R: Draws + ?Sized>(&mut self, rng: &mut R) -> bool {
        let u0 = u01(rng);
        if u0 >= self.params.p_start {
            self.diag.lock().unwrap().wakes_no_parent += 1;
            return false;
        }
        self.diag.lock().unwrap().parents += 1;
        self.side = Some(draw_side(rng));
        let u = u01(rng);
        let p = &*self.params;
        self.remaining = if u <= 0.0 || -u.ln() / p.alpha >= p.log_cap {
            p.l_max
        } else {
            (u.powf(-1.0 / p.alpha).floor() as i64).min(p.l_max).max(1)
        };
        true
    }

    /// Consume one child: `remaining -= 1` and the (always taken) size draw, in USDT.
    pub fn next_child_notional<R: Draws + ?Sized>(&mut self, rng: &mut R) -> f64 {
        self.remaining -= 1;
        draw_grid_value(&self.params.sizes_usdt, u01(rng))
    }

    /// After a child: the delay to the next one (one draw) or `None` (and the parent ends).
    pub fn interval_delay<R: Draws + ?Sized>(&mut self, rng: &mut R) -> Option<i64> {
        if self.remaining <= 0 {
            self.side = None;
            None
        } else {
            Some(exp_delay_ns(self.params.child_rate_per_s, rng))
        }
    }
}
