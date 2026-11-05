//! Parquet writers and schemas of the run directory (column names, order and types are part of the
//! output format; all fields nullable, ZSTD). Files are written to a hidden `.<name>.tmp` and
//! renamed on close, so a run directory never contains a half-written file.

use anyhow::{Context, Result};
use arrow_array::builder::{Int32Builder, Int64Builder, ListBuilder};
use arrow_array::{ArrayRef, BooleanArray, Float64Array, Int64Array, RecordBatch, StringArray};
use arrow_schema::{DataType, Field, Schema, SchemaRef};
use parquet::arrow::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const TAPE_ROW_GROUP_ROWS: usize = 32_768;
pub const DEPTH_ROW_GROUP_ROWS: usize = 1_024;

fn f(name: &str, t: DataType) -> Field {
    Field::new(name, t, true)
}

pub fn market_samples_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        f("ts_ns", DataType::Int64),
        f("has_bid", DataType::Boolean),
        f("has_ask", DataType::Boolean),
        f("best_bid_ticks", DataType::Int64),
        f("best_ask_ticks", DataType::Int64),
        f("mid_ticks", DataType::Float64),
        f("spread_bps", DataType::Float64),
        f("trade_count", DataType::Int64),
        f("last_price_ticks", DataType::Int64),
    ]))
}

pub fn tape_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        f("trade_id", DataType::Int64),
        f("time_ns", DataType::Int64),
        f("price_ticks", DataType::Int64),
        f("qty_lots", DataType::Int64),
        f("buyer_is_maker", DataType::Boolean),
        f("maker_order_id", DataType::Int64),
        f("taker_order_id", DataType::Int64),
        f("maker_agent_id", DataType::Int64),
        f("taker_agent_id", DataType::Int64),
        f("maker_fee", DataType::Int64),
        f("maker_fee_asset", DataType::Utf8),
        f("taker_fee", DataType::Int64),
        f("taker_fee_asset", DataType::Utf8),
    ]))
}

pub fn final_balances_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        f("agent_id", DataType::Int64),
        f("asset", DataType::Utf8),
        f("free", DataType::Int64),
        f("locked", DataType::Int64),
    ]))
}

pub fn l1_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        f("ts_ns", DataType::Int64),
        f("best_bid_ticks", DataType::Int64),
        f("best_ask_ticks", DataType::Int64),
        f("bid_qty_lots", DataType::Int64),
        f("ask_qty_lots", DataType::Int64),
    ]))
}

fn list_of(t: DataType) -> DataType {
    DataType::List(Arc::new(Field::new("item", t, true)))
}

pub fn depth_schema() -> SchemaRef {
    Arc::new(Schema::new(vec![
        f("ts_ns", DataType::Int64),
        f("best_bid_ticks", DataType::Int64),
        f("best_ask_ticks", DataType::Int64),
        f("bid_dist", list_of(DataType::Int32)),
        f("bid_lots", list_of(DataType::Int64)),
        f("ask_dist", list_of(DataType::Int32)),
        f("ask_lots", list_of(DataType::Int64)),
    ]))
}

fn props() -> WriterProperties {
    WriterProperties::builder()
        .set_compression(Compression::ZSTD(ZstdLevel::default()))
        .build()
}

/// One parquet file written through a hidden temp file.
pub struct ParquetOut {
    writer: Option<ArrowWriter<File>>,
    schema: SchemaRef,
    tmp: PathBuf,
    path: PathBuf,
}

impl ParquetOut {
    pub fn create(dir: &Path, name: &str, schema: SchemaRef) -> Result<Self> {
        let tmp = dir.join(format!(".{name}.tmp"));
        let path = dir.join(name);
        let file = File::create(&tmp).with_context(|| format!("create {}", tmp.display()))?;
        let writer = ArrowWriter::try_new(file, schema.clone(), Some(props()))?;
        Ok(ParquetOut {
            writer: Some(writer),
            schema,
            tmp,
            path,
        })
    }

    pub fn write(&mut self, cols: Vec<ArrayRef>) -> Result<()> {
        let batch = RecordBatch::try_new(self.schema.clone(), cols)?;
        if batch.num_rows() == 0 {
            return Ok(());
        }
        let w = self.writer.as_mut().expect("writer open");
        w.write(&batch)?;
        w.flush()?; // one row group per call, like `ParquetWriter.write_table`
        Ok(())
    }

    /// Finishes the file, publishes it and returns its size in bytes.
    pub fn close(&mut self) -> Result<u64> {
        if let Some(w) = self.writer.take() {
            w.close()?;
            std::fs::rename(&self.tmp, &self.path)?;
        }
        Ok(std::fs::metadata(&self.path)?.len())
    }

    pub fn abort(&mut self) {
        if self.writer.take().is_some() {
            let _ = std::fs::remove_file(&self.tmp);
        }
    }
}

