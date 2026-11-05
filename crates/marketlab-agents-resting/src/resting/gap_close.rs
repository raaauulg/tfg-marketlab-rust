//! Closing of the gap left on the opposite side after a renewal, and the follow-up of the order
//! moves it starts.

use super::*;

impl RestingPopulation {
    pub(super) fn close_gap(
        &mut self,
        side: usize,
        oth: usize,
        effective: i64,
        old_touch: i64,
        sign: usize,
        out: &mut Vec<Action>,
    ) {
        self.d().gap_closes[oth] += 1;
        self.ep_gap[side] = true;
        let new_price = if side == BID { effective + 1 } else { effective - 1 };
        let grid = self.params.inputs.q2[ss_idx(oth, sign)].clone();
        let size = draw_q2_lots(&grid, self.draws.random(), self.params.deposit_scale);
        let m = self.min_lots(new_price);
        let touch: Vec<Own> = self
            .level_snapshot(oth, old_touch)
            .into_iter()
            .filter(|o| !self.cancelling.contains(&o.order_id) && !self.deferred_old.contains(&o.order_id))
            .collect();
        let mut need = size;
        let move_id = self.next_move;
        self.next_move += 1;
        let mut mv = Move {
            ep: side,
            surplus: Vec::new(),
            open: 0,
        };
        let mut surplus: Vec<Own> = Vec::new();
        let mut suppressed_move = false;
        for own in touch {
            let moved = own.qty.min(need);
            if moved >= m {
                let order = NewOrder {
                    side: oth,
                    price: new_price,
                    qty: moved,
                    ep: Some(side),
                    routine: R_RULE7,
                    dust: false,
                };
                match self.submit(out, order) {
                    Some(cid) => {
                        self.move_of.insert(cid, (move_id, own.order_id));
                        self.deferred_old.insert(own.order_id);
                        mv.open += 1;
                    }
                    None => suppressed_move = true,
                }
                need -= moved;
            } else {
                surplus.push(own);
            }
        }
        for lots in self.e2(need, new_price) {
            self.submit(
                out,
                NewOrder {
                    side: oth,
                    price: new_price,
                    qty: lots,
                    ep: Some(side),
                    routine: R_RULE7,
                    dust: false,
                },
            );
        }
        if mv.open > 0 {
            mv.surplus = surplus.iter().map(|o| o.order_id).collect();
            for id in &mv.surplus {
                self.deferred_old.insert(*id);
            }
            self.moves.insert(move_id, mv);
        } else if !suppressed_move {
            for own in &surplus {
                self.cancel(out, own, Some(side), true);
            }
        }
        let dust: Vec<Own> = self
            .live
            .values()
            .filter(|o| o.side == oth && o.dust)
            .copied()
            .collect();
        for own in dust {
            if !self.cancelling.contains(&own.order_id) && !self.deferred_old.contains(&own.order_id) {
                self.cancel(out, &own, Some(side), true);
            }
        }
        self.anchor_dust(out, oth, new_price, Some(side));
    }

    pub(super) fn move_accepted(&mut self, cid: &Arc<str>, out: &mut Vec<Action>) {
        let Some((mid, old_id)) = self.move_of.remove(cid) else {
            return;
        };
        let (ep, ids) = {
            let mv = self.moves.get_mut(&mid).expect("move");
            mv.open -= 1;
            let mut ids = vec![old_id];
            ids.append(&mut mv.surplus);
            let ep = mv.ep;
            if mv.open == 0 {
                self.moves.remove(&mid);
            }
            (ep, ids)
        };
        for id in ids {
            self.deferred_old.remove(&id);
            if let Some(own) = self.live.get(&id).copied() {
                if !self.cancelling.contains(&id) {
                    self.cancel(out, &own, Some(ep), false);
                }
            }
        }
    }

    pub(super) fn move_failed(&mut self, cid: &Arc<str>) {
        let Some((mid, old_id)) = self.move_of.remove(cid) else {
            return;
        };
        let mv = self.moves.get_mut(&mid).expect("move");
        mv.open -= 1;
        self.deferred_old.remove(&old_id);
        if mv.open == 0 {
            let mv = self.moves.remove(&mid).unwrap();
            for id in mv.surplus {
                self.deferred_old.remove(&id);
            }
        }
    }
}
