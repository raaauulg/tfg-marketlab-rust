//! The perpetual tape of a world: loading (with an optional cache of the base tape) and the
//! transformation that applies a shock from an instant on.
//!
//! The kernel's reference feeds and the replayed fundamental are both built from the one
//! [`ReplayTape`] returned here, so a transformed tape reaches every agent consistently. A shock only
//! rewrites the prices of the prints at or after its start: instants, signs, quantities and the
//! cropping are untouched, hence the world is identical to the unshocked one up to that instant.

use crate::spec::TapeTransform;
use anyhow::{bail, Result};
use marketlab_config::{Decimal, ReplayConfig};
use marketlab_host::aggtrades::{load_replay_tape, resolve_replay_dir, ReplayTape};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

/// Base tapes already loaded, keyed by everything [`load_replay_tape`] depends on (replay directory,
/// files and digests, symbol, window start, tick and lot sizes, duration). A cached tape skips the
/// digest verification and the parsing of the zips; the cache is `Send + Sync`, so a coordinator can
/// share it with the simulation threads.
#[derive(Default)]
pub struct TapeCache {
    tapes: Mutex<HashMap<String, Arc<ReplayTape>>>,
}

impl TapeCache {
    /// An empty cache.
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of tapes held.
    pub fn len(&self) -> usize {
        self.tapes.lock().map_or(0, |t| t.len())
    }

    /// Whether the cache holds no tape.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn cache_key(replay: &ReplayConfig, tick: &Decimal, step: &Decimal, duration_ns: i64, dir: &Path) -> String {
    let mut key = format!(
        "{}|{}|{}|{}|{}|{}",
        dir.display(),
        replay.symbol,
        replay.window_start_ns(),
        tick.to_canonical_string(),
        step.to_canonical_string(),
        duration_ns
    );
    for f in &replay.files {
        key.push('|');
        key.push_str(&f.name);
        key.push(':');
        key.push_str(&f.sha256);
    }
    key
}

/// The base (untransformed) tape of a world, through `cache` when one is given. Same checks and same
/// result as [`load_replay_tape`].
///
/// # Errors
/// Fails if the inputs cannot be verified or loaded, or do not cover the requested range.
pub fn load_base_tape(
    replay: &ReplayConfig,
    tick: &Decimal,
    step: &Decimal,
    duration_ns: i64,
    replay_dir: Option<&Path>,
    cache: Option<&TapeCache>,
) -> Result<Arc<ReplayTape>> {
    let Some(cache) = cache else {
        return Ok(Arc::new(load_replay_tape(replay, tick, step, duration_ns, replay_dir)?));
    };
    let key = cache_key(replay, tick, step, duration_ns, &resolve_replay_dir(replay_dir));
    if let Some(hit) = cache.tapes.lock().ok().and_then(|t| t.get(&key).cloned()) {
        return Ok(hit);
    }
    let tape = Arc::new(load_replay_tape(replay, tick, step, duration_ns, replay_dir)?);
    if let Ok(mut tapes) = cache.tapes.lock() {
        tapes.insert(key, tape.clone());
    }
    Ok(tape)
}

