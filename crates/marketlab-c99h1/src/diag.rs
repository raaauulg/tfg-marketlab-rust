//! Diagnostic counters shared between an agent and the run (observation only; no hash).
//!
//! A [`DiagHandle`] is an ordered list of named `i64` counters behind atomics, so cloning an agent
//! keeps sharing them. Group aggregation ([`sum_group`]) sums the values key by key (including
//! `m_hat_ppm_max`, which is a maximum per agent but is summed like the other counters) and appends
//! `"agents": n` last.

use serde_json::{Map, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

/// A shared, ordered set of named counters. Clones share the same counters.
#[derive(Clone, Debug)]
pub struct DiagHandle {
    keys: Arc<Vec<&'static str>>,
    vals: Arc<Vec<AtomicI64>>,
}

impl DiagHandle {
    /// Creates a handle with one zeroed counter per key, in the given order.
    pub fn new(keys: &[&'static str]) -> Self {
        DiagHandle {
            keys: Arc::new(keys.to_vec()),
            vals: Arc::new(keys.iter().map(|_| AtomicI64::new(0)).collect()),
        }
    }

    /// Adds `v` to counter `i`.
    #[inline]
    pub fn add(&self, i: usize, v: i64) {
        self.vals[i].fetch_add(v, Ordering::Relaxed);
    }

    /// Increments counter `i`.
    #[inline]
    pub fn inc(&self, i: usize) {
        self.add(i, 1);
    }

    /// Current value of counter `i`.
    #[inline]
    pub fn get(&self, i: usize) -> i64 {
        self.vals[i].load(Ordering::Relaxed)
    }

    /// Raises counter `i` to `v` if `v` is larger.
    #[inline]
    pub fn set_max(&self, i: usize, v: i64) {
        self.vals[i].fetch_max(v, Ordering::Relaxed);
    }

    /// The counter names, in order.
    pub fn keys(&self) -> &[&'static str] {
        &self.keys
    }

    /// `(key, value)` pairs in key order.
    pub fn pairs(&self) -> Vec<(&'static str, i64)> {
        self.keys.iter().enumerate().map(|(i, k)| (*k, self.get(i))).collect()
    }

    /// One agent's diagnostics as a JSON object.
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        for (k, v) in self.pairs() {
            m.insert(k.to_string(), Value::from(v));
        }
        Value::Object(m)
    }
}

/// `extension_diagnostics[group]`: the per-key sum of the agents' diagnostics (keys in order of
/// first appearance) followed by `"agents": n`.
pub fn sum_group(handles: &[DiagHandle]) -> Value {
    let mut m = Map::new();
    for h in handles {
        for (k, v) in h.pairs() {
            let cur = m.get(k).and_then(|x| x.as_i64()).unwrap_or(0);
            m.insert(k.to_string(), Value::from(cur + v));
        }
    }
    m.insert("agents".to_string(), Value::from(handles.len() as i64));
    Value::Object(m)
}
