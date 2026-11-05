//! Renewal of a side whose best level was exhausted or retreated.

use super::*;

impl RestingPopulation {
    pub(super) fn renewal_rows(&self, side: usize, sign: usize, t: i64) -> Rows {
        if self.rbm_on {
            let mv = self.rbm_move(side, t);
            self.d().rbm_renewals[side][mv] += 1;
            if mv != RBM_NONE {
                if let Some(by_move) = &self.params.renewal_by_move {
                    if let Some(rows) = by_move.cells.get(&(mv, side, sign)) {
                        return rows.clone();
                    }
                    self.d().rbm_fallbacks[side][mv] += 1;
                }
            }
        }
        let inputs = &self.params.inputs;
        if self.observed_renewal {
            inputs.renewal_observed.as_ref().expect("renewal_observed block")[ss_idx(side, sign)].clone()
        } else {
            inputs.renewal[ss_idx(side, sign)].clone()
        }
    }

    pub(super) fn rbm_move(&self, side: usize, t: i64) -> usize {
        let mv = if self.ev_ep[side].is_some() {
            self.rbm_ep_move[side]
        } else {
            self.rbm_closing[side]
        };
        if let Some(m) = mv {
            return m;
        }
        if let Some((tc, m)) = self.rbm_cand[side] {
            if t - tc <= SEC_NS {
                return m;
            }
        }
        RBM_NONE
    }

    pub(super) fn renew(
        &mut self,
        side: usize,
        prev_best: i64,
        sign: usize,
        t: i64,
        out: &mut Vec<Action>,
        extra_cancels: &[i64],
    ) {
        let oth = other(side);
        let mark = out.len();
        let supp_mark = self.va_supp_n;
        self.ep_gap[side] = false;
        for id in extra_cancels {
            self.track(TKey::C(*id), side);
        }
        // (1) the own dust of the side (by origin)
        let dust: Vec<Own> = self
            .live
            .values()
            .filter(|o| o.side == side && o.dust)
            .copied()
            .collect();
        for own in dust {
            if !self.cancelling.contains(&own.order_id) {
                self.cancel(out, &own, Some(side), true);
            }
        }
        // (2) one draw of the observation (jump, new queue)
        let rows = self.renewal_rows(side, sign, t);
        let (x, q_u, _) = draw_renewal_row(&rows, self.draws.random());
        let step = if side == BID { -1 } else { 1 };
        let mut price = prev_best + step * x.max(1);
        let mut joined: Option<i64> = None;
        for (&lp, &lq) in self.book[side].iter() {
            if lq - self.own_vanishing_at(side, lp) <= 0 {
                continue;
            }
            if side == BID {
                if price <= lp && lp < prev_best && joined.is_none_or(|j| lp > j) {
                    joined = Some(lp);
                }
            } else if prev_best < lp && lp <= price && joined.is_none_or(|j| lp < j) {
                joined = Some(lp);
            }
        }
        if let Some(j) = joined {
            price = j;
        }
        let opposite = self.best[oth];
        if let Some(o) = opposite {
            price = if side == BID {
                price.min(o.0 - 1)
            } else {
                price.max(o.0 + 1)
            };
        }
        price = price.max(1);
        // (3) an order of another agent strictly better than the rule price: no new queue
        let view = self.best[side];
        let mut effective = price;
        let mut formed = true;
        if let Some(v) = view.filter(|v| {
            (if side == BID { v.0 > price } else { v.0 < price }) && v.1 - self.own_cancelling_at(side, v.0) > 0
        }) {
            formed = false;
            effective = v.0;
        } else if self.own_staying_at(side, price) > 0
            && self.book[side].get(&price).copied().unwrap_or(0) - self.own_live_at(side, price) <= 0
        {
            formed = false;
        }
        if formed {
            self.d().renewals[side] += 1;
            let lots = renewal_queue_lots(q_u, self.params.deposit_scale);
            for size in self.e2(lots, price) {
                self.submit(
                    out,
                    NewOrder {
                        side,
                        price,
                        qty: size,
                        ep: Some(side),
                        routine: R_RENEWAL,
                        dust: false,
                    },
                );
            }
        }
        self.anchor_dust(out, side, effective, Some(side));
        // (4) rule 7: close the gap on the other side
        if let Some(o) = opposite {
            let spread = if side == BID { o.0 - effective } else { effective - o.0 };
            if spread >= 2 {
                self.close_gap(side, oth, effective, o.0, sign, out);
            }
        }
        if out.len() > mark || !extra_cancels.is_empty() || self.va_supp_n != supp_mark {
            self.carry[side] = 0;
            self.ep_open[side] = true;
            self.ep_last[side] = self.ep_last[side].max(t);
        }
        if self.ep_out[side] == 0 {
            self.ep_open[side] = false;
        }
    }
}
