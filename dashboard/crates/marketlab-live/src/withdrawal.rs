//! Liquidity withdrawal: a deterministic subset of the agents of some groups (by default the market
//! makers, groups `mm` and `mmq`) cancels its orders and stops quoting for a while, then resumes on its
//! own.
//!
//! A [`Withdrawal`] is a [`crate::seat::WorldAction`]: [`crate::world::World::inject`] expands it into
//! one control timer per selected agent at the start ([`crate::probe::CMD_FREEZE`], or
//! [`crate::probe::CMD_RETIRE`] for a withdrawal without end) and one at the end
//! ([`crate::probe::CMD_RESUME`]), scheduled with `Kernel::schedule_external`. Everything travels in
//! band: the control messages live in the kernel's queue, so a withdrawal is cloned with the world and
//! replayed from its action log. What the probes do with the commands is described in
//! [`crate::probe`].
//!
//! The selection depends only on the withdrawal and on the population: within each group the agents
//! are ranked by a hash of `(salt, agent id)` and the first `round(fraction × count)` are taken.

use crate::build::WorldMeta;
use anyhow::{bail, Result};

/// Parts per million of a whole group.
pub const FULL_FRACTION_PPM: u32 = 1_000_000;

/// The groups of the market makers of the reference model.
pub const MARKET_MAKER_GROUPS: [&str; 2] = ["mm", "mmq"];

/// A withdrawal of liquidity by a fraction of some groups. See the module documentation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Withdrawal {
    /// Names of the population groups whose agents may be withdrawn (each name once).
    pub groups: Vec<String>,
    /// Fraction of each group that is withdrawn, in parts per million (`0..=1_000_000`).
    pub fraction_ppm: u32,
    /// How long the agents stay withdrawn, in nanoseconds; `None` = until the horizon, and the agents
    /// never see the callbacks of that time (they are retired instead of frozen). A resume that would
    /// fall at or after the horizon is not scheduled: the agents stay frozen to the end.
    pub duration_ns: Option<i64>,
    /// Salt of the selection: two withdrawals that differ only in it select different agents.
    pub salt: u64,
}

impl Withdrawal {
    /// A withdrawal of `fraction` (clamped to `[0, 1]`) of each market-maker group, for `duration_ns`.
    pub fn market_makers(fraction: f64, duration_ns: Option<i64>) -> Self {
        Withdrawal {
            groups: MARKET_MAKER_GROUPS.iter().map(|g| g.to_string()).collect(),
            fraction_ppm: (fraction.clamp(0.0, 1.0) * FULL_FRACTION_PPM as f64).round() as u32,
            duration_ns,
            salt: 0,
        }
    }

    /// The agents this withdrawal selects in a world, in increasing id order.
    ///
    /// # Errors
    /// Fails if a group does not exist or is named twice, the fraction is above one, or the duration
    /// is not positive.
    pub fn targets(&self, meta: &WorldMeta) -> Result<Vec<i64>> {
        if self.fraction_ppm > FULL_FRACTION_PPM {
            bail!(
                "withdrawal: the fraction is {} ppm, above {FULL_FRACTION_PPM}",
                self.fraction_ppm
            );
        }
        if let Some(d) = self.duration_ns {
            if d <= 0 {
                bail!("withdrawal: the duration must be positive, got {d} ns");
            }
        }
        let mut ids = Vec::new();
        for (i, name) in self.groups.iter().enumerate() {
            if self.groups[..i].contains(name) {
                bail!("withdrawal: group {name:?} named twice");
            }
            let Some(g) = meta.groups.iter().find(|g| &g.name == name) else {
                let known: Vec<&str> = meta.groups.iter().map(|g| g.name.as_str()).collect();
                bail!("withdrawal: no group {name:?} in the world (groups: {known:?})");
            };
            let take = ((g.count as u128 * self.fraction_ppm as u128 + FULL_FRACTION_PPM as u128 / 2)
                / FULL_FRACTION_PPM as u128) as usize;
            let mut ranked: Vec<(u64, i64)> = (g.first_agent..g.first_agent + g.count)
                .map(|id| (mix(self.salt ^ mix(id as u64)), id))
                .collect();
            ranked.sort_unstable();
            ids.extend(ranked.into_iter().take(take).map(|(_, id)| id));
        }
        ids.sort_unstable();
        Ok(ids)
    }
}

/// SplitMix64 finaliser: a fixed bijection of `u64` with good mixing.
fn mix(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractions_round_to_parts_per_million() {
        assert_eq!(Withdrawal::market_makers(0.5, None).fraction_ppm, 500_000);
        assert_eq!(Withdrawal::market_makers(2.0, None).fraction_ppm, FULL_FRACTION_PPM);
        assert_eq!(Withdrawal::market_makers(-1.0, None).fraction_ppm, 0);
        assert_eq!(Withdrawal::market_makers(1.0, Some(5)).groups, ["mm", "mmq"]);
    }

    #[test]
    fn the_mix_is_not_the_identity() {
        let v: Vec<u64> = (0..4).map(mix).collect();
        assert_ne!(v[0], 0);
        assert!(v.windows(2).all(|w| w[0] != w[1]));
    }
}
