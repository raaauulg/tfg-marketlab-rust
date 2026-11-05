//! Observation-only state of the market maker: the flow-fair diagnostics counters and the
//! quoting-layer counters plus its coherence checker. Nothing here is ever read by a decision.
//! Shared with the host through [`MmHandle`]; cloning the agent shares the same observation state.

use crate::checker::Checker;
use crate::params::MmParams;
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::rc::Rc;
use std::sync::Arc;

/// Counters of the flow-fair mechanism (with the reference-tape and level-anchor extensions).
#[derive(Clone, Default, Debug)]
pub struct FlowDiag {
    /// Flow observations folded into the fair value.
    pub observations: u64,
    /// Events handled.
    pub events: u64,
    /// Quote evaluations.
    pub evaluations: u64,
    /// Sum of the absolute deviation of the fair value from the mid, in ticks.
    pub dev_abs_sum_ticks: f64,
    /// Sum of the squared deviation, in ticks squared.
    pub dev_sq_sum_ticks: f64,
    /// Maximum absolute deviation in ticks.
    pub dev_abs_max_ticks: f64,
    /// Times the deviation bound clamped the fair value.
    pub clamp_hits: u64,
    /// Evaluations with the fair value at the bound.
    pub evaluations_at_bound: u64,
    /// Order actions sent.
    pub actions_sent: u64,
    /// Submit actions sent.
    pub submits: u64,
    /// Amend actions sent.
    pub amends: u64,
    /// Cancel actions sent.
    pub cancels: u64,
    /// Time with orders on both sides, in ns.
    pub two_sided_ns: i64,
    /// Time with the bid at the touch, in ns.
    pub bid_at_touch_ns: i64,
    /// Time with the ask at the touch, in ns.
    pub ask_at_touch_ns: i64,
    /// Observed time in ns.
    pub observed_ns: i64,
    /// Reference trades received.
    pub reference_trades: u64,
    /// Sum of the absolute reference moves in ticks.
    pub reference_abs_move_ticks: f64,
    /// Cross sum between retained fair moves and reference moves.
    pub ref_retained_xy: f64,
    /// Sum of squared reference moves.
    pub ref_retained_xx: f64,
    /// Reference moves the agent reacted to.
    pub reference_reacted_moves: u64,
    /// Reference moves skipped.
    pub reference_skipped_moves: u64,
    /// Relaxation steps of the level anchor.
    pub level_anchor_relax_steps: u64,
    /// Sum of the absolute gap to the level anchor in ticks.
    pub level_anchor_abs_gap_ticks_sum: f64,
}

/// Everything the market maker records without deciding on it.
#[derive(Clone)]
pub struct MmObs {
    /// Flow-fair counters.
    pub flow: FlowDiag,
    /// Instant of the last diagnostics update.
    pub last_ns: Option<i64>,
    /// Reference moves waiting to be matched with the agent's reaction.
    pub ref_pending: VecDeque<(i64, f64)>,
    /// Time with both quoting-layer orders at the touch, in ns.
    pub ql_both_ns: i64,
    /// Order messages sent by the quoting layer.
    pub ql_messages: u64,
    /// Evaluations that fired rule S.
    pub ql_s_decisions: u64,
    /// L1 views received out of order.
    pub ql_l1_out_of_order: u64,
    /// The quoting-layer coherence checker, if enabled.
    pub checker: Option<Checker>,
}

/// Shared handle of the observation state.
pub type ObsHandle = Rc<RefCell<MmObs>>;

impl MmObs {
    /// Creates empty observation state for the given parameters.
    pub fn new(p: &MmParams) -> Self {
        let checker = p.quoting_layer.then(|| {
            Checker::new(
                p.ql_theta_j,
                p.ql_theta_w,
                p.ql_theta_r,
                p.min_requote_interval_ns,
                p.min_notional_ticks,
                p.ql_clause2_expiry_ns,
            )
        });
        MmObs {
            flow: FlowDiag::default(),
            last_ns: None,
            ref_pending: VecDeque::new(),
            ql_both_ns: 0,
            ql_messages: 0,
            ql_s_decisions: 0,
            ql_l1_out_of_order: 0,
            checker,
        }
    }

