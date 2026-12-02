//! Market tape recorder. Output directory `<run>/tape/`:
//! * `l1.i64`: rows (k, bid, bid_qty, ask, ask_qty) every record step k (-1 = side empty);
//! * `book.i64`: rows (k, side, price, qty), the level changes between record steps k-1 and k (qty 0 = level
//!   removed; step 0 is the full book), only with `record: full`;
//! * `trades.i64`: rows (t_ns, price, qty, aggressor (+1 buy / -1 sell), own (0/1));
//! * `perp.i64`: rows (t_ns, price, aggressor);
//! * `meta.json`.
//!
//! All files are little-endian i64. The book is the exchange book WITHOUT the bridge's own resting orders.
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

#[derive(Default)]
pub struct Recorder {
    pub full: bool,
    pub l1: Vec<[i64; 5]>,
    pub book: Vec<[i64; 4]>,
    pub trades: Vec<[i64; 5]>,
    pub perp: Vec<[i64; 3]>,
    pub prev_b: BTreeMap<i64, i64>,
    pub prev_a: BTreeMap<i64, i64>,
    pub steps: i64,
}

fn diff(k: i64, side: i64, prev: &mut BTreeMap<i64, i64>, cur: BTreeMap<i64, i64>, out: &mut Vec<[i64; 4]>) {
    for p in prev.keys() {
        if !cur.contains_key(p) {
            out.push([k, side, *p, 0]);
        }
    }
    for (p, q) in cur.iter() {
        if prev.get(p) != Some(q) {
            out.push([k, side, *p, *q]);
        }
    }
    *prev = cur;
}

impl Recorder {
    pub fn record_book(&mut self, k: i64, bids: BTreeMap<i64, i64>, asks: BTreeMap<i64, i64>) {
        let mut out = std::mem::take(&mut self.book);
        diff(k, 1, &mut self.prev_b, bids, &mut out);
        diff(k, -1, &mut self.prev_a, asks, &mut out);
        self.book = out;
    }

    pub fn write(&self, dir: &Path, meta: serde_json::Value) -> anyhow::Result<()> {
        std::fs::create_dir_all(dir)?;
        fn dump<const N: usize>(path: &Path, rows: &[[i64; N]]) -> anyhow::Result<()> {
            let mut w = BufWriter::new(File::create(path)?);
            for r in rows {
                for x in r {
                    w.write_all(&x.to_le_bytes())?;
                }
            }
            w.flush()?;
            Ok(())
        }
        dump(&dir.join("l1.i64"), &self.l1)?;
        dump(&dir.join("trades.i64"), &self.trades)?;
        dump(&dir.join("perp.i64"), &self.perp)?;
        if self.full {
            dump(&dir.join("book.i64"), &self.book)?;
        }
        std::fs::write(dir.join("meta.json"), serde_json::to_vec_pretty(&meta)?)?;
        Ok(())
    }
}
