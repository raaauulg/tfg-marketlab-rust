//! A world: a configured kernel that is advanced step by step, observed from outside, injected into
//! and forked.
//!
//! * [`World::build`] builds the kernel of a specification ([`crate::build`]).
//! * [`World::step_until`] advances it to an instant. It never goes past the horizon of the
//!   specification: agents read the perpetual tape up to that instant and no further.
//! * [`World::log_hash`], [`World::event_count`], [`World::economic_hash`] and
//!   [`World::trajectory_digest`] are available at any step boundary. At the horizon the first three
//!   equal the `log_hash`, `event_count` and `economic_hash` of the simulator's run of the same
//!   configuration, seed and duration, provided the world has no seat and received no action.
//! * [`World::inject`] hands an action to the kernel at the current boundary and appends it to the
//!   action log; [`World::replay`] rebuilds a world from a specification and an action log.
//! * [`World::fork`] clones the world. The clone has its own observer and its own probe statistics, and
//!   nothing the two worlds share feeds a decision, so they diverge independently. They are not fully
//!   separate, though: some agents keep diagnostics behind handles that their clones share (the
//!   `EtDiag` of the event taker, the `RelocatingMmHandle` of the relocating market makers, the
//!   metaorder and target diagnostics), so a reader of those diagnostics sees both worlds mixed. Only
//!   the observer and the probe statistics are per world.
//!
//! A world is not `Send`: it lives on the thread that built it.

use crate::build::{build, BuildDeps, Built, WorldMeta};
use crate::econ::{economic_hash, BalanceRow};
use crate::probe::{ProbeHandle, ProbeStats, WithdrawalStats, CMD_FREEZE, CMD_RESUME, CMD_RETIRE, CONTROL_PREFIX};
use crate::seat::{ActionRecord, InjectAck, WorldAction};
use crate::spec::WorldSpec;
use crate::tap::{LiveTap, TapBatch, TapTotals};
use crate::withdrawal::Withdrawal;
use anyhow::{anyhow, bail, Context, Result};
use marketlab_core::engine::OrderBook;
use marketlab_core::exchange::{AccountBook, SimulatedExchange};
use marketlab_core::kernel::{Action, ExchangeTap, Kernel, LogRecord};
use marketlab_host::runner::INITIAL_LIQUIDITY_AGENT_ID;
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

/// Free and locked balances of one agent, in balance units.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct AgentBalances {
    /// Free quote asset.
    pub quote_free: i64,
    /// Quote asset locked in resting orders.
    pub quote_locked: i64,
    /// Free base asset.
    pub base_free: i64,
    /// Base asset locked in resting orders.
    pub base_locked: i64,
}

/// A configured kernel with its observer, probes and action log. See the module documentation.
pub struct World {
    kernel: Kernel,
    tap: Option<Rc<RefCell<LiveTap>>>,
    probes: Option<Vec<ProbeHandle>>,
    meta: Rc<WorldMeta>,
    symbol: Arc<str>,
    /// Bound of the last step: every message strictly before it has been dispatched.
    frontier_ns: i64,
    actions: Vec<ActionRecord>,
}

impl World {
    /// Builds the world of `spec` at `t = 0`.
    ///
    /// # Errors
    /// See [`crate::build::build`].
    pub fn build(spec: &WorldSpec, deps: &BuildDeps) -> Result<World> {
        let Built {
            kernel,
            tap,
            probes,
            meta,
        } = build(spec, deps)?;
        let symbol = kernel.exchange().params().symbol.clone();
        Ok(World {
            kernel,
            tap,
            probes,
            meta: Rc::new(meta),
            symbol,
            frontier_ns: 0,
            actions: Vec::new(),
        })
    }

