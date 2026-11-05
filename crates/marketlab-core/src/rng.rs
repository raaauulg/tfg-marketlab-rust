//! Per-entity RNG streams, derived purely from the global seed.
//!
//! Every stream is `Xoshiro256PlusPlus` seeded with `SHA-256(domain ‖ seed ‖ group ‖ replica ‖
//! stream)`; the derivation is a pure function, so streams are independent of creation order and
//! of how many other streams exist. The generator is not bit-compatible with numpy's; only the number
//! and timing of draws per stream follow the reference prototype.

use rand::SeedableRng;
use rand_xoshiro::Xoshiro256PlusPlus;
use sha2::{Digest, Sha256};

const DOMAIN: &[u8] = b"marketlab-rs/stream/v1";

/// Stream of one entity: `group` (e.g. `"noise_trader"`), `replica` index inside the group and
/// `stream` name (e.g. `"latency"`, `"reference_feed"`, `"decision"`).
pub fn stream_rng(seed: u64, group: &str, replica: u64, stream: &str) -> Xoshiro256PlusPlus {
    let mut h = Sha256::new();
    h.update(DOMAIN);
    h.update([0x01]);
    h.update(seed.to_be_bytes());
    h.update((group.len() as u32).to_be_bytes());
    h.update(group.as_bytes());
    h.update(replica.to_be_bytes());
    h.update([stream.len() as u8]);
    h.update(stream.as_bytes());
    let digest: [u8; 32] = h.finalize().into();
    Xoshiro256PlusPlus::from_seed(digest)
}

/// Stream shared by the whole run (not tied to an entity): `name` is e.g. `"fundamental"`.
pub fn shared_rng(seed: u64, name: &str) -> Xoshiro256PlusPlus {
    let mut h = Sha256::new();
    h.update(DOMAIN);
    h.update([0x02]);
    h.update(seed.to_be_bytes());
    h.update((name.len() as u32).to_be_bytes());
    h.update(name.as_bytes());
    let digest: [u8; 32] = h.finalize().into();
    Xoshiro256PlusPlus::from_seed(digest)
}

/// Stream of the fundamental process.
pub fn fundamental_rng(seed: u64) -> Xoshiro256PlusPlus {
    shared_rng(seed, "fundamental")
}

/// Stream of the agent pairing/assignment draws.
pub fn pairing_rng(seed: u64) -> Xoshiro256PlusPlus {
    shared_rng(seed, "pairing")
}

/// Stream of the initial-liquidity seeding.
pub fn initial_liquidity_rng(seed: u64) -> Xoshiro256PlusPlus {
    shared_rng(seed, "initial_liquidity")
}

/// Stream of an agent identified only by its positional id (entity-less variant of [`stream_rng`]).
pub fn agent_rng(seed: u64, agent_id: i64) -> Xoshiro256PlusPlus {
    let mut h = Sha256::new();
    h.update(DOMAIN);
    h.update([0x03]);
    h.update(seed.to_be_bytes());
    h.update(agent_id.to_be_bytes());
    let digest: [u8; 32] = h.finalize().into();
    Xoshiro256PlusPlus::from_seed(digest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::RngCore;

    #[test]
    fn pure_and_distinct() {
        let mut a = stream_rng(1, "mm", 0, "latency");
        let mut b = stream_rng(1, "mm", 0, "latency");
        assert_eq!(a.next_u64(), b.next_u64());
        let mut c = stream_rng(1, "mm", 1, "latency");
        let mut d = stream_rng(1, "mm", 0, "latency");
        assert_ne!(c.next_u64(), d.next_u64());
        let mut e = stream_rng(2, "mm", 0, "latency");
        let mut f = stream_rng(1, "mm", 0, "latency");
        assert_ne!(e.next_u64(), f.next_u64());
        let mut g = fundamental_rng(1);
        let mut h = pairing_rng(1);
        assert_ne!(g.next_u64(), h.next_u64());
    }
}
