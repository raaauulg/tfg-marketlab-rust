//! Per-agent constants and builders of the kernel actions the agents emit.

use marketlab_core::kernel::{Action, Ctx, SubmitOrder};
use marketlab_core::types::*;
use std::sync::Arc;

/// Fields every simple agent needs from the symbol/run (cheap to clone).
#[derive(Clone, Debug)]
pub struct Consts {
    /// Account handle of the agent.
    pub agent_id: i64,
    /// Traded symbol.
    pub symbol: Arc<str>,
    /// Base asset of the symbol.
    pub base_asset: Arc<str>,
    /// Base-asset balance units per lot.
    pub upl: i64,
    /// Minimum notional in price ticks times lots.
    pub min_notional_ticks: i64,
    /// Start price of the run in ticks.
    pub start_price_ticks: i64,
    /// Quote units per tick per lot (`tick_size * step_size`).
    pub lot_value: f64,
    /// Exact `tick_size * step_size` as `(num, den)` in lowest terms (for [`lots_for`](super::lots_for)).
    pub lot_ratio: Option<(u128, u128)>,
}

/// Builds a `SetTimer` action that fires `delay_ns` from now under the id `id`.
pub fn timer(id: &Arc<str>, delay_ns: i64) -> Action {
    Action::SetTimer {
        timer_id: id.clone(),
        delay_ns,
    }
}

/// Build a `SubmitOrder` action (self-trade prevention is left to the exchange default).
pub fn submit(
    cid: Arc<str>,
    symbol: &Arc<str>,
    side: Side,
    otype: OrderType,
    qty: i64,
    price: Option<i64>,
    tif: Option<TimeInForce>,
) -> Action {
    Action::Submit(Box::new(SubmitOrder {
        client_order_id: cid,
        symbol: symbol.clone(),
        side,
        otype,
        quantity: qty,
        price,
        stop_price: None,
        time_in_force: tif,
        post_only: false,
        stp_mode: None,
    }))
}

/// Pushes `a` into the kernel context.
pub fn push(ctx: &mut Ctx, a: Action) {
    ctx.push(a);
}