    /// Rebuilds a world from its specification and an action log, and advances it to `until_ns`: for
    /// every record the world is stepped to the record's boundary and the action is injected there.
    ///
    /// The world is advanced in slices of [`World::REPLAY_SLICE_NS`] and the queue of its observer is
    /// drained after every slice and left empty: a replay rematerialises a state, it does not deliver
    /// the events on the way (with [`crate::tap::TapMode::Full`] they would pile up, about 0.5 GB of
    /// level changes in six simulated hours). The hashes and the running totals are kept. Slicing does
    /// not change the result.
    ///
    /// # Errors
    /// Fails if the world cannot be built, the records are not ordered by boundary, or an action is
    /// rejected.
    pub fn replay(spec: &WorldSpec, deps: &BuildDeps, log: &[ActionRecord], until_ns: i64) -> Result<World> {
        let mut world = World::build(spec, deps)?;
        for (i, record) in log.iter().enumerate() {
            world.step_draining(record.boundary_ns);
            world.apply(record).with_context(|| format!("action {i} of the log"))?;
        }
        world.step_draining(until_ns);
        world.drain();
        Ok(world)
    }

    /// Length of the slices in which [`World::replay`] advances a world, in nanoseconds.
    pub const REPLAY_SLICE_NS: i64 = 1_000_000_000;

    /// Advances to `t_ns` (cut to the horizon) in slices of [`World::REPLAY_SLICE_NS`], discarding the
    /// queue of the observer after every slice.
    fn step_draining(&mut self, t_ns: i64) {
        let t = t_ns.min(self.meta.spec.duration_ns);
        while self.frontier_ns < t {
            self.step_until(self.frontier_ns.saturating_add(Self::REPLAY_SLICE_NS).min(t));
            self.drain();
        }
    }

    // ---- time ---------------------------------------------------------------------------------

    /// Advances the world to `t_ns`: dispatches every message strictly before it. The bound is cut to
    /// the horizon, and a bound at or before the current one does nothing. Returns the new boundary.
    /// How a run is sliced into steps does not change its result.
    pub fn step_until(&mut self, t_ns: i64) -> i64 {
        let t = t_ns.min(self.meta.spec.duration_ns);
        if t > self.frontier_ns {
            self.kernel.run(t);
            self.frontier_ns = t;
        }
        self.frontier_ns
    }

    /// Current step boundary in nanoseconds: every message strictly before it has been dispatched.
    pub fn now(&self) -> i64 {
        self.frontier_ns
    }

    /// The horizon of the world in nanoseconds.
    pub fn horizon(&self) -> i64 {
        self.meta.spec.duration_ns
    }

    /// Whether the world reached its horizon.
    pub fn finished(&self) -> bool {
        self.frontier_ns >= self.meta.spec.duration_ns
    }

    // ---- identity -----------------------------------------------------------------------------

    /// Lower-case hex SHA-256 of the event log so far.
    pub fn log_hash(&self) -> String {
        self.kernel.log().log_hash()
    }

    /// Number of events logged so far.
    pub fn event_count(&self) -> u64 {
        self.kernel.log().event_count()
    }

    /// The balance rows of the economic hash: the owner of the initial liquidity and then every agent
    /// in id order, each with the assets in sorted order. Seats are included only on request.
    // Row order of marketlab-host/src/runner.rs:594-608 and :799-801.
    fn balance_rows(&self, with_seats: bool) -> Vec<BalanceRow> {
        let symbol = &self.meta.symbol;
        let mut assets = vec![symbol.base_asset.clone(), symbol.quote_asset.clone()];
        assets.sort();
        assets.dedup();
        let assets: Vec<Arc<str>> = assets.iter().map(|a| Arc::from(a.as_str())).collect();
        let seats = if with_seats { self.meta.seat_ids.as_slice() } else { &[] };
        let tracked = std::iter::once(INITIAL_LIQUIDITY_AGENT_ID)
            .chain(0..self.meta.n_agents as i64)
            .chain(seats.iter().copied());
        let acc = self.kernel.exchange().accounts();
        let mut rows = Vec::with_capacity((self.meta.n_agents + 1 + seats.len()) * assets.len());
        for a in tracked {
            for asset in &assets {
                rows.push((a, asset.clone(), acc.peek_free(a, asset), acc.peek_locked(a, asset)));
            }
        }
        rows
    }

