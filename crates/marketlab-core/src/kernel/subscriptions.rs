//! Subscription bookkeeping: L2 windowed delivery
//! and L1 minimum-interval records. Subscriber ORDER lists live in the kernel.

use super::actions::{MarketDataKind, Subscribe};
use crate::fxhash::FxHashMap;
use crate::types::L2Delta;
use std::sync::Arc;

const NS_PER_MS: i64 = 1_000_000;

#[derive(Clone, Debug)]
struct L2State {
    symbol: Arc<str>,
    interval_ns: i64,
    last_delivery_ns: Option<i64>,
    pending: Vec<Arc<L2Delta>>,
}

#[derive(Clone, Debug, Default)]
struct AgentSubs {
    l2: Vec<L2State>,
    /// `(symbol, kind)` of the L1/TRADES subscriptions (membership only).
    other: Vec<(Arc<str>, MarketDataKind)>,
    l1_min_interval_ns: i64,
    l1_last: Vec<(Arc<str>, i64)>,
}

/// `True` when `t` is due against the last delivery window rule.
fn crosses_window(t: i64, last: Option<i64>, interval_ns: i64) -> bool {
    match last {
        None => true,
        Some(l) => t == l || t.div_euclid(interval_ns) != l.div_euclid(interval_ns),
    }
}

/// Per-agent subscription state: L2 windows and buffers, L1 minimum-interval records.
#[derive(Clone, Debug, Default)]
pub struct SubscriptionBook {
    agents: FxHashMap<i64, AgentSubs>,
}

impl SubscriptionBook {
    /// Creates an empty book.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers `action`, replacing a prior record of the same key; an L2 (re)subscription
    /// starts clean (no inherited last-delivery memory or pending buffer).
    ///
    /// # Panics
    /// If an L2 subscription has no `interval_ms`.
    pub fn subscribe(&mut self, agent_id: i64, action: &Subscribe) {
        let a = self.agents.entry(agent_id).or_default();
        match action.kind {
            MarketDataKind::L2 => {
                let interval_ns = action.interval_ms.expect("L2 needs interval_ms") * NS_PER_MS;
                let st = L2State {
                    symbol: action.symbol.clone(),
                    interval_ns,
                    last_delivery_ns: None,
                    pending: Vec::new(),
                };
                match a.l2.iter_mut().find(|s| s.symbol == action.symbol) {
                    Some(slot) => *slot = st,
                    None => a.l2.push(st),
                }
            }
            kind => {
                if !a.other.iter().any(|(s, k)| *s == action.symbol && *k == kind) {
                    a.other.push((action.symbol.clone(), kind));
                }
            }
        }
    }

    /// Removes the subscription of `kind` to `symbol`, dropping any pending L2 buffer.
    pub fn unsubscribe(&mut self, agent_id: i64, symbol: &str, kind: MarketDataKind) {
        let Some(a) = self.agents.get_mut(&agent_id) else {
            return;
        };
        match kind {
            MarketDataKind::L2 => a.l2.retain(|s| &*s.symbol != symbol),
            k => {
                a.other.retain(|(s, kk)| !(&**s == symbol && *kk == k));
                if k == MarketDataKind::L1 {
                    a.l1_last.retain(|(s, _)| &**s != symbol);
                }
            }
        }
    }

    /// Whether the agent holds a subscription of `kind` to `symbol`.
    pub fn is_subscribed(&self, agent_id: i64, symbol: &str, kind: MarketDataKind) -> bool {
        self.agents.get(&agent_id).is_some_and(|a| match kind {
            MarketDataKind::L2 => a.l2.iter().any(|s| &*s.symbol == symbol),
            k => a.other.iter().any(|(s, kk)| &**s == symbol && *kk == k),
        })
    }

    /// `0` clears the interval (every quote due).
    ///
    /// # Panics
    /// If `interval_ns` is negative.
    pub fn set_l1_min_interval(&mut self, agent_id: i64, interval_ns: i64) {
        assert!(interval_ns >= 0, "L1 minimum interval must be >= 0 ns");
        if interval_ns == 0 && !self.agents.contains_key(&agent_id) {
            return;
        }
        self.agents.entry(agent_id).or_default().l1_min_interval_ns = interval_ns;
    }

    /// Minimum L1 interval of the agent in nanoseconds (0 = none).
    pub fn l1_min_interval_ns(&self, agent_id: i64) -> i64 {
        self.agents.get(&agent_id).map_or(0, |a| a.l1_min_interval_ns)
    }

    /// Records that an L1 quote for `symbol` was delivered to the agent at `t`.
    pub fn record_l1_delivery(&mut self, agent_id: i64, symbol: &Arc<str>, t: i64) {
        let a = self.agents.entry(agent_id).or_default();
        match a.l1_last.iter_mut().find(|(s, _)| s == symbol) {
            Some(e) => e.1 = t,
            None => a.l1_last.push((symbol.clone(), t)),
        }
    }

