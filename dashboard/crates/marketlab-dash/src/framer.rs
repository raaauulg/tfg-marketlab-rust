//! The framer of one feed: turns what the observer of a world queued in each quantum, and the book at
//! each quantum boundary, into `f` frames.
//!
//! * `l1`: the touch at the end of every quantum.
//! * `book`: the level changes of the quantum merged by `(side, price)` (the last change of a level
//!   wins). A key frame lists the complete book at the end of its first quantum instead.
//! * `tr`: every trade, never merged, with the touch just before it and the groups of taker and maker.
//! * `ref`: the prints of the first reference feed.
//! * `flow`: order messages per group and kind (submit, cancel, amend; rejections).
//!
//! The framer keeps a mirror of the book built only from what it emitted. At every key frame (and, on
//! request, at every quantum) it compares the mirror with the book of the kernel: a difference means the
//! emitted stream would not rebuild the book, and is an error of the session.
//!
//! A frame holds consecutive quanta. The framer never decides when a frame ends: the caller flushes it
//! (and must flush before a key frame, which always starts a frame of its own).

use crate::wire::{
    self, Bin, BookRows, Flow, Frame, Refs, Slow, Trades, DESK_GROUP, EMPTY_PRICE, L1, NO_GROUP, SEEDED_GROUP,
};
use anyhow::{bail, ensure, Result};
use marketlab_core::engine::OrderBook;
use marketlab_core::kernel::CallKind;
use marketlab_core::types::Side;
use marketlab_host::runner::INITIAL_LIQUIDITY_AGENT_ID;
use marketlab_live::tap::{call_kind_index, TapBatch};
use marketlab_live::{merge_deltas, WorldMeta};
use std::collections::BTreeMap;

/// How the agents and prices of a world map onto the columns of its feed.
#[derive(Clone, Debug)]
pub struct Layout {
    /// Absolute price, in ticks, the `_i32` prices are offsets from.
    pub price_base: i64,
    /// Group id of every population agent, by agent id.
    pub group_of_agent: Vec<u8>,
    /// Agent id of the first seat (seats follow the population).
    pub first_seat_id: i64,
    /// Number of seats.
    pub n_seats: usize,
    /// Number of population groups (group ids `0..n_groups`; the reserved ids 253-255 come on top).
    pub n_groups: usize,
    /// Index of the reference feed whose prints go to `ref`.
    pub ref_feed: u16,
}

impl Layout {
    /// The layout of a world.
    ///
    /// # Errors
    /// Fails if the world has more groups than a `u8` group id can name.
    pub fn of(meta: &WorldMeta) -> Result<Layout> {
        let n_groups = meta.groups.len();
        let n_seats = meta.seat_ids.len();
        ensure!(
            n_groups < usize::from(DESK_GROUP),
            "{n_groups} groups do not fit below the reserved group ids"
        );
        Ok(Layout {
            price_base: meta.start_price_ticks,
            group_of_agent: meta.group_of_agent.iter().map(|&g| g as u8).collect(),
            first_seat_id: meta.n_agents as i64,
            n_seats,
            n_groups,
            ref_feed: 0,
        })
    }

    /// Group id of an agent: its population group, [`DESK_GROUP`] for a seat, [`SEEDED_GROUP`] for the
    /// owner of the initial liquidity, [`NO_GROUP`] otherwise.
    pub fn group(&self, agent_id: i64) -> u8 {
        if let Ok(i) = usize::try_from(agent_id) {
            if let Some(&g) = self.group_of_agent.get(i) {
                return g;
            }
        }
        if self.is_seat(agent_id) {
            DESK_GROUP
        } else if agent_id == INITIAL_LIQUIDITY_AGENT_ID {
            SEEDED_GROUP
        } else {
            NO_GROUP
        }
    }

    /// Slot of a group id in a dense table of `n_groups + 3` entries (the reserved ids last).
    fn slot(&self, g: u8) -> usize {
        if usize::from(g) < self.n_groups {
            usize::from(g)
        } else {
            self.n_groups + usize::from(g.saturating_sub(DESK_GROUP)).min(2)
        }
    }