    fn economic(&self, with_seats: bool) -> Result<String> {
        let tap = self
            .tap
            .as_ref()
            .ok_or_else(|| anyhow!("the economic hash needs the observer (TapMode::Hashes or Full)"))?;
        let tap = tap.borrow();
        Ok(economic_hash(
            tap.totals().trades,
            tap.trade_bytes(),
            &self.balance_rows(with_seats),
        ))
    }

    /// The economic hash of the world so far, computed in memory with the recipe of the simulator
    /// (trade tape, then the balances of the initial liquidity and of every population agent). The
    /// balance rows of the seats are left out, so a world whose seats never traded has the economic
    /// hash of the pure world.
    ///
    /// # Errors
    /// Fails if the world was built without an observer.
    pub fn economic_hash(&self) -> Result<String> {
        self.economic(false)
    }

    /// Like [`World::economic_hash`], with the balance rows of the seats appended after the agents.
    ///
    /// # Errors
    /// Fails if the world was built without an observer.
    pub fn economic_hash_with_seats(&self) -> Result<String> {
        self.economic(true)
    }

    /// SHA-256 of the trade tape so far: equal in two worlds exactly when they traded the same
    /// quantities at the same prices and instants between the same orders and agents. Unlike the log
    /// hash it does not depend on the numbering of the log, so it compares a world with a pure one.
    ///
    /// # Errors
    /// Fails if the world was built without an observer.
    pub fn trajectory_digest(&self) -> Result<[u8; 32]> {
        let tap = self
            .tap
            .as_ref()
            .ok_or_else(|| anyhow!("the trajectory digest needs the observer (TapMode::Hashes or Full)"))?;
        Ok(tap.borrow().trajectory_digest())
    }

    // ---- observation --------------------------------------------------------------------------

    /// Description of the world (specification, configuration, groups, seats).
    pub fn meta(&self) -> &WorldMeta {
        &self.meta
    }

    /// The kernel, read-only.
    pub fn kernel(&self) -> &Kernel {
        &self.kernel
    }

    /// The exchange, read-only.
    pub fn exchange(&self) -> &SimulatedExchange {
        self.kernel.exchange()
    }

    /// The order book, read-only.
    pub fn book(&self) -> &OrderBook {
        self.kernel.exchange().book()
    }

    /// The accounts, read-only.
    pub fn accounts(&self) -> &AccountBook {
        self.kernel.exchange().accounts()
    }

    /// Balances of one agent (zero for an unknown id).
    pub fn balances(&self, agent_id: i64) -> AgentBalances {
        let acc = self.kernel.exchange().accounts();
        let s = &self.meta.symbol;
        AgentBalances {
            quote_free: acc.peek_free(agent_id, &s.quote_asset),
            quote_locked: acc.peek_locked(agent_id, &s.quote_asset),
            base_free: acc.peek_free(agent_id, &s.base_asset),
            base_locked: acc.peek_locked(agent_id, &s.base_asset),
        }
    }

    /// Takes what the observer queued since the last drain (empty without [`crate::tap::TapMode::Full`]).
    /// Call it at every step boundary.
    pub fn drain(&mut self) -> TapBatch {
        match &self.tap {
            Some(tap) => tap.borrow_mut().drain(),
            None => TapBatch::default(),
        }
    }

    /// Running totals of the observer (`None` without an observer).
    pub fn tap_totals(&self) -> Option<TapTotals> {
        self.tap.as_ref().map(|t| t.borrow().totals().clone())
    }

    /// Bytes held by the encoded trade tape, which grows with every trade until the world is dropped
    /// (0 without an observer).
    pub fn trade_tape_bytes(&self) -> usize {
        self.tap.as_ref().map_or(0, |t| t.borrow().trade_bytes().len())
    }

    /// A copy of the statistics of the probe of `agent_id` (`None` without probes or for a seat).
    pub fn probe_stats(&self, agent_id: i64) -> Option<ProbeStats> {
        let cell = self.probes.as_ref()?.get(usize::try_from(agent_id).ok()?)?;
        Some(cell.stats())
    }