    fn l1_last(&self, agent_id: i64, symbol: &str) -> Option<i64> {
        self.agents
            .get(&agent_id)?
            .l1_last
            .iter()
            .find(|(s, _)| &**s == symbol)
            .map(|e| e.1)
    }

    /// Last delivery plus the interval; `None` if no delivery yet or no interval.
    pub fn l1_next_delivery_ns(&self, agent_id: i64, symbol: &str) -> Option<i64> {
        let i = self.l1_min_interval_ns(agent_id);
        if i == 0 {
            return None;
        }
        self.l1_last(agent_id, symbol).map(|l| l + i)
    }

    /// Whether an L1 quote at `t` is due (inclusive interval comparison).
    pub fn l1_due(&self, agent_id: i64, symbol: &str, t: i64) -> bool {
        let i = self.l1_min_interval_ns(agent_id);
        if i == 0 {
            return true;
        }
        match self.l1_last(agent_id, symbol) {
            None => true,
            Some(l) => t - l >= i,
        }
    }

    /// Accumulates `delta` in the agent's L2 buffer; if its window differs from the last
    /// delivery's (or there is none, or `delta.time_ns` equals it) everything buffered is moved
    /// to `out` (FIFO). No subscription: nothing is buffered.
    pub fn poll_l2(&mut self, agent_id: i64, symbol: &str, delta: &Arc<L2Delta>, out: &mut Vec<Arc<L2Delta>>) {
        let Some(a) = self.agents.get_mut(&agent_id) else {
            return;
        };
        let Some(st) = a.l2.iter_mut().find(|s| &*s.symbol == symbol) else {
            return;
        };
        st.pending.push(delta.clone());
        if !crosses_window(delta.time_ns, st.last_delivery_ns, st.interval_ns) {
            return;
        }
        out.append(&mut st.pending);
        st.last_delivery_ns = Some(delta.time_ns);
    }

    /// Number of L2 deltas buffered for the agent and symbol.
    pub fn l2_pending(&self, agent_id: i64, symbol: &str) -> usize {
        self.agents
            .get(&agent_id)
            .and_then(|a| a.l2.iter().find(|s| &*s.symbol == symbol))
            .map_or(0, |s| s.pending.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Side;

    fn delta(t: i64) -> Arc<L2Delta> {
        Arc::new(L2Delta {
            symbol: Arc::from("S"),
            side: Side::Buy,
            price: 1,
            quantity: 1,
            first_update_id: 0,
            final_update_id: 0,
            time_ns: t,
        })
    }
    fn l2(book: &mut SubscriptionBook, a: i64, ms: i64) {
        book.subscribe(a, &Subscribe::new(Arc::from("S"), MarketDataKind::L2, Some(ms)));
    }
    fn poll(b: &mut SubscriptionBook, a: i64, t: i64) -> usize {
        let mut out = Vec::new();
        b.poll_l2(a, "S", &delta(t), &mut out);
        out.len()
    }

    #[test]
    fn l2_windows() {
        let mut b = SubscriptionBook::new();
        l2(&mut b, 1, 10); // 10 ms windows
        assert_eq!(poll(&mut b, 1, 1_000_000), 1); // first delivers
        assert_eq!(poll(&mut b, 1, 2_000_000), 0); // same window: held
        assert_eq!(poll(&mut b, 1, 9_000_000), 0);
        assert_eq!(b.l2_pending(1, "S"), 2);
        assert_eq!(poll(&mut b, 1, 10_000_000), 3); // window crossed: flushes 2 held + this
        assert_eq!(poll(&mut b, 1, 10_000_000), 1); // same instant as last: always due
        assert_eq!(poll(&mut b, 1, 15_000_000), 0);
        assert_eq!(poll(&mut b, 9, 1), 0); // no subscription: dropped
    }

    #[test]
    fn l2_resubscribe_resets() {
        let mut b = SubscriptionBook::new();
        l2(&mut b, 1, 10);
        poll(&mut b, 1, 1_000_000);
        poll(&mut b, 1, 2_000_000);
        assert_eq!(b.l2_pending(1, "S"), 1);
        l2(&mut b, 1, 10);
        assert_eq!(b.l2_pending(1, "S"), 0);
        assert_eq!(poll(&mut b, 1, 3_000_000), 1); // fresh: first delivery
    }

    #[test]
    fn l1_interval_inclusive() {
        let mut b = SubscriptionBook::new();
        let s: Arc<str> = Arc::from("S");
        assert!(b.l1_due(1, "S", 5)); // no interval: always
        b.set_l1_min_interval(1, 100);
        assert!(b.l1_due(1, "S", 5)); // no delivery yet
        assert_eq!(b.l1_next_delivery_ns(1, "S"), None);
        b.record_l1_delivery(1, &s, 1000);
        assert!(!b.l1_due(1, "S", 1099));
        assert!(b.l1_due(1, "S", 1100));
        assert_eq!(b.l1_next_delivery_ns(1, "S"), Some(1100));
        b.set_l1_min_interval(1, 0);
        assert!(b.l1_due(1, "S", 1001));
    }
}
