//! Seats and injected actions.
//!
//! A seat is an idle agent (it never emits anything of its own) hosted after the whole population, with
//! a constant declared latency and its own account. Orders are injected on its behalf at step
//! boundaries with `Kernel::schedule_external`: they travel to the exchange with the seat's inbound
//! latency like the orders of any agent. Hosting a seat does not change what the market does (the seat
//! subscribes to nothing and draws no random number), only the numbering of the event log: its start
//! message takes one sequence number, so every later event is renumbered by one.
//!
//! Every accepted action is appended to the action log of the world as an [`ActionRecord`]. A world is
//! a deterministic function of its specification and of that log.

use crate::spec::SeatSpec;
use crate::withdrawal::Withdrawal;
use anyhow::{bail, Result};
use marketlab_core::kernel::{
    Action, Agent, HostConfig, Kernel, LatencyDist, LatencyProfile, Sampler, ScriptedAgent, SubmitOrder,
};
use marketlab_core::rng::stream_rng;
use marketlab_core::types::{OrderType, Side, TimeInForce};
use std::sync::Arc;

/// Name under which the latency streams of the seats are derived. A constant latency draws nothing,
/// so the stream is never consumed; the name only has to differ from every population group.
const SEAT_STREAM_GROUP: &str = "\u{1}mlive:seat";

/// Price and lifetime of an injected order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SeatOrderKind {
    /// Market order: executes against the book at any price.
    Market,
    /// Limit order.
    Limit {
        /// Limit price in ticks.
        price_ticks: i64,
        /// Time in force.
        time_in_force: TimeInForce,
        /// Reject instead of taking liquidity (only valid with `Gtc`).
        post_only: bool,
    },
}

/// An order injected on behalf of a seat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SeatOrder {
    /// Client order id, echoed in the reports of the order.
    pub client_order_id: String,
    /// Buy or sell.
    pub side: Side,
    /// Quantity in lots.
    pub qty_lots: i64,
    /// Market or limit.
    pub kind: SeatOrderKind,
}

impl SeatOrder {
    /// A market order.
    pub fn market(client_order_id: impl Into<String>, side: Side, qty_lots: i64) -> Self {
        SeatOrder {
            client_order_id: client_order_id.into(),
            side,
            qty_lots,
            kind: SeatOrderKind::Market,
        }
    }

    /// A good-till-cancelled limit order.
    pub fn limit(client_order_id: impl Into<String>, side: Side, qty_lots: i64, price_ticks: i64) -> Self {
        SeatOrder {
            client_order_id: client_order_id.into(),
            side,
            qty_lots,
            kind: SeatOrderKind::Limit {
                price_ticks,
                time_in_force: TimeInForce::Gtc,
                post_only: false,
            },
        }
    }

    /// The kernel action that submits this order for `symbol`.
    ///
    /// # Errors
    /// Fails if the quantity or the limit price is not positive, or `post_only` is combined with a
    /// time in force other than `Gtc`.
    pub fn to_action(&self, symbol: &Arc<str>) -> Result<Action> {
        if self.qty_lots <= 0 {
            bail!("seat order: quantity must be positive, got {} lots", self.qty_lots);
        }
        let (otype, price, time_in_force, post_only) = match self.kind {
            SeatOrderKind::Market => (OrderType::Market, None, None, false),
            SeatOrderKind::Limit {
                price_ticks,
                time_in_force,
                post_only,
            } => {
                if price_ticks <= 0 {
                    bail!("seat order: limit price must be positive, got {price_ticks} ticks");
                }
                if post_only && time_in_force != TimeInForce::Gtc {
                    bail!("seat order: post_only is only valid with GTC");
                }
                (OrderType::Limit, Some(price_ticks), Some(time_in_force), post_only)
            }
        };
        Ok(Action::Submit(Box::new(SubmitOrder {
            client_order_id: Arc::from(self.client_order_id.as_str()),
            symbol: symbol.clone(),
            side: self.side,
            otype,
            quantity: self.qty_lots,
            price,
            stop_price: None,
            time_in_force,
            post_only,
            stp_mode: None,
        })))
    }
}