    /// A copy of what the probe of `agent_id` did for the liquidity withdrawal (`None` without probes
    /// or for a seat).
    pub fn withdrawal_stats(&self, agent_id: i64) -> Option<WithdrawalStats> {
        let cell = self.probes.as_ref()?.get(usize::try_from(agent_id).ok()?)?;
        Some(cell.withdrawal())
    }

    /// The records of the event log (empty unless built with [`crate::build::LogMode::Memory`]).
    pub fn log_records(&self) -> &[LogRecord] {
        self.kernel.log().records()
    }

    // ---- actions ------------------------------------------------------------------------------

    /// The actions injected so far, in order.
    pub fn action_log(&self) -> &[ActionRecord] {
        &self.actions
    }

    /// Whether `agent_id` is a population agent with a probe.
    fn is_probed(&self, agent_id: i64) -> bool {
        self.probes
            .as_ref()
            .is_some_and(|p| usize::try_from(agent_id).is_ok_and(|i| i < p.len()))
    }

    /// The agents a withdrawal selects in this world, in increasing id order (see
    /// [`Withdrawal::targets`]).
    ///
    /// # Errors
    /// Fails if the withdrawal is malformed for this world.
    pub fn withdrawal_targets(&self, withdrawal: &Withdrawal) -> Result<Vec<i64>> {
        withdrawal.targets(&self.meta)
    }

    fn seat_id(&self, seat: usize) -> Result<i64> {
        self.meta.seat_ids.get(seat).copied().ok_or_else(|| {
            anyhow!(
                "seat {seat} does not exist (the world has {})",
                self.meta.seat_ids.len()
            )
        })
    }

    /// Hands `action` to the kernel at the current boundary, to take effect at `at_ns`, and appends it
    /// to the action log.
    ///
    /// `at_ns` must not be earlier than the current boundary. The kernel itself would accept any
    /// instant not earlier than its last dispatched message, which may lie before the boundary; an
    /// action placed there would land among messages that a different slicing has already dispatched,
    /// and the world would stop being a function of its specification and action log.
    ///
    /// A [`WorldAction::Withdrawal`] schedules one control timer per selected agent at `at_ns` and, if
    /// it has a duration that ends before the horizon, one more per agent at the end; the
    /// acknowledgement carries the sequence number of the first of them, or `-1` when the withdrawal
    /// selects nobody (a fraction of zero: nothing reaches the kernel, and the world stays the world
    /// without the action).
    ///
    /// # Errors
    /// Fails if `at_ns` is before the boundary or not before the horizon, the seat or the probe does
    /// not exist, or the order or the withdrawal is malformed.
    pub fn inject(&mut self, at_ns: i64, action: WorldAction) -> Result<InjectAck> {
        if at_ns < self.frontier_ns {
            bail!(
                "cannot inject at {at_ns} ns: the world is already at the boundary {} ns",
                self.frontier_ns
            );
        }
        if at_ns >= self.meta.spec.duration_ns {
            bail!(
                "cannot inject at {at_ns} ns: the horizon is {} ns",
                self.meta.spec.duration_ns
            );
        }
        let control = |command: &str| Action::SetTimer {
            timer_id: Arc::from(format!("{CONTROL_PREFIX}{command}")),
            delay_ns: 0,
        };
        // (instant, agent, action) of every message, in scheduling order
        let messages: Vec<(i64, i64, Action)> = match &action {
            WorldAction::SeatOrder { seat, order } => {
                vec![(at_ns, self.seat_id(*seat)?, order.to_action(&self.symbol)?)]
            }
            WorldAction::SeatCancel { seat, order_id } => vec![(
                at_ns,
                self.seat_id(*seat)?,
                Action::Cancel {
                    symbol: self.symbol.clone(),
                    order_id: *order_id,
                },
            )],
            WorldAction::ProbeControl { agent_id, command } => {
                if !self.is_probed(*agent_id) {
                    bail!("agent {agent_id} has no probe (the world needs ProbeMode::On and a population agent)");
                }
                vec![(at_ns, *agent_id, control(command))]
            }
            WorldAction::Withdrawal(w) => {
                let targets = w.targets(&self.meta)?;
                if let Some(&id) = targets.iter().find(|&&id| !self.is_probed(id)) {
                    bail!("withdrawal: agent {id} has no probe (the world needs ProbeMode::On)");
                }
                let start = if w.duration_ns.is_some() {
                    CMD_FREEZE
                } else {
                    CMD_RETIRE
                };
                let mut messages: Vec<(i64, i64, Action)> =
                    targets.iter().map(|&id| (at_ns, id, control(start))).collect();
                if let Some(end) = w.duration_ns.map(|d| at_ns.saturating_add(d)) {
                    if end < self.meta.spec.duration_ns {
                        messages.extend(targets.iter().map(|&id| (end, id, control(CMD_RESUME))));
                    }
                }
                messages
            }
        };
        let mut seq = -1;
        for (i, (t, agent_id, kernel_action)) in messages.into_iter().enumerate() {
            let s = self.kernel.schedule_external(t, agent_id, vec![kernel_action])?;
            if i == 0 {
                seq = s;
            }
        }
        let boundary_ns = self.frontier_ns;
        self.actions.push(ActionRecord {
            boundary_ns,
            at_ns,
            action,
        });
        Ok(InjectAck {
            seq,
            boundary_ns,
            at_ns,
        })
    }