    fn group_of_slot(&self, s: usize) -> u8 {
        if s < self.n_groups {
            s as u8
        } else {
            DESK_GROUP + (s - self.n_groups) as u8
        }
    }

    /// Whether an agent id is a seat of the desk.
    pub fn is_seat(&self, agent_id: i64) -> bool {
        agent_id >= self.first_seat_id && agent_id < self.first_seat_id + self.n_seats as i64
    }

    /// An absolute price as an offset from `price_base`.
    ///
    /// # Errors
    /// Fails if the offset does not fit an `i32`.
    pub fn offset(&self, price: i64) -> Result<i32> {
        let d = price - self.price_base;
        match i32::try_from(d) {
            Ok(v) if v != EMPTY_PRICE => Ok(v),
            _ => bail!("price {price} is too far from the price base {}", self.price_base),
        }
    }

    fn offset_or_empty(&self, price: Option<i64>) -> Result<i32> {
        price.map_or(Ok(EMPTY_PRICE), |p| self.offset(p))
    }
}

fn side_code(side: Side) -> i8 {
    match side {
        Side::Buy => 1,
        Side::Sell => -1,
    }
}

/// A frame being filled.
#[derive(Default)]
struct Open {
    q0: u64,
    n: u32,
    key: bool,
    l1: L1,
    book: BookRows,
    tr: Trades,
    refs: Refs,
    flow: Flow,
    slow: Option<Slow>,
}

/// The framer of one feed. See the module documentation.
pub struct Framer {
    layout: Layout,
    feed: u8,
    /// Instrument of the feed whose book this framer mirrors (`None` = instrument `0`, written as absent).
    inst: Option<u8>,
    bids: BTreeMap<i64, i64>,
    asks: BTreeMap<i64, i64>,
    open: Option<Open>,
    check_every_quantum: bool,
    /// Scratch: calls per group and kind in the current quantum.
    flow_scratch: Vec<[u32; 4]>,
    /// Number of book self-checks passed.
    pub checks: u64,
}

impl Framer {
    /// A framer whose mirror starts as `book` (the book at `t = 0`, which holds the initial liquidity
    /// that the observer never sees).
    pub fn new(layout: Layout, feed: u8, book: &OrderBook) -> Framer {
        let mut f = Framer {
            flow_scratch: vec![[0; 4]; layout.n_groups + 3],
            layout,
            feed,
            inst: None,
            bids: BTreeMap::new(),
            asks: BTreeMap::new(),
            open: None,
            check_every_quantum: false,
            checks: 0,
        };
        for l in book.bid_levels() {
            f.bids.insert(l.price, l.quantity);
        }
        for l in book.ask_levels() {
            f.asks.insert(l.price, l.quantity);
        }
        f
    }

    /// The framer of another instrument of the feed (protocol draft 7, `inst`): its frames say so. A world
    /// with a second book of its own (an endogenous perpetual) frames each book with a framer of its own;
    /// instrument `0` is the default and is never written.
    pub fn for_instrument(mut self, inst: u8) -> Framer {
        self.inst = (inst != 0).then_some(inst);
        self
    }

    /// Compares the mirror with the book at every quantum, not only at key frames (for the tests).
    pub fn set_check_every_quantum(&mut self, on: bool) {
        self.check_every_quantum = on;
    }

    /// The layout of the feed.
    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    /// Number of quanta in the frame being filled.
    pub fn open_quanta(&self) -> u32 {
        self.open.as_ref().map_or(0, |o| o.n)
    }

    /// One past the last quantum of the frame being filled, if any.
    pub fn open_end(&self) -> Option<u64> {
        self.open.as_ref().map(|o| o.q0 + u64::from(o.n))
    }