/// One `trades.parquet` row (field order = column order).
#[derive(Clone, Debug)]
pub struct TapeRow {
    pub trade_id: i64,
    pub time_ns: i64,
    pub price_ticks: i64,
    pub qty_lots: i64,
    pub buyer_is_maker: bool,
    pub maker_order_id: i64,
    pub taker_order_id: i64,
    pub maker_agent_id: i64,
    pub taker_agent_id: i64,
    pub maker_fee: i64,
    pub maker_fee_asset: Arc<str>,
    pub taker_fee: i64,
    pub taker_fee_asset: Arc<str>,
}

/// Incremental `trades.parquet` writer (row groups of 32 768 rows; exists even when empty).
pub struct TapeWriter {
    out: ParquetOut,
    pending: Vec<TapeRow>,
}

impl TapeWriter {
    pub fn create(dir: &Path) -> Result<Self> {
        Ok(TapeWriter {
            out: ParquetOut::create(dir, "trades.parquet", tape_schema())?,
            pending: Vec::new(),
        })
    }

    pub fn append(&mut self, rows: Vec<TapeRow>) -> Result<()> {
        self.pending.extend(rows);
        if self.pending.len() >= TAPE_ROW_GROUP_ROWS {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let p = std::mem::take(&mut self.pending);
        let i = |g: fn(&TapeRow) -> i64| -> ArrayRef { Arc::new(Int64Array::from_iter_values(p.iter().map(g))) };
        let cols: Vec<ArrayRef> = vec![
            i(|r| r.trade_id),
            i(|r| r.time_ns),
            i(|r| r.price_ticks),
            i(|r| r.qty_lots),
            Arc::new(BooleanArray::from(
                p.iter().map(|r| r.buyer_is_maker).collect::<Vec<_>>(),
            )),
            i(|r| r.maker_order_id),
            i(|r| r.taker_order_id),
            i(|r| r.maker_agent_id),
            i(|r| r.taker_agent_id),
            i(|r| r.maker_fee),
            Arc::new(StringArray::from_iter_values(p.iter().map(|r| &*r.maker_fee_asset))),
            i(|r| r.taker_fee),
            Arc::new(StringArray::from_iter_values(p.iter().map(|r| &*r.taker_fee_asset))),
        ];
        self.out.write(cols)
    }

    pub fn close(&mut self) -> Result<()> {
        self.flush()?;
        self.out.close()?;
        Ok(())
    }

    pub fn abort(&mut self) {
        self.out.abort();
    }
}

/// One `market_samples.parquet` row.
#[derive(Clone, Debug)]
pub struct SampleRow {
    pub ts_ns: i64,
    pub has_bid: bool,
    pub has_ask: bool,
    pub best_bid: Option<i64>,
    pub best_ask: Option<i64>,
    pub mid: Option<f64>,
    pub spread_bps: Option<f64>,
    pub trade_count: i64,
    pub last_price: Option<i64>,
}

pub fn write_market_samples(dir: &Path, rows: &[SampleRow]) -> Result<()> {
    let cols: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.ts_ns))),
        Arc::new(BooleanArray::from(rows.iter().map(|r| r.has_bid).collect::<Vec<_>>())),
        Arc::new(BooleanArray::from(rows.iter().map(|r| r.has_ask).collect::<Vec<_>>())),
        Arc::new(Int64Array::from(rows.iter().map(|r| r.best_bid).collect::<Vec<_>>())),
        Arc::new(Int64Array::from(rows.iter().map(|r| r.best_ask).collect::<Vec<_>>())),
        Arc::new(Float64Array::from(rows.iter().map(|r| r.mid).collect::<Vec<_>>())),
        Arc::new(Float64Array::from(
            rows.iter().map(|r| r.spread_bps).collect::<Vec<_>>(),
        )),
        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.trade_count))),
        Arc::new(Int64Array::from(rows.iter().map(|r| r.last_price).collect::<Vec<_>>())),
    ];
    let mut out = ParquetOut::create(dir, "market_samples.parquet", market_samples_schema())?;
    out.write(cols)?;
    out.close()?;
    Ok(())
}

pub fn write_final_balances(dir: &Path, rows: &[(i64, Arc<str>, i64, i64)]) -> Result<()> {
    let cols: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.0))),
        Arc::new(StringArray::from_iter_values(rows.iter().map(|r| &*r.1))),
        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.2))),
        Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.3))),
    ];
    let mut out = ParquetOut::create(dir, "final_balances.parquet", final_balances_schema())?;
    out.write(cols)?;
    out.close()?;
    Ok(())
}

/// `(bid, bid_qty, ask, ask_qty)` of one L1 observation.
type L1State = (Option<i64>, Option<i64>, Option<i64>, Option<i64>);

