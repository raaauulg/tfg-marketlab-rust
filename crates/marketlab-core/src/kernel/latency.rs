//! Latency distributions and sources.
//!
//! constant: no RNG; uniform: inclusive `[low, high]`; lognormal(median, sigma):
//! `max(0, round_ties_even(exp(ln(median) + sigma*Z)))`.

use rand::Rng;
use rand_distr::{Distribution, LogNormal};
use rand_xoshiro::Xoshiro256PlusPlus;
use std::sync::Arc;

/// Distribution of one latency, in integer nanoseconds.
#[derive(Clone, Debug)]
pub enum LatencyDist {
    /// Always the same value, in nanoseconds; draws no random number.
    Constant(i64),
    /// Uniform integer in the inclusive range `[low, high]` nanoseconds.
    Uniform {
        /// Smallest value.
        low: i64,
        /// Largest value (reachable).
        high: i64,
    },
    /// Log-normal, rounded half to even and clamped at zero.
    LogNormal(LogNormal<f64>),
}

impl LatencyDist {
    /// Log-normal distribution with the given median (ns) and shape `sigma`.
    ///
    /// # Errors
    /// If `median_ns` is not positive or `sigma` is invalid.
    pub fn lognormal(median_ns: f64, sigma: f64) -> Result<Self, String> {
        if median_ns.is_nan() || median_ns <= 0.0 {
            return Err("median_ns must be > 0".into());
        }
        LogNormal::new(median_ns.ln(), sigma)
            .map(LatencyDist::LogNormal)
            .map_err(|e| e.to_string())
    }

    /// Uniform distribution on the inclusive range `[low, high]`.
    ///
    /// # Panics
    /// Unless `0 <= low <= high`.
    pub fn uniform(low: i64, high: i64) -> Self {
        assert!(low <= high && low >= 0, "uniform latency needs 0 <= low <= high");
        LatencyDist::Uniform { low, high }
    }

    /// Draws one latency in nanoseconds.
    #[inline]
    pub fn sample<R: Rng + ?Sized>(&self, rng: &mut R) -> i64 {
        match self {
            LatencyDist::Constant(v) => *v,
            LatencyDist::Uniform { low, high } => rng.random_range(*low..=*high),
            LatencyDist::LogNormal(d) => {
                let x: f64 = d.sample(rng);
                (x.round_ties_even() as i64).max(0)
            }
        }
    }
}

/// Latency distributions of one agent, one per direction.
#[derive(Clone, Debug)]
pub struct LatencyProfile {
    /// Agent to exchange.
    pub inbound: LatencyDist,
    /// Exchange to agent.
    pub outbound: LatencyDist,
}

/// A source of latency draws for one agent (or one reference stream).
pub trait LatencySource {
    /// Draws an agent-to-exchange latency in nanoseconds.
    fn sample_inbound(&mut self) -> i64;
    /// Draws an exchange-to-agent latency in nanoseconds.
    fn sample_outbound(&mut self) -> i64;
}

/// Random source: both directions share ONE generator (interleaved), as the reference prototype does.
#[derive(Clone, Debug)]
pub struct RandomLatency {
    /// Distributions to draw from.
    pub profile: LatencyProfile,
    /// The generator shared by both directions.
    pub rng: Xoshiro256PlusPlus,
}

impl LatencySource for RandomLatency {
    #[inline]
    fn sample_inbound(&mut self) -> i64 {
        self.profile.inbound.sample(&mut self.rng)
    }
    #[inline]
    fn sample_outbound(&mut self) -> i64 {
        self.profile.outbound.sample(&mut self.rng)
    }
}

/// Direction of a latency draw.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dir {
    /// Agent to exchange.
    Inbound,
    /// Exchange to agent.
    Outbound,
}

/// Scripted source: returns a given interleaved sequence of `(direction, ns)`. Panics if the
/// direction asked for differs from the recorded one or the script is exhausted (exact tests).
#[derive(Clone, Debug)]
pub struct ScriptedLatency {
    values: Arc<[(Dir, i64)]>,
    pos: usize,
}

