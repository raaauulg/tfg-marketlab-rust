//! Run records of the resting population: counters, event rows and the shared handles.
//! Nothing here is ever read by a decision.

use super::RestingParams;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

/// One row of `i5_events.parquet`: a candidate reference-price move and what the agent did.
#[derive(Clone, Debug, PartialEq)]
pub struct EvRow {
    /// Time of the candidate in ns.
    pub ts_ns: i64,
    /// Previous reference price in ticks.
    pub p0: i64,
    /// Current reference price in ticks.
    pub p1: i64,
    /// Whether it is an isolated event (no other candidate in the previous second).
    pub is_event: bool,
    /// Threatened side (`bid` or `ask`).
    pub side: &'static str,
    /// Size class of the move.
    pub mv: &'static str,
    /// Best price of the side at the step.
    pub best_price: Option<i64>,
    /// Queue at the best price at the step.
    pub best_qty: Option<i64>,
    /// Best price of the side at the previous step.
    pub prev_best_price: Option<i64>,
    /// Queue at the best price at the previous step.
    pub prev_best_qty: Option<i64>,
    /// The step of the side was blocked by an open episode.
    pub blocked: bool,
    /// The other side was renewed in the same step.
    pub other_renewed: bool,
    /// Queue the response was applied to.
    pub q: Option<i64>,
    /// Drawn response (fraction of the queue).
    pub r: Option<f64>,
    /// Net change applied in lots.
    pub lots: Option<i64>,
    /// Outcome of the candidate (`not_event`, `skipped`, `applied`, `applied_no_own_lots`).
    pub status: &'static str,
    /// Skip reason, when skipped.
    pub reason: Option<&'static str>,
}

/// Counters and records of the run (never read by a decision): `resting_population_diagnostics`,
/// the touch-cancel log, the event rows and the reference-price sequence.
#[derive(Clone, Debug, Default)]
pub struct RestingDiag {
    /// Phase of the periodic step in ns.
    pub phase_ns: i64,
    /// `steps[(side, sign, age)]`.
    pub steps: HashMap<(usize, usize, usize), i64>,
    /// `[orders, lots]` per side.
    pub adds: [[i64; 2]; 2],
    /// Per routine: renewal, gap closing, step, dust.
    pub adds_by_routine: [i64; 4],
    /// `[orders, reductions, lots]` per side.
    pub cancels: [[i64; 3]; 2],
    /// Renewals per side.
    pub renewals: [i64; 2],
    /// Gap closings per side.
    pub gap_closes: [i64; 2],
    /// Steps blocked by an open episode, per side.
    pub steps_blocked: [i64; 2],
    /// Rejections by exchange reason.
    pub rejections: HashMap<&'static str, i64>,
    /// Rejections by routine (the last entry counts rejected cancels).
    pub rejections_by_routine: [i64; 5],
    /// Replacement orders adopted after an amend.
    pub adopted_replacements: i64,
    /// The run hit an insufficient-balance rejection and is not valid.
    pub invalid_run: bool,
    /// Reference trades received.
    pub reference_trades: i64,
    /// Largest number of simultaneously open orders.
    pub max_open: i64,
    /// L1 views received out of order.
    pub l1_out_of_order: i64,
    /// Touch-cancel log columns: ts_ns, side (0 bid / 1 ask), price, lots.
    pub tc_ts: Vec<i64>,
    /// Touch-cancel log: side.
    pub tc_side: Vec<i8>,
    /// Touch-cancel log: price.
    pub tc_price: Vec<i64>,
    /// Touch-cancel log: lots.
    pub tc_lots: Vec<i64>,
    // event response
    /// Isolated events per side and move class.
    pub ev_events: [[i64; 3]; 2],
    /// Events whose response was applied.
    pub ev_applied: i64,
    /// Applied responses that removed no own lots.
    pub ev_applied_no_own: i64,
    /// Events skipped, by reason.
    pub ev_skipped: [i64; 5],
    /// Lots cancelled by event responses.
    pub ev_cancelled: i64,
    /// Lots added by event responses.
    pub ev_added: i64,
    /// Episodes ended, by cause.
    pub ev_ends: [i64; 4],
    /// Steps without a draw because an episode was open.
    pub ev_no_draw: i64,
    /// One row per candidate.
    pub ev_rows: Vec<EvRow>,
    /// Reference-price log: step time.
    pub p1_ts: Vec<i64>,
    /// Reference-price log: price.
    pub p1_price: Vec<i64>,
    /// Reference-price log: public timestamp.
    pub p1_public: Vec<i64>,
    /// Reference-price log: receive time.
    pub p1_recv: Vec<i64>,
    // trade conditioning
    /// Steps by trade flag.
    pub steps_by_tr: [i64; 2],
    // queue granularity
    /// Whole-order cancels taken by removals.
    pub qg_cancels: i64,
    /// Order reductions taken by removals.
    pub qg_reductions: i64,
    /// Removals that took lots.
    pub qg_withdrawals: i64,
    /// Removals that included a reduction.
    pub qg_withdrawals_with_reduction: i64,
    // reference anchor: [orders, lots]
    /// Suppressed orders and lots by routine.
    pub va_supp_routine: [[i64; 2]; 4],
    /// Suppressed orders and lots by side.
    pub va_supp_side: [[i64; 2]; 2],
    /// Orders and lots cancelled for lying outside the bound, by side.
    pub va_cancels: [[i64; 2]; 2],
    /// Steps with a bound available.
    pub va_steps_with: i64,
    /// Steps without a bound available.
    pub va_steps_without: i64,
    /// Steps with an own order outside the bound.
    pub va_steps_outside: i64,
    // gap conditioning (indexed by the variant's bucket names)
    /// Steps by side and gap bucket.
    pub gap_steps: [[i64; 5]; 2],
    /// Draws taken from a gap-conditioned grid.
    pub gap_draws: [[i64; 5]; 2],
    /// Draws that fell back to the unconditioned grid.
    pub gap_fallbacks: [[i64; 5]; 2],
    /// Steps without a reference price.
    pub gap_without_v_pub: i64,
    // renewal by move
    /// Renewals by side and move class.
    pub rbm_renewals: [[i64; 4]; 2],
    /// Renewals that fell back to the default rows, by side and move class.
    pub rbm_fallbacks: [[i64; 3]; 2],
}

/// Shared handle on the diagnostics of one resting-population agent.
pub type RestingDiagHandle = Rc<RefCell<RestingDiag>>;

/// What the host keeps of a resting-population agent to write its outputs after the run: the shared
/// diagnostics and the parameters. Cloning the agent shares the same diagnostics.
#[derive(Clone)]
pub struct RestingHandle {
    /// Shared run records.
    pub diag: RestingDiagHandle,
    /// Loaded parameters.
    pub params: Arc<RestingParams>,
}
