//! The periodic step: sampling the net queue change of each side and applying it as additions
//! (new orders) or removals (cancels and reductions) at the best level.

use super::*;

impl RestingPopulation {
    pub(super) fn sign(&self, t: i64) -> usize {
        if self.params.v_conditioning {
            v_sign(self.series.iter(), t)
        } else {
            SIGN_ALL
        }
    }

    /// Trade conditioning: `t1` (1) per side iff a trade hit the previous step's best price; `None` when off.
    pub(super) fn roll_trade_flags(&mut self) -> [Option<usize>; 2] {
        if !self.dep_on {
            return [None, None];
        }
        let out = [Some(self.traded[BID] as usize), Some(self.traded[ASK] as usize)];
        for side in [BID, ASK] {
            self.traded[side] = false;
            self.p0[side] = self.best[side].map(|v| v.0);
        }
        out
    }

    pub(super) fn prune_series(&mut self, t: i64) {
        let cutoff = t - V_PRUNE_NS;
        let mut k = 0;
        while k + 1 < self.series.len() && self.series[k + 1].0 <= cutoff {
            k += 1;
        }
        if k > 0 {
            self.series.drain(..k);
        }
    }

    pub(super) fn step_side(
        &mut self,
        side: usize,
        sign: usize,
        tr: Option<usize>,
        t: i64,
        out: &mut Vec<Action>,
    ) -> bool {
        let Some((price, queue)) = self.best[side] else {
            return false;
        };
        if self.step_blocked(side) {
            self.d().steps_blocked[side] += 1;
            if self.ev_pending.is_some_and(|p| p.0 == side) {
                self.ev_skip(SKIP_BLOCKED);
            }
            return false;
        }
        let age = age_of(t, self.last_change[side]);
        {
            let mut d = self.d();
            *d.steps.entry((side, sign, age)).or_insert(0) += 1;
            if let Some(tr) = tr {
                d.steps_by_tr[tr] += 1;
            }
        }
        let inputs = self.params.inputs.clone();
        let bucket = bucket_of(queue);
        let grid: Grid = if self.ev_on {
            if self.ev_ep[side].is_some() {
                self.d().ev_no_draw += 1;
                self.cancel_far(out, side, price);
                self.anchor_dust(out, side, price, None);
                return false;
            }
            if self.ev_pending.is_some_and(|p| p.0 == side) {
                return self.ev_apply(side, price, queue, sign, t, out);
            }
            if let Some(tr) = tr {
                inputs
                    .net_change_ex_event_tr
                    .as_ref()
                    .expect("net_change_ex_event_tr block")[tr_idx(side, sign, age, bucket, tr)]
                .clone()
            } else if self.params.gap_conditioning.is_some() {
                self.gap_grid(side, sign, age, queue)
            } else {
                inputs.net_change_ex_event.as_ref().expect("net_change_ex_event block")[nc_idx(side, sign, age, bucket)]
                    .clone()
            }
        } else if let Some(tr) = tr {
            inputs.net_change_tr.as_ref().expect("net_change_tr block")[tr_idx(side, sign, age, bucket, tr)].clone()
        } else {
            inputs.net_change[nc_idx(side, sign, age, bucket)].clone()
        };
        let u = self.draws.random();
        let delta = draw_net_change(&grid, u, self.params.deposit_scale);
        if self.apply_delta(Level { side, price, queue }, delta, sign, t, out) {
            return true;
        }
        self.cancel_far(out, side, price);
        self.anchor_dust(out, side, price, None);
        false
    }

    pub(super) fn gap_bucket(&self, h: i64) -> usize {
        // indices into bucket_names: A = neutral, fav, adv1, adv2, adv3; B = neutral, fav, adv
        let e = &self.gap_edges2;
        if h <= -e[0] {
            return 1;
        }
        if h < e[0] {
            return 0;
        }
        if e.len() == 1 {
            return 2;
        }
        if h < e[1] {
            return 2;
        }
        if h < e[2] {
            3
        } else {
            4
        }
    }