/// Applies `transform` to a base tape whose window starts at `window_start_ns` (epoch nanoseconds).
/// The identity returns the same tape; shocks return a copy that shares every array but the prices.
/// A print at `t` is shifted by the sum of the basis points of the shocks active at `t`
/// ([`crate::spec::PerpShock::bp_at`]), rounded half to even to a whole tick; a print outside every
/// shock keeps its price exactly.
///
/// # Errors
/// Fails if a shock is malformed or would push a price below one tick.
pub fn transform_tape(
    base: Arc<ReplayTape>,
    window_start_ns: i64,
    transform: &TapeTransform,
) -> Result<Arc<ReplayTape>> {
    let shocks = transform.shocks();
    if shocks.is_empty() {
        return Ok(base);
    }
    for s in shocks {
        if s.at_ns < 0 {
            bail!("tape shock: at_ns ({}) must not be negative", s.at_ns);
        }
        if !s.bp.is_finite() {
            bail!("tape shock: bp must be finite");
        }
        if matches!(s.duration_ns, Some(d) if d <= 0) {
            bail!("tape shock: duration_ns must be positive when given");
        }
        if s.ramp_ns < 0 {
            bail!("tape shock: ramp_ns must not be negative");
        }
    }
    let first = shocks.iter().map(|s| s.at_ns).min().unwrap_or(0);
    let mut prices: Vec<i64> = base.price_ticks.to_vec();
    for (price, &t) in prices.iter_mut().zip(base.t_ns.iter()) {
        let rel = t - window_start_ns;
        if rel < first {
            continue;
        }
        let bp: f64 = shocks.iter().map(|s| s.bp_at(rel)).sum();
        if bp == 0.0 {
            continue;
        }
        let shifted = *price + (*price as f64 * bp / 10_000.0).round_ties_even() as i64;
        if shifted <= 0 {
            bail!("tape shock: a price of {price} ticks shifted by {bp} bp is not at least one tick");
        }
        *price = shifted;
    }
    let mut tape = (*base).clone();
    tape.price_ticks = prices.into();
    Ok(Arc::new(tape))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spec::PerpShock;

    fn tape() -> Arc<ReplayTape> {
        Arc::new(ReplayTape {
            t_ns: vec![900, 1_000, 1_100, 1_200, 1_300].into(),
            price_ticks: vec![1_000_000, 1_000_000, 2_000_000, 2_000_000, 3_000_000].into(),
            qty_lots: vec![1; 5].into(),
            count: vec![1; 5].into(),
            last_sign: vec![1, -1, 1, -1, 1].into(),
            coverage_start_ns: 0,
            coverage_end_ns: 10_000,
            keep_end_ns: Some(2_000),
            meta: Vec::new(),
            infos: Vec::new(),
        })
    }

    #[test]
    fn identity_returns_the_same_tape() {
        let base = tape();
        let out = transform_tape(base.clone(), 1_000, &TapeTransform::Identity).unwrap();
        assert!(Arc::ptr_eq(&base, &out));
    }

    #[test]
    fn shock_shifts_only_the_prints_inside_its_range() {
        let shock = TapeTransform::shock(100, 50.0, Some(200));
        let out = transform_tape(tape(), 1_000, &shock).unwrap();
        // window start 1 000: the shock covers [1 100, 1 300)
        assert_eq!(
            &*out.price_ticks,
            &[1_000_000, 1_000_000, 2_010_000, 2_010_000, 3_000_000]
        );
        assert_eq!(&*out.t_ns, &*tape().t_ns);
        assert_eq!(&*out.last_sign, &*tape().last_sign);
        let permanent = TapeTransform::shock(200, -100.0, None);
        let out = transform_tape(tape(), 1_000, &permanent).unwrap();
        assert_eq!(
            &*out.price_ticks,
            &[1_000_000, 1_000_000, 2_000_000, 1_980_000, 2_970_000]
        );
    }

    #[test]
    fn malformed_shocks_are_rejected() {
        let bad = |at_ns, bp, duration_ns| transform_tape(tape(), 1_000, &TapeTransform::shock(at_ns, bp, duration_ns));
        assert!(bad(-1, 1.0, None).is_err());
        assert!(bad(0, f64::NAN, None).is_err());
        assert!(bad(0, 1.0, Some(0)).is_err());
        assert!(bad(0, -10_000.0, None).is_err());
        let ramp = PerpShock {
            ramp_ns: -1,
            ..PerpShock::step(0, 1.0, None)
        };
        assert!(transform_tape(tape(), 1_000, &TapeTransform::Shocks(vec![ramp])).is_err());
    }

    #[test]
    fn ramps_grow_linearly_and_overlapping_shocks_add_up() {
        // window start 1 000: prints at 0, 100, 200, 300 ns of the window (and one before it)
        let ramp = PerpShock {
            at_ns: 0,
            bp: 100.0,
            duration_ns: None,
            ramp_ns: 200,
        };
        assert_eq!(ramp.bp_at(-1), 0.0);
        assert_eq!(ramp.bp_at(0), 0.0);
        assert_eq!(ramp.bp_at(100), 50.0);
        assert_eq!(ramp.bp_at(200), 100.0);
        let out = transform_tape(tape(), 1_000, &TapeTransform::Shocks(vec![ramp])).unwrap();
        assert_eq!(
            &*out.price_ticks,
            &[1_000_000, 1_000_000, 2_010_000, 2_020_000, 3_030_000]
        );
        let two = TapeTransform::Shocks(vec![
            PerpShock::step(100, 10.0, None),
            PerpShock::step(200, -30.0, Some(100)),
        ]);
        let out = transform_tape(tape(), 1_000, &two).unwrap();
        // 100 ns: +10 bp; 200 ns: +10 - 30 = -20 bp; 300 ns: +10 bp (the second one ended)
        assert_eq!(
            &*out.price_ticks,
            &[1_000_000, 1_000_000, 2_002_000, 1_996_000, 3_003_000]
        );
        assert!(TapeTransform::of_shocks(Vec::new()).is_identity());
    }
}