    /// `flow_fair_diagnostics` as a JSON object (`{}` with `flow_fair` off).
    pub fn flow_fair_json(&self, p: &MmParams) -> Value {
        let mut m = Map::new();
        if !p.flow_fair {
            return Value::Object(m);
        }
        let d = &self.flow;
        m.insert("observations".into(), json!(d.observations));
        m.insert("events".into(), json!(d.events));
        m.insert("evaluations".into(), json!(d.evaluations));
        m.insert("dev_abs_sum_ticks".into(), json!(d.dev_abs_sum_ticks));
        m.insert("dev_sq_sum_ticks".into(), json!(d.dev_sq_sum_ticks));
        m.insert("dev_abs_max_ticks".into(), json!(d.dev_abs_max_ticks));
        m.insert("clamp_hits".into(), json!(d.clamp_hits));
        m.insert("evaluations_at_bound".into(), json!(d.evaluations_at_bound));
        m.insert("actions_sent".into(), json!(d.actions_sent));
        m.insert("submits".into(), json!(d.submits));
        m.insert("amends".into(), json!(d.amends));
        m.insert("cancels".into(), json!(d.cancels));
        m.insert("two_sided_ns".into(), json!(d.two_sided_ns));
        m.insert("bid_at_touch_ns".into(), json!(d.bid_at_touch_ns));
        m.insert("ask_at_touch_ns".into(), json!(d.ask_at_touch_ns));
        m.insert("observed_ns".into(), json!(d.observed_ns));
        if p.reference_tape {
            m.insert("reference_trades".into(), json!(d.reference_trades));
            m.insert("reference_abs_move_ticks".into(), json!(d.reference_abs_move_ticks));
            m.insert("ref_retained_xy".into(), json!(d.ref_retained_xy));
            m.insert("ref_retained_xx".into(), json!(d.ref_retained_xx));
            if p.reaction_ppm.is_some() {
                m.insert("reference_reacted_moves".into(), json!(d.reference_reacted_moves));
                m.insert("reference_skipped_moves".into(), json!(d.reference_skipped_moves));
            }
            if p.level_anchor {
                m.insert("level_anchor_relax_steps".into(), json!(d.level_anchor_relax_steps));
                m.insert(
                    "level_anchor_abs_gap_ticks_sum".into(),
                    json!(d.level_anchor_abs_gap_ticks_sum),
                );
            }
        }
        Value::Object(m)
    }

    /// `quoting_layer_diagnostics` as a JSON object (`{}` with the block off).
    pub fn quoting_layer_json(&self, p: &MmParams) -> Value {
        let mut m = Map::new();
        let Some(ck) = &self.checker else {
            return Value::Object(m);
        };
        m.insert("theta_j".into(), json!(p.ql_theta_j));
        m.insert("theta_w".into(), json!(p.ql_theta_w));
        m.insert("theta_r".into(), json!(p.ql_theta_r));
        ck.summary_into(&mut m);
        m.insert("messages_sent".into(), json!(self.ql_messages));
        m.insert("s_decisions".into(), json!(self.ql_s_decisions));
        m.insert("observed_ns".into(), json!(self.flow.observed_ns));
        m.insert("two_sided_ns".into(), json!(self.flow.two_sided_ns));
        m.insert("bid_at_touch_ns".into(), json!(self.flow.bid_at_touch_ns));
        m.insert("ask_at_touch_ns".into(), json!(self.flow.ask_at_touch_ns));
        m.insert("both_at_touch_ns".into(), json!(self.ql_both_ns));
        m.insert("l1_out_of_order".into(), json!(self.ql_l1_out_of_order));
        Value::Object(m)
    }
}

/// What the host keeps of a market maker to write its diagnostics after the run.
#[derive(Clone)]
pub struct MmHandle {
    /// Account handle of the agent.
    pub agent_id: i64,
    /// Observation state of the agent.
    pub obs: ObsHandle,
    /// Parameters of the agent.
    pub params: Arc<MmParams>,
}

impl MmHandle {
    /// The flow-fair diagnostics as a JSON object.
    pub fn flow_fair_json(&self) -> Value {
        self.obs.borrow().flow_fair_json(&self.params)
    }
    /// The quoting-layer diagnostics as a JSON object.
    pub fn quoting_layer_json(&self) -> Value {
        self.obs.borrow().quoting_layer_json(&self.params)
    }
}
