//! The economic hash computed in memory, with the recipe of `compute_economic_hash` of the simulator
//! (`marketlab-host/src/economic_hash.rs:50-81`): a SHA-256 over a fixed-width encoding of the trade
//! tape and of the final balances. The simulator hashes the values read back from `trades.parquet` and
//! `final_balances.parquet`; here the same values are encoded as they are produced, so no file is
//! written. The number of trade rows precedes the rows in the digest, hence the encoded rows are kept
//! (about 100 bytes per trade) until the hash is asked for.

use sha2::{Digest, Sha256};
use std::sync::Arc;

// Copied from marketlab-host/src/economic_hash.rs:14
const HEADER: &[u8] = b"marketlab.economic_hash.v1";

// Same encoding as `text` of marketlab-host/src/economic_hash.rs:16-19 (length as u32 LE, then the
// bytes), written into a byte buffer instead of the hasher.
fn text(out: &mut impl Extend<u8>, s: &str) {
    out.extend((s.len() as u32).to_le_bytes());
    out.extend(s.bytes());
}

/// One row of the trade tape: the columns of `trades.parquet`, in file order (the field order of
/// `TapeRow` in `marketlab-host/src/outputs.rs`, private to the simulator).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TradeRow {
    /// Sequential trade id.
    pub trade_id: i64,
    /// Execution time in nanoseconds.
    pub time_ns: i64,
    /// Execution price in ticks.
    pub price_ticks: i64,
    /// Executed quantity in lots.
    pub qty_lots: i64,
    /// Whether the buyer was the resting side.
    pub buyer_is_maker: bool,
    /// Resting order id.
    pub maker_order_id: i64,
    /// Incoming order id.
    pub taker_order_id: i64,
    /// Owner of the resting order.
    pub maker_agent_id: i64,
    /// Owner of the incoming order.
    pub taker_agent_id: i64,
    /// Fee charged to the maker (negative = rebate), in units of `maker_fee_asset`.
    pub maker_fee: i64,
    /// Asset of the maker fee.
    pub maker_fee_asset: Arc<str>,
    /// Fee charged to the taker, in units of `taker_fee_asset`.
    pub taker_fee: i64,
    /// Asset of the taker fee.
    pub taker_fee_asset: Arc<str>,
}

impl TradeRow {
    /// Appends the fixed-width encoding of the row, byte for byte what `compute_economic_hash` feeds
    /// to the digest for one row of `trades.parquet` (`economic_hash.rs:57-68`).
    pub fn encode(&self, out: &mut Vec<u8>) {
        for v in [self.trade_id, self.time_ns, self.price_ticks, self.qty_lots] {
            out.extend(v.to_le_bytes());
        }
        out.push(u8::from(self.buyer_is_maker));
        for v in [
            self.maker_order_id,
            self.taker_order_id,
            self.maker_agent_id,
            self.taker_agent_id,
            self.maker_fee,
        ] {
            out.extend(v.to_le_bytes());
        }
        text(out, &self.maker_fee_asset);
        out.extend(self.taker_fee.to_le_bytes());
        text(out, &self.taker_fee_asset);
    }
}

/// One row of the final balances: `(agent id, asset, free, locked)`, the columns of
/// `final_balances.parquet`.
pub type BalanceRow = (i64, Arc<str>, i64, i64);

/// The economic hash of `n_trades` encoded trade rows (`trade_bytes`, see [`TradeRow::encode`]) and of
/// the given balance rows, as lower-case hex. Same digest as `compute_economic_hash` on a run
/// directory holding the same rows.
pub fn economic_hash(n_trades: u64, trade_bytes: &[u8], balances: &[BalanceRow]) -> String {
    let mut h = Sha256::new();
    h.update(HEADER);
    h.update(b"T");
    h.update(n_trades.to_le_bytes());
    h.update(trade_bytes);
    h.update(b"B");
    h.update((balances.len() as u64).to_le_bytes());
    let mut row = Vec::with_capacity(64);
    for (agent, asset, free, locked) in balances {
        row.clear();
        row.extend(agent.to_le_bytes());
        text(&mut row, asset);
        row.extend(free.to_le_bytes());
        row.extend(locked.to_le_bytes());
        h.update(&row);
    }
    hex::encode(h.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trade_row_encoding_has_the_documented_layout() {
        let row = TradeRow {
            trade_id: 1,
            time_ns: 2,
            price_ticks: 3,
            qty_lots: 4,
            buyer_is_maker: true,
            maker_order_id: 5,
            taker_order_id: 6,
            maker_agent_id: 7,
            taker_agent_id: 8,
            maker_fee: -9,
            maker_fee_asset: "USDT".into(),
            taker_fee: 10,
            taker_fee_asset: "BTC".into(),
        };
        let mut b = Vec::new();
        row.encode(&mut b);
        assert_eq!(b.len(), 4 * 8 + 1 + 5 * 8 + (4 + 4) + 8 + (4 + 3));
        assert_eq!(b[32], 1);
        assert_eq!(&b[73..77], &4u32.to_le_bytes());
        assert_eq!(&b[77..81], b"USDT");
        assert_eq!(&b[b.len() - 3..], b"BTC");
    }

    #[test]
    fn empty_run_hash_is_the_digest_of_the_two_empty_sections() {
        let mut h = Sha256::new();
        h.update(b"marketlab.economic_hash.v1");
        h.update(b"T");
        h.update(0u64.to_le_bytes());
        h.update(b"B");
        h.update(0u64.to_le_bytes());
        assert_eq!(economic_hash(0, &[], &[]), hex::encode(h.finalize()));
    }
}
