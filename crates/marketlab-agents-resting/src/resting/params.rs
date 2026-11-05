//! Parameters of the resting population with its input files already loaded.

use crate::inputs::{GapGrids, RenewalByMove, RestingInputs};
use marketlab_config::{QueueGranularity, RenewalSource};
use std::sync::Arc;

/// Parameters of a resting-population group with its input files already loaded.
#[derive(Clone, Debug)]
pub struct RestingParams {
    /// The measured inputs.
    pub inputs: Arc<RestingInputs>,
    /// Condition draws on the sign of the reference move.
    pub v_conditioning: bool,
    /// Symbol of the reference feed.
    pub v_feed_symbol: Option<Arc<str>>,
    /// `s_D`.
    pub deposit_scale: f64,
    /// `1 / (tick_size * step_size)` as a float (lots x ticks per USDT).
    pub inverse: f64,
    /// Minimum notional in price ticks times lots.
    pub min_notional_ticks: i64,
    /// Respond to reference-price events.
    pub event_response: bool,
    /// Condition on whether a trade hit the previous best price.
    pub trade_conditioning: bool,
    /// Source of the renewal rows.
    pub renewal_source: RenewalSource,
    /// How removals are taken from the own orders (`None`: most recent first).
    pub queue_granularity: Option<QueueGranularity>,
    /// Bound, in ppm of the reference price, beyond which quotes are suppressed (`None`: off).
    pub v_anchor_bound_ppm: Option<i64>,
    /// Offset between the reference price and the traded price, in ticks.
    pub v_anchor_base_ticks: i64,
    /// Gap-conditioning grids, if enabled.
    pub gap_conditioning: Option<Arc<GapGrids>>,
    /// Renewal rows by reference move, if enabled.
    pub renewal_by_move: Option<Arc<RenewalByMove>>,
}

impl RestingParams {
    /// The configuration name of the queue granularity.
    pub fn queue_granularity_name(&self) -> Option<&'static str> {
        self.queue_granularity.map(|q| match q {
            QueueGranularity::LargestReduce => "largest_reduce",
            QueueGranularity::LargestFit => "largest_fit",
        })
    }
}
