//! Order actions: submitting, cancelling and reducing orders, the anchoring dust orders and the
//! cancellation of far-away liquidity.

use super::*;

impl RestingPopulation {
    pub(super) fn e2(&mut self, lots: i64, price: i64) -> Vec<i64> {
        let m = self.min_lots(price);
        let params = self.params.clone();
        e2_sizes_for(lots, price, &mut self.draws, &params.inputs.e2_grid, params.inverse, m)
    }

    /// Sends a post-only GTC limit order described by `o`; returns its client order id, or `None`
    /// if the quote bound suppressed it.
    pub(super) fn submit(&mut self, out: &mut Vec<Action>, o: NewOrder) -> Option<Arc<str>> {
        let NewOrder {
            side,
            price,
            qty,
            ep,
            routine,
            dust,
        } = o;
        let routine = if dust { R_DUST } else { routine };
        if self.va_on {
            if let Some((cap, floor)) = self.va_bound {
                if if side == BID { price > cap } else { price < floor } {
                    self.va_supp_n += 1;
                    let mut d = self.d();
                    d.va_supp_routine[routine][0] += 1;
                    d.va_supp_routine[routine][1] += qty;
                    d.va_supp_side[side][0] += 1;
                    d.va_supp_side[side][1] += qty;
                    return None;
                }
            }
        }
        self.counter += 1;
        let cid: Arc<str> = Arc::from(format!("i5-{}-{}", self.agent_id, self.counter));
        out.push(Action::Submit(Box::new(SubmitOrder {
            client_order_id: cid.clone(),
            symbol: self.symbol.clone(),
            side: if side == BID { Side::Buy } else { Side::Sell },
            otype: OrderType::Limit,
            quantity: qty,
            price: Some(price),
            stop_price: None,
            time_in_force: Some(TimeInForce::Gtc),
            post_only: true,
            stp_mode: None,
        })));
        self.pending.insert(
            cid.clone(),
            Pend {
                side,
                price,
                qty,
                dust,
                routine,
            },
        );
        {
            let mut d = self.d();
            d.adds_by_routine[routine] += 1;
            d.adds[side][0] += 1;
            d.adds[side][1] += qty;
        }
        if let Some(e) = ep {
            self.track(TKey::S(cid.clone()), e);
        }
        Some(cid)
    }

    pub(super) fn cancel(&mut self, out: &mut Vec<Action>, own: &Own, ep: Option<usize>, touch: bool) {
        out.push(Action::Cancel {
            symbol: self.symbol.clone(),
            order_id: own.order_id,
        });
        self.cancelling.insert(own.order_id);
        {
            let mut d = self.d();
            d.cancels[own.side][0] += 1;
            d.cancels[own.side][2] += own.qty;
        }
        if touch {
            self.flag_touch(own);
        }
        if let Some(e) = ep {
            self.track(TKey::C(own.order_id), e);
        }
    }

    pub(super) fn va_begin(&mut self, out: &mut Vec<Action>) {
        let Some((cap, floor)) = self.va_bound else {
            self.d().va_steps_without += 1;
            return;
        };
        self.d().va_steps_with += 1;
        let mut outside = false;
        let snapshot: Vec<Own> = self.live.values().rev().copied().collect();
        for own in snapshot {
            if if own.side == BID {
                own.price > cap
            } else {
                own.price < floor
            } {
                outside = true;
                if self.cancelling.contains(&own.order_id) || self.deferred_old.contains(&own.order_id) {
                    continue;
                }
                self.cancel(out, &own, None, true);
                let mut d = self.d();
                d.va_cancels[own.side][0] += 1;
                d.va_cancels[own.side][1] += own.qty;
            }
        }
        if outside {
            self.d().va_steps_outside += 1;
        }
    }

    pub(super) fn reduce(&mut self, out: &mut Vec<Action>, own: &Own, new_qty: i64) {
        out.push(Action::Amend {
            symbol: self.symbol.clone(),
            order_id: own.order_id,
            new_quantity: Some(new_qty),
            new_price: None,
        });
        self.cancelling.insert(own.order_id);
        {
            let mut d = self.d();
            d.cancels[own.side][1] += 1;
            d.cancels[own.side][2] += own.qty - new_qty;
        }
        self.flag_touch(own);
    }

    pub(super) fn flag_touch(&mut self, own: &Own) {
        if let Some((p, _)) = self.best[own.side] {
            if p == own.price {
                self.touch_flag.insert(own.order_id);
            }
        }
    }

    pub(super) fn anchor_dust(&mut self, out: &mut Vec<Action>, side: usize, best: i64, ep: Option<usize>) {
        let sign = if side == BID { -1 } else { 1 };
        for (k, target) in DUST_TICKS.iter().zip(self.params.inputs.dust_lots[side]) {
            let price = best + sign * k;
            if price < 1 {
                continue;
            }
            let missing = target - self.own_active_at(side, price);
            if missing >= self.min_lots(price) {
                self.submit(
                    out,
                    NewOrder {
                        side,
                        price,
                        qty: missing,
                        ep,
                        routine: R_DUST,
                        dust: true,
                    },
                );
            }
        }
    }

    pub(super) fn cancel_far(&mut self, out: &mut Vec<Action>, side: usize, best: i64) {
        let levels: Vec<(usize, i64)> = self.by_level.keys().collect();
        for (lside, price) in levels {
            if lside != side {
                continue;
            }
            let behind = if side == BID { best - price } else { price - best };
            if behind > DUST_TICKS[1] {
                for own in self.level_snapshot(lside, price) {
                    if !self.cancelling.contains(&own.order_id) {
                        self.cancel(out, &own, None, true);
                    }
                }
            }
        }
    }
}
