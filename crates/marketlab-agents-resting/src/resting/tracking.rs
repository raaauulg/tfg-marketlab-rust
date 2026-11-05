//! Bookkeeping of the agent's own orders: confirmed orders by level, order-key tracking for
//! open episodes, and the per-level quantity queries.

use super::*;

impl RestingPopulation {
    pub(super) fn recent_pop(&mut self, id: i64) -> Option<Own> {
        let pos = self.recent_canceled.iter().position(|(k, _)| *k == id)?;
        self.recent_canceled.remove(pos).map(|(_, o)| o)
    }

    pub(super) fn log_touch_cancel(&self, ts: i64, own: &Own, lots: i64) {
        let mut d = self.d();
        d.tc_ts.push(ts);
        d.tc_side.push(own.side as i8);
        d.tc_price.push(own.price);
        d.tc_lots.push(lots);
    }

    pub(super) fn add_live(&mut self, own: Own) {
        self.live.insert(own.order_id, own);
        let n = self.live.len() as i64;
        {
            let mut d = self.d();
            if n > d.max_open {
                d.max_open = n;
            }
        }
        self.by_level
            .get_or_insert_with((own.side, own.price), OMap::new)
            .insert(own.order_id, ());
    }

    pub(super) fn drop_live(&mut self, own: &Own) {
        self.live.remove(&own.order_id);
        self.cancelling.remove(&own.order_id);
        self.deferred_old.remove(&own.order_id);
        let key = (own.side, own.price);
        if let Some(level) = self.by_level.get_mut(&key) {
            level.remove(&own.order_id);
            if level.is_empty() {
                self.by_level.remove(&key);
            }
        }
    }

    pub(super) fn track(&mut self, key: TKey, side: usize) {
        self.key_side.insert(key, side);
        self.ep_out[side] += 1;
    }

    pub(super) fn resolve(&mut self, key: &TKey, t: i64) {
        if let Some(side) = self.key_side.remove(key) {
            self.ep_out[side] -= 1;
            self.ep_last[side] = self.ep_last[side].max(t);
        }
    }

    pub(super) fn level_orders(&self, side: usize, price: i64) -> impl DoubleEndedIterator<Item = &Own> + '_ {
        self.by_level.get(&(side, price)).into_iter().flat_map(move |lvl| {
            lvl.keys()
                .map(move |id| self.live.get(&id).expect("level order is live"))
        })
    }

    pub(super) fn level_snapshot(&self, side: usize, price: i64) -> Vec<Own> {
        match self.by_level.get(&(side, price)) {
            None => Vec::new(),
            Some(lvl) => lvl
                .keys()
                .map(|id| *self.live.get(&id).expect("level order is live"))
                .collect(),
        }
    }

    pub(super) fn own_live_at(&self, side: usize, price: i64) -> i64 {
        self.level_orders(side, price).map(|o| o.qty).sum()
    }

    pub(super) fn own_vanishing_at(&self, side: usize, price: i64) -> i64 {
        self.level_orders(side, price)
            .filter(|o| o.dust || self.cancelling.contains(&o.order_id))
            .map(|o| o.qty)
            .sum()
    }

    pub(super) fn own_staying_at(&self, side: usize, price: i64) -> i64 {
        self.level_orders(side, price)
            .filter(|o| !o.dust && !self.cancelling.contains(&o.order_id))
            .map(|o| o.qty)
            .sum()
    }

    pub(super) fn own_cancelling_at(&self, side: usize, price: i64) -> i64 {
        self.level_orders(side, price)
            .filter(|o| self.cancelling.contains(&o.order_id))
            .map(|o| o.qty)
            .sum()
    }

    pub(super) fn step_blocked(&self, side: usize) -> bool {
        let o = other(side);
        self.ep_open[side] || (self.ep_open[o] && self.ep_gap[o])
    }

    pub(super) fn own_active_at(&self, side: usize, price: i64) -> i64 {
        let mut total: i64 = self
            .level_orders(side, price)
            .filter(|o| !self.cancelling.contains(&o.order_id) && !self.deferred_old.contains(&o.order_id))
            .map(|o| o.qty)
            .sum();
        for p in self.pending.values() {
            if p.side == side && p.price == price {
                total += p.qty;
            }
        }
        total
    }

    #[inline]
    pub(super) fn min_lots(&self, price: i64) -> i64 {
        min_lots(self.params.min_notional_ticks, price)
    }
}
