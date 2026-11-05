//! Response to reference-price events: detection of an event at the start of a step, its
//! skip reasons and the application of the sampled response.

use super::*;

impl RestingPopulation {
    pub(super) fn ev_begin(&mut self, t: i64) {
        for side in [BID, ASK] {
            if let Some((_, end)) = self.ev_ep[side] {
                if t >= end {
                    self.ev_ep[side] = None;
                    self.d().ev_ends[END_HORIZON] += 1;
                }
            }
        }
        let cur = self.ev_cur;
        let p1 = cur.map(|c| c.0);
        if let Some((price, public)) = cur {
            if self.ev_prev_p1.is_none() || p1 != self.ev_prev_p1 {
                let mut d = self.d();
                d.p1_ts.push(t);
                d.p1_price.push(price);
                d.p1_public.push(public);
                d.p1_recv.push(t);
            }
        }
        let p0 = self.ev_prev_p1;
        let prev_best = self.ev_prev_best;
        self.ev_prev_best = Some(self.best);
        self.ev_prev_p1 = p1;
        self.ev_pending = None;
        let (Some(p0), Some(p1)) = (p0, p1) else { return };
        if !is_candidate(p0, p1) {
            return;
        }
        let is_event = self.ev_last_cand_ns.is_none_or(|c| c < t - SEC_NS);
        self.ev_last_cand_ns = Some(t);
        let side = if p1 > p0 { ASK } else { BID };
        let mv = move_of(p0, p1);
        let view = self.best[side];
        let prev_view = prev_best.and_then(|b| b[side]);
        let row_idx = {
            let mut d = self.d();
            d.ev_rows.push(EvRow {
                ts_ns: t,
                p0,
                p1,
                is_event,
                side: SIDES[side],
                mv: MOVES[mv],
                best_price: view.map(|v| v.0),
                best_qty: view.map(|v| v.1),
                prev_best_price: prev_view.map(|v| v.0),
                prev_best_qty: prev_view.map(|v| v.1),
                blocked: false,
                other_renewed: false,
                q: None,
                r: None,
                lots: None,
                status: "not_event",
                reason: None,
            });
            d.ev_rows.len() - 1
        };
        if self.rbm_on {
            self.rbm_cand[side] = Some((t, mv));
        }
        if !is_event {
            return;
        }
        self.d().ev_events[side][mv] += 1;
        self.ev_pending = Some((side, mv, row_idx));
        match (view, prev_view) {
            (None, _) => self.ev_skip(SKIP_EMPTY),
            (Some(v), _) if v.1 == 0 => self.ev_skip(SKIP_EMPTY),
            (_, None) => self.ev_skip(SKIP_NO_PRIOR),
            (_, Some(pv)) if pv.1 == 0 => self.ev_skip(SKIP_NO_PRIOR),
            (Some(v), Some(pv)) if v.0 != pv.0 => self.ev_skip(SKIP_RENEWED),
            _ => {}
        }
    }

    pub(super) fn ev_skip(&mut self, reason: usize) {
        let (_, _, row) = self.ev_pending.take().expect("pending event");
        let mut d = self.d();
        let r = &mut d.ev_rows[row];
        r.status = "skipped";
        r.reason = Some(EV_SKIP_REASONS[reason]);
        r.blocked = reason == SKIP_BLOCKED;
        r.other_renewed = reason == SKIP_OTHER;
        d.ev_skipped[reason] += 1;
    }

    pub(super) fn ev_apply(
        &mut self,
        side: usize,
        price: i64,
        queue: i64,
        sign: usize,
        t: i64,
        out: &mut Vec<Action>,
    ) -> bool {
        let (_, mv, row) = self.ev_pending.take().expect("pending event");
        let grid = self
            .params
            .inputs
            .event_response
            .as_ref()
            .expect("event_response block")[ev_idx(side, mv, bucket_of(queue))]
        .clone();
        let mut r = draw_grid_value(&grid, self.draws.random());
        let raw_r = r;
        if r > 0.0 {
            r *= self.params.deposit_scale;
        }
        let delta = (r * queue as f64 + 0.5).floor() as i64;
        let renewed = self.apply_delta(Level { side, price, queue }, delta, sign, t, out);
        {
            let (removed, added) = (self.removed_lots, self.added_lots);
            let mut d = self.d();
            d.ev_cancelled += removed;
            d.ev_added += added;
            let no_own = delta < 0 && removed == 0;
            let row = &mut d.ev_rows[row];
            row.q = Some(queue);
            row.r = Some(raw_r);
            row.lots = Some(delta);
            if no_own {
                row.status = "applied_no_own_lots";
                d.ev_applied_no_own += 1;
            } else {
                row.status = "applied";
                d.ev_applied += 1;
            }
        }
        if renewed {
            self.d().ev_ends[END_RENEWAL] += 1;
            return true;
        }
        self.ev_ep[side] = Some((price, t + SEC_NS));
        if self.rbm_on {
            self.rbm_ep_move[side] = Some(mv);
        }
        self.cancel_far(out, side, price);
        self.anchor_dust(out, side, price, None);
        false
    }

    pub(super) fn ev_check_episodes(&mut self, new: &[Option<(i64, i64)>; 2]) {
        for side in [BID, ASK] {
            let Some((p_e, _)) = self.ev_ep[side] else { continue };
            let view = new[side];
            if view.is_some_and(|v| v.0 == p_e) {
                continue;
            }
            let cause = match view {
                None => END_RETREAT,
                Some(v) if (v.0 > p_e) == (side == BID) => END_IMPROVEMENT,
                Some(_) => END_RETREAT,
            };
            self.ev_ep[side] = None;
            self.d().ev_ends[cause] += 1;
            if self.rbm_on {
                self.rbm_closing[side] = self.rbm_ep_move[side];
            }
        }
    }
}
