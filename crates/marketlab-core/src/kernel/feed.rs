//! Exogenous reference feed: arrays of print times, prices and aggressor signs prepared by the caller.

use std::sync::Arc;

/// Time series of reference prints (aggressor sign and price in ticks) replayed by the kernel.
#[derive(Clone, Debug)]
pub struct ReferenceFeed {
    /// Symbol of the perpetual contract the prints come from.
    pub symbol: Arc<str>,
    /// Instants relative to the simulation origin (may start negative), non-decreasing.
    pub t_ns: Arc<[i64]>,
    /// Print prices in ticks, one per instant.
    pub price_ticks: Arc<[i64]>,
    /// +1 buyer aggressor, otherwise seller.
    pub sign: Arc<[i8]>,
}

impl ReferenceFeed {
    /// Builds a feed.
    ///
    /// # Panics
    /// If the three arrays differ in length.
    pub fn new(symbol: Arc<str>, t_ns: Arc<[i64]>, price_ticks: Arc<[i64]>, sign: Arc<[i8]>) -> Self {
        assert!(t_ns.len() == price_ticks.len() && t_ns.len() == sign.len());
        ReferenceFeed {
            symbol,
            t_ns,
            price_ticks,
            sign,
        }
    }
    /// Number of prints.
    pub fn len(&self) -> usize {
        self.t_ns.len()
    }
    /// Whether the feed has no prints.
    pub fn is_empty(&self) -> bool {
        self.t_ns.is_empty()
    }
    /// First index with `t_ns >= t`.
    pub fn first_index_at_or_after(&self, t: i64) -> usize {
        self.t_ns.partition_point(|&x| x < t)
    }
}