    pub(super) fn gap_grid(&self, side: usize, sign: usize, age: usize, queue: i64) -> Grid {
        let gap = self.params.gap_conditioning.as_ref().expect("gap_conditioning");
        let qb = bucket_of(queue);
        let mut bucket = 0;
        match self.gap_v_pub {
            None => self.d().gap_without_v_pub += 1,
            Some(v_pub) => {
                if let (Some(b), Some(a)) = (self.best[BID], self.best[ASK]) {
                    let h = (b.0 + a.0 - 2 * v_pub) * if side == BID { 1 } else { -1 };
                    bucket = self.gap_bucket(h);
                }
            }
        }
        self.d().gap_steps[side][bucket] += 1;
        if bucket != 0 {
            if let Some(cell) = gap.cells.get(&(bucket, side, sign, age, qb)) {
                self.d().gap_draws[side][bucket] += 1;
                return cell.clone();
            }
            self.d().gap_fallbacks[side][bucket] += 1;
        }
        self.params
            .inputs
            .net_change_ex_event
            .as_ref()
            .expect("net_change_ex_event block")[nc_idx(side, sign, age, qb)]
        .clone()
    }

    /// Applies a sampled net change `delta` (lots) at the best level: additions become new orders,
    /// removals are taken from the own orders. Returns whether the side was renewed.
    pub(super) fn apply_delta(&mut self, lvl: Level, delta: i64, sign: usize, t: i64, out: &mut Vec<Action>) -> bool {
        let Level { side, price, .. } = lvl;
        self.removed_lots = 0;
        self.added_lots = 0;
        if delta > 0 {
            let lots = delta + self.carry[side];
            if lots < self.min_lots(price) {
                self.carry[side] = lots;
            } else {
                self.carry[side] = 0;
                for size in self.e2(lots, price) {
                    self.submit(
                        out,
                        NewOrder {
                            side,
                            price,
                            qty: size,
                            ep: None,
                            routine: R_STEP,
                            dust: false,
                        },
                    );
                    self.added_lots += size;
                }
            }
        } else if delta < 0 {
            return self.remove_at_touch(lvl, -delta, sign, t, out);
        }
        false
    }

    /// Removes `amount` lots from the own orders at the best level (cancelling or reducing them).
    /// Returns whether the side was renewed because the whole queue was own and was removed.
    pub(super) fn remove_at_touch(
        &mut self,
        lvl: Level,
        amount: i64,
        sign: usize,
        t: i64,
        out: &mut Vec<Action>,
    ) -> bool {
        let Level { side, price, queue } = lvl;
        if self.by_level.get(&(side, price)).is_none() {
            return false;
        }
        let level = self.level_snapshot(side, price);
        let own_total: i64 = level.iter().map(|o| o.qty).sum();
        let mut candidates: Vec<Own> = level
            .iter()
            .rev()
            .filter(|o| !self.cancelling.contains(&o.order_id))
            .copied()
            .collect();
        let mut cancelled: Vec<i64> = Vec::new();
        let mut removed = 0i64;
        let mut reduced = false;
        let mut remaining = amount;
        match self.params.queue_granularity {
            Some(QueueGranularity::LargestReduce) => candidates.sort_by_key(|o| -o.qty),
            Some(QueueGranularity::LargestFit) => {
                let mut sorted = candidates.clone();
                sorted.sort_by_key(|o| -o.qty);
                let mut rest: HashSet<i64> = HashSet::new();
                for own in sorted {
                    if own.qty <= remaining {
                        self.cancel(out, &own, None, true);
                        self.d().qg_cancels += 1;
                        cancelled.push(own.order_id);
                        remaining -= own.qty;
                        removed += own.qty;
                    } else {
                        rest.insert(own.order_id);
                    }
                }
                candidates.retain(|o| rest.contains(&o.order_id));
            }
            None => {}
        }
        for own in candidates {
            if remaining <= 0 {
                break;
            }
            if own.qty <= remaining {
                self.cancel(out, &own, None, true);
                self.d().qg_cancels += 1;
                cancelled.push(own.order_id);
                remaining -= own.qty;
                removed += own.qty;
            } else {
                let new_qty = own.qty - remaining;
                if (new_qty as i128) * (price as i128) < self.params.min_notional_ticks as i128 {
                    self.cancel(out, &own, None, true);
                    self.d().qg_cancels += 1;
                    cancelled.push(own.order_id);
                    removed += own.qty;
                } else {
                    self.reduce(out, &own, new_qty);
                    self.d().qg_reductions += 1;
                    reduced = true;
                    removed += remaining;
                }
                remaining = 0;
            }
        }
        self.removed_lots = removed;
        if removed > 0 {
            let mut d = self.d();
            d.qg_withdrawals += 1;
            if reduced {
                d.qg_withdrawals_with_reduction += 1;
            }
        }
        if own_total > 0 && queue == own_total && amount >= own_total {
            self.renew(side, price, sign, t, out, &cancelled);
            return true;
        }
        false
    }
}
