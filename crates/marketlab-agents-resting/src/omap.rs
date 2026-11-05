//! Insertion-ordered map with O(log n) removal: the semantics of an insertion-ordered
//! dictionary that the resting population relies on (iteration in insertion order; re-assigning an existing key keeps its position; a removed
//! key re-inserted goes to the end).

use std::collections::{BTreeMap, HashMap};
use std::hash::Hash;

/// A map that iterates in insertion order.
#[derive(Clone, Debug)]
pub struct OMap<K: Copy + Eq + Hash, V> {
    map: HashMap<K, (u64, V)>,
    order: BTreeMap<u64, K>,
    next: u64,
}

impl<K: Copy + Eq + Hash, V> Default for OMap<K, V> {
    fn default() -> Self {
        OMap {
            map: HashMap::new(),
            order: BTreeMap::new(),
            next: 0,
        }
    }
}

impl<K: Copy + Eq + Hash, V> OMap<K, V> {
    /// Creates an empty map.
    pub fn new() -> Self {
        Self::default()
    }
    /// Number of entries.
    pub fn len(&self) -> usize {
        self.map.len()
    }
    /// Whether the map is empty.
    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
    /// Whether `k` is present.
    pub fn contains_key(&self, k: &K) -> bool {
        self.map.contains_key(k)
    }
    /// The value of `k`.
    pub fn get(&self, k: &K) -> Option<&V> {
        self.map.get(k).map(|(_, v)| v)
    }
    /// The value of `k`, mutably.
    pub fn get_mut(&mut self, k: &K) -> Option<&mut V> {
        self.map.get_mut(k).map(|(_, v)| v)
    }
    /// `d[k] = v`: an existing key keeps its position.
    pub fn insert(&mut self, k: K, v: V) {
        if let Some(e) = self.map.get_mut(&k) {
            e.1 = v;
            return;
        }
        let s = self.next;
        self.next += 1;
        self.order.insert(s, k);
        self.map.insert(k, (s, v));
    }
    /// `d.setdefault(k, f())`.
    pub fn get_or_insert_with(&mut self, k: K, f: impl FnOnce() -> V) -> &mut V {
        if !self.map.contains_key(&k) {
            let s = self.next;
            self.next += 1;
            self.order.insert(s, k);
            self.map.insert(k, (s, f()));
        }
        &mut self.map.get_mut(&k).unwrap().1
    }
    /// Removes `k` and returns its value.
    pub fn remove(&mut self, k: &K) -> Option<V> {
        let (s, v) = self.map.remove(k)?;
        self.order.remove(&s);
        Some(v)
    }
    /// Keys in insertion order.
    pub fn keys(&self) -> impl DoubleEndedIterator<Item = K> + '_ {
        self.order.values().copied()
    }
    /// `(key, value)` in insertion order.
    #[cfg(test)]
    pub fn iter(&self) -> impl DoubleEndedIterator<Item = (K, &V)> + '_ {
        self.order.values().map(move |k| (*k, &self.map[k].1))
    }
    /// Values in insertion order.
    pub fn values(&self) -> impl DoubleEndedIterator<Item = &V> + '_ {
        self.order.values().map(move |k| &self.map[k].1)
    }
    /// The oldest key.
    #[cfg(test)]
    pub fn first_key(&self) -> Option<K> {
        self.order.values().next().copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insertion_order_semantics() {
        let mut m: OMap<i64, i64> = OMap::new();
        m.insert(3, 30);
        m.insert(1, 10);
        m.insert(2, 20);
        m.insert(3, 31); // keeps position
        assert_eq!(m.keys().collect::<Vec<_>>(), vec![3, 1, 2]);
        m.remove(&3);
        m.insert(3, 32); // goes to the end
        assert_eq!(
            m.iter().map(|(k, v)| (k, *v)).collect::<Vec<_>>(),
            vec![(1, 10), (2, 20), (3, 32)]
        );
        assert_eq!(m.values().rev().copied().collect::<Vec<_>>(), vec![32, 20, 10]);
        assert_eq!(m.first_key(), Some(1));
    }
}