/// Opt-in `l1_changes.parquet`: one row per change of `(bid, bid_qty, ask, ask_qty)`.
pub struct L1Writer {
    out: ParquetOut,
    cols: [Vec<Option<i64>>; 5],
    last: Option<L1State>,
    pub rows: u64,
    pub error: Option<String>,
}

impl L1Writer {
    pub fn create(dir: &Path) -> Result<Self> {
        Ok(L1Writer {
            out: ParquetOut::create(dir, "l1_changes.parquet", l1_schema())?,
            cols: Default::default(),
            last: None,
            rows: 0,
            error: None,
        })
    }

    pub fn observe(
        &mut self,
        ts_ns: i64,
        bid: Option<i64>,
        bid_qty: Option<i64>,
        ask: Option<i64>,
        ask_qty: Option<i64>,
    ) {
        let state = (bid, bid_qty, ask, ask_qty);
        if self.last == Some(state) {
            return;
        }
        self.last = Some(state);
        self.cols[0].push(Some(ts_ns));
        self.cols[1].push(bid);
        self.cols[2].push(ask);
        self.cols[3].push(bid_qty);
        self.cols[4].push(ask_qty);
        self.rows += 1;
        if self.cols[0].len() >= TAPE_ROW_GROUP_ROWS {
            if let Err(e) = self.flush() {
                self.error.get_or_insert(format!("{e:#}"));
            }
        }
    }

    fn flush(&mut self) -> Result<()> {
        if self.cols[0].is_empty() {
            return Ok(());
        }
        let cols: Vec<ArrayRef> = self
            .cols
            .iter_mut()
            .map(|c| Arc::new(Int64Array::from(std::mem::take(c))) as ArrayRef)
            .collect();
        self.out.write(cols)
    }

    pub fn close(&mut self) -> Result<u64> {
        self.flush()?;
        self.out.close()
    }

    pub fn abort(&mut self) {
        self.out.abort();
    }
}

/// Opt-in `depth_samples.parquet`: one row per completed bucket.
pub struct DepthWriter {
    out: ParquetOut,
    pub max_ticks: i64,
    ts: Vec<i64>,
    best: [Vec<Option<i64>>; 2],
    lists: [Vec<(Vec<i32>, Vec<i64>)>; 2],
    pub rows: u64,
}

impl DepthWriter {
    pub fn create(dir: &Path, max_ticks: i64) -> Result<Self> {
        Ok(DepthWriter {
            out: ParquetOut::create(dir, "depth_samples.parquet", depth_schema())?,
            max_ticks,
            ts: Vec::new(),
            best: Default::default(),
            lists: Default::default(),
            rows: 0,
        })
    }

    /// `bid`/`ask`: `(best, [(price, lots)] best first)`; levels beyond `max_ticks` are dropped.
    pub fn sample(&mut self, ts_ns: i64, bids: &[(i64, i64)], asks: &[(i64, i64)]) -> Result<()> {
        self.ts.push(ts_ns);
        for (k, (levels, sign)) in [(bids, -1i64), (asks, 1i64)].into_iter().enumerate() {
            let best = levels.first().map(|l| l.0);
            self.best[k].push(best);
            let (mut dist, mut lots) = (Vec::new(), Vec::new());
            if let Some(b) = best {
                for &(p, q) in levels {
                    let d = (p - b) * sign;
                    if d > self.max_ticks {
                        break;
                    }
                    dist.push(i32::try_from(d)?);
                    lots.push(q);
                }
            }
            self.lists[k].push((dist, lots));
        }
        self.rows += 1;
        if self.ts.len() >= DEPTH_ROW_GROUP_ROWS {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if self.ts.is_empty() {
            return Ok(());
        }
        let list_arrays = |side: usize, lists: &mut Vec<(Vec<i32>, Vec<i64>)>| -> (ArrayRef, ArrayRef) {
            let mut db = ListBuilder::new(Int32Builder::new());
            let mut lb = ListBuilder::new(Int64Builder::new());
            let _ = side;
            for (d, l) in lists.drain(..) {
                db.values().append_slice(&d);
                db.append(true);
                lb.values().append_slice(&l);
                lb.append(true);
            }
            (Arc::new(db.finish()), Arc::new(lb.finish()))
        };
        let (bd, bl) = list_arrays(0, &mut self.lists[0]);
        let (ad, al) = list_arrays(1, &mut self.lists[1]);
        let cols: Vec<ArrayRef> = vec![
            Arc::new(Int64Array::from(std::mem::take(&mut self.ts))),
            Arc::new(Int64Array::from(std::mem::take(&mut self.best[0]))),
            Arc::new(Int64Array::from(std::mem::take(&mut self.best[1]))),
            bd,
            bl,
            ad,
            al,
        ];
        self.out.write(cols)
    }

    pub fn close(&mut self) -> Result<u64> {
        self.flush()?;
        self.out.close()
    }

    pub fn abort(&mut self) {
        self.out.abort();
    }
}
