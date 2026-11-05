//! The economic hash of a run: a SHA-256 digest over a fixed-width encoding of `trades.parquet` and
//! `final_balances.parquet`. It identifies the economic outcome of a run (who traded what, at which
//! price, and the final balances) independently of the event log, and can be recomputed from the
//! files of any run directory.

use anyhow::{bail, Context, Result};
use arrow_array::cast::AsArray;
use arrow_array::types::Int64Type;
use arrow_array::{Array, RecordBatch};
use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
use sha2::{Digest, Sha256};
use std::path::Path;

const HEADER: &[u8] = b"marketlab.economic_hash.v1";

fn text(h: &mut Sha256, s: &str) {
    h.update((s.len() as u32).to_le_bytes());
    h.update(s.as_bytes());
}

fn i64s(b: &RecordBatch, i: usize) -> &arrow_array::PrimitiveArray<Int64Type> {
    b.column(i).as_primitive::<Int64Type>()
}

fn feed(path: &Path, h: &mut Sha256, tag: u8, encode: &dyn Fn(&mut Sha256, &RecordBatch)) -> Result<()> {
    let file = std::fs::File::open(path)
        .with_context(|| format!("{} is needed to compute the economic hash", path.display()))?;
    let builder = ParquetRecordBatchReaderBuilder::try_new(file)?.with_batch_size(65_536);
    let rows = builder.metadata().file_metadata().num_rows() as u64;
    h.update([tag]);
    h.update(rows.to_le_bytes());
    for batch in builder.build()? {
        let batch = batch?;
        for c in batch.columns() {
            if c.null_count() > 0 {
                bail!("{}: unexpected nulls", path.display());
            }
        }
        encode(h, &batch);
    }
    Ok(())
}

/// Recomputes the economic hash of a run directory (the value stored as `economic_hash` in its
/// manifest).
///
/// # Errors
/// Fails if `trades.parquet` or `final_balances.parquet` is missing or unreadable, or contains
/// nulls.
pub fn compute_economic_hash(run_dir: &Path) -> Result<String> {
    let mut h = Sha256::new();
    h.update(HEADER);
    feed(&run_dir.join("trades.parquet"), &mut h, b'T', &|h, b| {
        let col = |i| i64s(b, i);
        let bm = b.column(4).as_boolean();
        let (ma, ta) = (b.column(10).as_string::<i32>(), b.column(12).as_string::<i32>());
        for r in 0..b.num_rows() {
            for i in 0..4 {
                h.update(col(i).value(r).to_le_bytes());
            }
            h.update([u8::from(bm.value(r))]);
            for i in [5, 6, 7, 8, 9] {
                h.update(col(i).value(r).to_le_bytes());
            }
            text(h, ma.value(r));
            h.update(col(11).value(r).to_le_bytes());
            text(h, ta.value(r));
        }
    })?;
    feed(&run_dir.join("final_balances.parquet"), &mut h, b'B', &|h, b| {
        let asset = b.column(1).as_string::<i32>();
        for r in 0..b.num_rows() {
            h.update(i64s(b, 0).value(r).to_le_bytes());
            text(h, asset.value(r));
            h.update(i64s(b, 2).value(r).to_le_bytes());
            h.update(i64s(b, 3).value(r).to_le_bytes());
        }
    })?;
    Ok(hex::encode(h.finalize()))
}