/// Something done to a world from outside.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorldAction {
    /// An order on behalf of a seat.
    SeatOrder {
        /// Index of the seat in the specification.
        seat: usize,
        /// The order.
        order: SeatOrder,
    },
    /// A cancel of a resting order of a seat.
    SeatCancel {
        /// Index of the seat in the specification.
        seat: usize,
        /// Exchange-assigned id of the order (from the seat's reports).
        order_id: i64,
    },
    /// A control timer for the probe of an agent (see [`crate::probe`]).
    ProbeControl {
        /// The agent whose probe receives the command.
        agent_id: i64,
        /// The command: the timer id without the reserved prefix.
        command: String,
    },
    /// A liquidity withdrawal by a fraction of some groups, starting at the instant of the action
    /// (see [`crate::withdrawal`]). It needs probes.
    Withdrawal(Withdrawal),
}

/// One entry of the action log of a world.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionRecord {
    /// Step boundary at which the action was handed to the kernel: every message strictly before it
    /// had been dispatched, none at or after it.
    pub boundary_ns: i64,
    /// Instant at which the action takes effect (`>= boundary_ns`). An order leaves the seat at this
    /// instant and reaches the exchange one inbound latency later.
    pub at_ns: i64,
    /// What was done.
    pub action: WorldAction,
}

/// Outcome of an accepted injection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InjectAck {
    /// Sequence number the kernel gave to the injected message.
    pub seq: i64,
    /// Step boundary at which it was handed to the kernel.
    pub boundary_ns: i64,
    /// Instant at which it takes effect.
    pub at_ns: i64,
}

/// Hosts the seats of a world: seat `k` gets the agent id `first_id + k`. Must run after the whole
/// population is hosted and before the first step.
///
/// # Errors
/// Fails if a latency or a balance is negative, or the kernel refuses to host the agent.
pub fn host_seats(kernel: &mut Kernel, seats: &[SeatSpec], first_id: i64, seed: u64) -> Result<Vec<i64>> {
    let mut ids = Vec::with_capacity(seats.len());
    for (k, seat) in seats.iter().enumerate() {
        if seat.inbound_ns < 0 || seat.outbound_ns < 0 {
            bail!("seat {k}: latencies must not be negative");
        }
        if seat.quote_units < 0 || seat.base_units < 0 {
            bail!("seat {k}: balances must not be negative");
        }
        let id = first_id + k as i64;
        let profile = LatencyProfile {
            inbound: LatencyDist::Constant(seat.inbound_ns),
            outbound: LatencyDist::Constant(seat.outbound_ns),
        };
        let mut cfg = HostConfig::new(Sampler::random(
            profile,
            stream_rng(seed, SEAT_STREAM_GROUP, k as u64, "latency"),
        ));
        cfg.quote = seat.quote_units;
        cfg.base = seat.base_units;
        kernel.host(id, Agent::Scripted(ScriptedAgent::default()), cfg)?;
        ids.push(id);
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_translate_to_valid_submissions() {
        let symbol: Arc<str> = "BTCUSDT".into();
        let Action::Submit(m) = SeatOrder::market("m-1", Side::Buy, 10).to_action(&symbol).unwrap() else {
            panic!("expected a submission");
        };
        assert_eq!(
            (m.otype, m.price, m.time_in_force, m.quantity),
            (OrderType::Market, None, None, 10)
        );
        let Action::Submit(l) = SeatOrder::limit("l-1", Side::Sell, 3, 8_000_000)
            .to_action(&symbol)
            .unwrap()
        else {
            panic!("expected a submission");
        };
        assert_eq!(
            (l.otype, l.price, l.time_in_force, l.side),
            (OrderType::Limit, Some(8_000_000), Some(TimeInForce::Gtc), Side::Sell)
        );
        assert_eq!(&*l.client_order_id, "l-1");
        assert!(SeatOrder::market("m", Side::Buy, 0).to_action(&symbol).is_err());
        assert!(SeatOrder::limit("l", Side::Buy, 1, 0).to_action(&symbol).is_err());
        let bad = SeatOrder {
            client_order_id: "p".into(),
            side: Side::Buy,
            qty_lots: 1,
            kind: SeatOrderKind::Limit {
                price_ticks: 1,
                time_in_force: TimeInForce::Ioc,
                post_only: true,
            },
        };
        assert!(bad.to_action(&symbol).is_err());
    }
}