    fn check_mirror(&mut self, q: u64, book: &OrderBook) -> Result<()> {
        let bids = book.bid_levels();
        let asks = book.ask_levels();
        let same_bids = bids.len() == self.bids.len()
            && bids
                .iter()
                .zip(self.bids.iter().rev())
                .all(|(l, (&p, &qty))| l.price == p && l.quantity == qty);
        let same_asks = asks.len() == self.asks.len()
            && asks
                .iter()
                .zip(self.asks.iter())
                .all(|(l, (&p, &qty))| l.price == p && l.quantity == qty);
        if !(same_bids && same_asks) {
            bail!(
                "book self-check failed at the end of quantum {q}: the emitted rows give {} bid and {} ask levels, \
                 the kernel holds {} and {}",
                self.bids.len(),
                self.asks.len(),
                bids.len(),
                asks.len()
            );
        }
        self.checks += 1;
        Ok(())
    }

    /// Adds quantum `q`: `batch` is what the observer queued during it and `book` the book at its end.
    /// With `key`, the quantum starts a key frame (the caller must have flushed the previous frame).
    ///
    /// # Errors
    /// Fails if the quantum does not follow the frame being filled, a key frame does not start a frame,
    /// a price does not fit its column, or the book self-check fails.
    pub fn add_quantum(&mut self, q: u64, batch: &TapBatch, book: &OrderBook, key: bool) -> Result<()> {
        match &self.open {
            None => {
                self.open = Some(Open {
                    q0: q,
                    key,
                    ..Open::default()
                })
            }
            Some(o) => {
                ensure!(!key, "a key frame must start a frame of its own (quantum {q})");
                ensure!(
                    q == o.q0 + u64::from(o.n),
                    "quantum {q} does not follow the frame [{}, {})",
                    o.q0,
                    o.q0 + u64::from(o.n)
                );
            }
        }
        let layout = self.layout.clone();
        // the mirror follows every change, emitted as rows or rebuilt by the key frame
        let merged = merge_deltas(&batch.deltas);
        for d in &merged {
            let side = match d.side {
                Side::Buy => &mut self.bids,
                Side::Sell => &mut self.asks,
            };
            if d.qty == 0 {
                side.remove(&d.price);
            } else {
                side.insert(d.price, d.qty);
            }
        }
        if key || self.check_every_quantum {
            self.check_mirror(q, book)?;
        }
        let open = self.open.as_mut().expect("opened above");
        let k = open.n;
        let k16 = u16::try_from(k)?;
        let rows = &mut open.book;
        if key {
            for (&p, &qty) in self.bids.iter().rev() {
                wire::push(&mut rows.k_u16, 0u16);
                wire::push(&mut rows.s_i8, 1i8);
                wire::push(&mut rows.p_i32, layout.offset(p)?);
                wire::push(&mut rows.q_f64, qty as f64);
            }
            for (&p, &qty) in &self.asks {
                wire::push(&mut rows.k_u16, 0u16);
                wire::push(&mut rows.s_i8, -1i8);
                wire::push(&mut rows.p_i32, layout.offset(p)?);
                wire::push(&mut rows.q_f64, qty as f64);
            }
        } else {
            for d in &merged {
                wire::push(&mut rows.k_u16, k16);
                wire::push(&mut rows.s_i8, side_code(d.side));
                wire::push(&mut rows.p_i32, layout.offset(d.price)?);
                wire::push(&mut rows.q_f64, d.qty as f64);
            }
        }

        // touch at the end of the quantum
        let bb = book.best_bid();
        let ba = book.best_ask();
        wire::push(&mut open.l1.bb_i32, layout.offset_or_empty(bb)?);
        wire::push(
            &mut open.l1.bq_f64,
            bb.map_or(0, |p| book.level_quantity(Side::Buy, p)) as f64,
        );
        wire::push(&mut open.l1.ba_i32, layout.offset_or_empty(ba)?);
        wire::push(
            &mut open.l1.aq_f64,
            ba.map_or(0, |p| book.level_quantity(Side::Sell, p)) as f64,
        );

        for t in &batch.trades {
            let tr = &mut open.tr;
            wire::push(&mut tr.ts_f64, t.time_ns as f64);
            wire::push(&mut tr.p_i32, layout.offset(t.price)?);
            wire::push(&mut tr.q_f64, t.qty as f64);
            wire::push(&mut tr.a_i8, side_code(t.aggressor));
            wire::push(&mut tr.tg_u8, layout.group(t.taker_agent));
            wire::push(&mut tr.mg_u8, layout.group(t.maker_agent));
            wire::push(&mut tr.pb_i32, layout.offset_or_empty(t.pre.bid)?);
            wire::push(&mut tr.pa_i32, layout.offset_or_empty(t.pre.ask)?);
            let mut fl = 0u8;
            if layout.is_seat(t.taker_agent) || layout.is_seat(t.maker_agent) {
                fl |= wire::FLAG_OWN_SEAT;
            }
            if layout.is_seat(t.taker_agent) {
                fl |= wire::FLAG_INJECTED;
            }
            wire::push(&mut tr.fl_u8, fl);
        }

        for p in batch.prints.iter().filter(|p| p.feed == layout.ref_feed) {
            wire::push(&mut open.refs.ts_f64, p.time_ns as f64);
            wire::push(&mut open.refs.p_i32, layout.offset(p.price)?);
            wire::push(&mut open.refs.s_i8, p.sign);
        }

        // order flow by requester group; the exchange's withdrawal of the initial liquidity is no request
        self.flow_scratch.fill([0; 4]);
        let kinds = [
            (CallKind::Submit, wire::FLOW_SUBMIT),
            (CallKind::Cancel, wire::FLOW_CANCEL),
            (CallKind::Amend, wire::FLOW_AMEND),
        ];
        for (agent, counts) in batch.flow.by_agent.iter().enumerate() {
            let s = layout.slot(layout.group(agent as i64));
            for (kind, code) in kinds {
                self.flow_scratch[s][usize::from(code)] += counts[call_kind_index(kind)] as u32;
            }
        }
        let seeded = layout.slot(SEEDED_GROUP);
        for (kind, code) in kinds {
            self.flow_scratch[seeded][usize::from(code)] += batch.flow.other[call_kind_index(kind)] as u32;
        }
        for r in &batch.rejections {
            self.flow_scratch[layout.slot(layout.group(r.agent))][usize::from(wire::FLOW_REJECT)] += 1;
        }
        for (s, counts) in self.flow_scratch.iter().enumerate() {
            let g = layout.group_of_slot(s);
            for (kind, &c) in counts.iter().enumerate() {
                if c > 0 {
                    wire::push(&mut open.flow.k_u16, k16);
                    wire::push(&mut open.flow.g_u8, g);
                    wire::push(&mut open.flow.kind_u8, kind as u8);
                    wire::push(&mut open.flow.c_u32, c);
                }
            }
        }
        open.n += 1;
        Ok(())
    }

    /// Attaches the slow block to the frame being filled (it belongs to its last quantum).
    ///
    /// # Errors
    /// Fails if no frame is being filled.
    pub fn attach_slow(&mut self, slow: Slow) -> Result<()> {
        let Some(open) = self.open.as_mut() else {
            bail!("no frame to attach the slow block to");
        };
        open.slow = Some(slow);
        Ok(())
    }

    /// Closes the frame being filled and returns it, or `None` if there is none.
    pub fn flush(&mut self) -> Option<Frame> {
        let o = self.open.take()?;
        let some = |b: &Bin| !b.is_empty();
        let mut book = o.book;
        book.key = o.key.then_some(true);
        let has_book = o.key || some(&book.k_u16);
        Some(Frame {
            t: "f".into(),
            feed: self.feed,
            inst: self.inst,
            q0: o.q0,
            n: o.n,
            l1: o.l1,
            book: has_book.then_some(book),
            tr: some(&o.tr.ts_f64).then_some(o.tr),
            refs: some(&o.refs.ts_f64).then_some(o.refs),
            flow: some(&o.flow.k_u16).then_some(o.flow),
            slow: o.slow,
            due_ms: None,
        })
    }
}