    /// Replays one record of an action log: steps to its boundary and injects its action there.
    ///
    /// # Errors
    /// Fails if the world is already past the boundary of the record, the boundary lies beyond the
    /// horizon, or the action is rejected.
    pub fn apply(&mut self, record: &ActionRecord) -> Result<InjectAck> {
        if record.boundary_ns < self.frontier_ns {
            bail!(
                "action recorded at the boundary {} ns, but the world is already at {} ns",
                record.boundary_ns,
                self.frontier_ns
            );
        }
        if self.step_until(record.boundary_ns) != record.boundary_ns {
            bail!(
                "action recorded at the boundary {} ns, beyond the horizon {} ns",
                record.boundary_ns,
                self.meta.spec.duration_ns
            );
        }
        self.inject(record.at_ns, record.action.clone())
    }

    // ---- fork ---------------------------------------------------------------------------------

    /// Clones the world at the current boundary. The clone continues exactly as the original would
    /// (same queue, same random streams, same log), with an observer and probe statistics of its own,
    /// each starting as a copy of the original's, and a copy of the action log. The observer of the
    /// clone keeps the hashes and the running totals of the original but starts with an empty queue:
    /// what the original queued before the fork and has not drained is the original's to deliver, and
    /// a consumer that drains both worlds sees it once.
    ///
    /// # Errors
    /// Fails only if a probe did not hand over the statistics of its clone, which would be a bug.
    pub fn fork(&self) -> Result<World> {
        let mut kernel = self.kernel.clone();
        // The cloned kernel still points at the original's observer: give it its own copy, without the
        // undrained queue.
        let tap = self.tap.as_ref().map(|t| {
            let mut copy = t.borrow().clone();
            copy.drain();
            Rc::new(RefCell::new(copy))
        });
        if let Some(t) = &tap {
            kernel.set_tap(t.clone() as Rc<RefCell<dyn ExchangeTap>>);
        }
        // Cloning the kernel cloned every probe; each clone left its own cell in the original's.
        let probes = match &self.probes {
            None => None,
            Some(cells) => Some(
                cells
                    .iter()
                    .enumerate()
                    .map(|(id, c)| {
                        c.take_clone()
                            .ok_or_else(|| anyhow!("the probe of agent {id} was not cloned with the kernel"))
                    })
                    .collect::<Result<Vec<_>>>()?,
            ),
        };
        Ok(World {
            kernel,
            tap,
            probes,
            meta: self.meta.clone(),
            symbol: self.symbol.clone(),
            frontier_ns: self.frontier_ns,
            actions: self.actions.clone(),
        })
    }
}