impl ScriptedLatency {
    /// Builds a source that replays `values` in order.
    pub fn new(values: Vec<(Dir, i64)>) -> Self {
        ScriptedLatency {
            values: values.into(),
            pos: 0,
        }
    }
    /// Number of draws served so far.
    pub fn consumed(&self) -> usize {
        self.pos
    }
    /// Number of scripted draws not yet served.
    pub fn remaining(&self) -> usize {
        self.values.len() - self.pos
    }
    fn next(&mut self, dir: Dir) -> i64 {
        let (d, v) = *self
            .values
            .get(self.pos)
            .unwrap_or_else(|| panic!("scripted latency exhausted after {} draws", self.pos));
        assert_eq!(
            d, dir,
            "scripted latency: draw #{} was recorded as {:?}, asked {:?}",
            self.pos, d, dir
        );
        self.pos += 1;
        v
    }
}

impl LatencySource for ScriptedLatency {
    fn sample_inbound(&mut self) -> i64 {
        self.next(Dir::Inbound)
    }
    fn sample_outbound(&mut self) -> i64 {
        self.next(Dir::Outbound)
    }
}

/// Clone-able enum over the latency sources the kernel can host.
#[derive(Clone, Debug)]
pub enum Sampler {
    /// Random draws from a profile.
    Random(RandomLatency),
    /// A fixed script of draws.
    Scripted(ScriptedLatency),
}

impl Sampler {
    /// Random sampler drawing from `profile` with the generator `rng`.
    pub fn random(profile: LatencyProfile, rng: Xoshiro256PlusPlus) -> Self {
        Sampler::Random(RandomLatency { profile, rng })
    }
    /// The distributions behind a random sampler (`None` for a scripted one). Read-only: never
    /// consumes a draw.
    pub fn profile(&self) -> Option<&LatencyProfile> {
        match self {
            Sampler::Random(r) => Some(&r.profile),
            Sampler::Scripted(_) => None,
        }
    }
}

impl LatencySource for Sampler {
    #[inline]
    fn sample_inbound(&mut self) -> i64 {
        match self {
            Sampler::Random(r) => r.sample_inbound(),
            Sampler::Scripted(s) => s.sample_inbound(),
        }
    }
    #[inline]
    fn sample_outbound(&mut self) -> i64 {
        match self {
            Sampler::Random(r) => r.sample_outbound(),
            Sampler::Scripted(s) => s.sample_outbound(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::stream_rng;

    #[test]
    fn constant_does_not_consume_rng() {
        let mut a = stream_rng(1, "x", 0, "l");
        let b = a.clone();
        assert_eq!(LatencyDist::Constant(7).sample(&mut a), 7);
        assert_eq!(a, b);
    }

    #[test]
    fn uniform_is_inclusive_and_bounded() {
        let mut r = stream_rng(1, "x", 0, "l");
        let d = LatencyDist::uniform(3, 5);
        let mut seen = [false; 3];
        for _ in 0..2000 {
            let v = d.sample(&mut r);
            assert!((3..=5).contains(&v));
            seen[(v - 3) as usize] = true;
        }
        assert!(seen.iter().all(|&s| s), "high bound must be reachable");
    }

    #[test]
    fn lognormal_median_and_nonnegative() {
        let mut r = stream_rng(2, "x", 0, "l");
        let d = LatencyDist::lognormal(2_000_000.0, 0.4).unwrap();
        let mut v: Vec<i64> = (0..20001).map(|_| d.sample(&mut r)).collect();
        assert!(v.iter().all(|&x| x >= 0));
        v.sort();
        let med = v[10000] as f64;
        assert!((med / 2e6 - 1.0).abs() < 0.03, "median {med}");
    }

    #[test]
    fn scripted_replays_in_order() {
        let mut s = ScriptedLatency::new(vec![(Dir::Inbound, 5), (Dir::Outbound, 9)]);
        assert_eq!(s.sample_inbound(), 5);
        assert_eq!(s.sample_outbound(), 9);
        assert_eq!(s.remaining(), 0);
    }
}
