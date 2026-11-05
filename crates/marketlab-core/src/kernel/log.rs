//! Event log: canonical JSON (sorted keys, compact separators, UTF-8 as is), incremental SHA-256
//! `log_hash` and chunked ZSTD parquet output (`events-NNNNN.parquet`, 10 000 rows).
//!
//! The hash covers the canonical bytes of every event in dispatch order, so two runs with the same
//! configuration and seed have the same `log_hash` bit for bit.

use arrow_array::{ArrayRef, Int64Array, RecordBatch, StringArray};
use arrow_buffer::{Buffer, OffsetBuffer, ScalarBuffer};
use arrow_schema::{DataType, Field, Schema};
use parquet::arrow::ArrowWriter;
use parquet::basic::{Compression, ZstdLevel};
use parquet::file::properties::WriterProperties;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Number of events per parquet chunk (and per row group).
pub const CHUNK_ROWS: usize = 10_000;

/// Kind of a logged event; the name is part of the canonical bytes (see [`LogKind::as_str`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogKind {
    /// An agent received `on_start`.
    AgentStart,
    /// A timer fired.
    AgentTimerFired,
    /// An execution report reached an agent.
    AgentExecutionReport,
    /// A public trade reached a subscriber.
    AgentTrade,
    /// An L1 quote reached a subscriber.
    AgentL1Quote,
    /// An L2 delta reached a subscriber.
    AgentL2Delta,
    /// A reference-feed print reached a subscriber.
    AgentReferenceTrade,
    /// An L1 conflation interval ended.
    KernelL1Flush,
    /// The exchange received a submission.
    ExchangeSubmitOrder,
    /// The exchange received a cancel request.
    ExchangeCancelOrder,
    /// The exchange received an amend request.
    ExchangeAmendOrder,
    /// A reference-feed print was dispatched.
    ReferenceFeedTick,
    /// The initial-liquidity withdrawal took place.
    InitialLiquidityWithdrawn,
    /// A message addressed to an unknown recipient was dropped.
    Undeliverable,
    /// Reserved kind name, never emitted by this kernel.
    AgentLegacyNoop,
}

impl LogKind {
    /// The canonical name of the kind (for example `"agent_start"`).
    pub fn as_str(self) -> &'static str {
        match self {
            LogKind::AgentStart => "agent_start",
            LogKind::AgentTimerFired => "agent_timer_fired",
            LogKind::AgentExecutionReport => "agent_execution_report",
            LogKind::AgentTrade => "agent_trade",
            LogKind::AgentL1Quote => "agent_l1_quote",
            LogKind::AgentL2Delta => "agent_l2_delta",
            LogKind::AgentReferenceTrade => "agent_reference_trade",
            LogKind::KernelL1Flush => "kernel_l1_flush",
            LogKind::ExchangeSubmitOrder => "exchange_submit_order",
            LogKind::ExchangeCancelOrder => "exchange_cancel_order",
            LogKind::ExchangeAmendOrder => "exchange_amend_order",
            LogKind::ReferenceFeedTick => "reference_feed_tick",
            LogKind::InitialLiquidityWithdrawn => "initial_liquidity_withdrawn",
            LogKind::Undeliverable => "undeliverable",
            LogKind::AgentLegacyNoop => "agent_legacy_noop",
        }
    }

    /// `{"kind":"<name>","payload":` (kind names need no JSON escaping).
    #[inline]
    fn canonical_prefix(self) -> &'static [u8] {
        macro_rules! p {
            ($n:literal) => {
                concat!("{\"kind\":\"", $n, "\",\"payload\":").as_bytes()
            };
        }
        match self {
            LogKind::AgentStart => p!("agent_start"),
            LogKind::AgentTimerFired => p!("agent_timer_fired"),
            LogKind::AgentExecutionReport => p!("agent_execution_report"),
            LogKind::AgentTrade => p!("agent_trade"),
            LogKind::AgentL1Quote => p!("agent_l1_quote"),
            LogKind::AgentL2Delta => p!("agent_l2_delta"),
            LogKind::AgentReferenceTrade => p!("agent_reference_trade"),
            LogKind::KernelL1Flush => p!("kernel_l1_flush"),
            LogKind::ExchangeSubmitOrder => p!("exchange_submit_order"),
            LogKind::ExchangeCancelOrder => p!("exchange_cancel_order"),
            LogKind::ExchangeAmendOrder => p!("exchange_amend_order"),
            LogKind::ReferenceFeedTick => p!("reference_feed_tick"),
            LogKind::InitialLiquidityWithdrawn => p!("initial_liquidity_withdrawn"),
            LogKind::Undeliverable => p!("undeliverable"),
            LogKind::AgentLegacyNoop => p!("agent_legacy_noop"),
        }
    }
}

/// Payload of a log event; keys are written in sorted order by construction.
#[derive(Clone, Copy, Debug)]
pub enum LogPayload<'a> {
    /// No payload fields (`{}`).
    Empty,
    /// Timer fired.
    Timer {
        /// Timer identifier.
        timer_id: &'a str,
    },
    /// Execution report delivered.
    Report {
        /// Exchange-assigned order id.
        order_id: i64,
        /// Order status name.
        status: &'a str,
    },
    /// Public trade delivered.
    Trade {
        /// Symbol.
        symbol: &'a str,
        /// Exchange-assigned trade id.
        trade_id: i64,
    },
    /// L1 quote delivered.
    Quote {
        /// Symbol.
        symbol: &'a str,
    },
    /// L2 delta delivered.
    L2 {
        /// Book side of the delta.
        side: &'a str,
        /// Symbol.
        symbol: &'a str,
    },
    /// Reference print delivered.
    Reference {
        /// Aggressor side of the print.
        aggressor_side: &'a str,
        /// Price in ticks.
        price: i64,
        /// Symbol.
        symbol: &'a str,
        /// Instant of the print.
        time_ns: i64,
    },
    /// L1 conflation flush.
    Flush {
        /// Whether a held quote was delivered.
        delivered: bool,
        /// Symbol.
        symbol: &'a str,
    },
    /// Order submission received by the exchange.
    Submit {
        /// Submitting agent.
        agent_id: i64,
        /// Symbol.
        symbol: &'a str,
    },
    /// Cancel or amend received by the exchange.
    OrderRef {
        /// Requesting agent.
        agent_id: i64,
        /// Exchange-assigned order id.
        order_id: i64,
    },
    /// Reference-feed print dispatched.
    FeedTick {
        /// Index of the print in the feed.
        index: i64,
        /// Symbol.
        symbol: &'a str,
    },
    /// Initial-liquidity withdrawal.
    Withdrawn {
        /// Instant of the withdrawal.
        at_ns: i64,
        /// Lots of the designated agent at the best ask.
        resting_lots_at_best_ask: i64,
        /// Lots of the designated agent at the best bid.
        resting_lots_at_best_bid: i64,
        /// Total lots cancelled.
        lots_cancelled: i64,
        /// Orders cancelled.
        orders_cancelled: i64,
    },
    /// Recipient unknown.
    Undeliverable,
}

/// Decimal text of `v` (plain base-10, no padding).
#[inline]
pub fn push_i64(buf: &mut Vec<u8>, v: i64) {
    buf.extend_from_slice(itoa::Buffer::new().format(v).as_bytes());
}

/// JSON string escaping `"`, `\` and control characters; everything else is raw UTF-8.
#[inline]
pub fn push_str(buf: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    if bytes.iter().all(|&b| b >= 0x20 && b != b'"' && b != b'\\') {
        // common case (symbols, statuses, timer ids): nothing to escape
        buf.reserve(bytes.len() + 2);
        buf.push(b'"');
        buf.extend_from_slice(bytes);
        buf.push(b'"');
        return;
    }
    push_str_escaped(buf, bytes);
}

#[cold]
fn push_str_escaped(buf: &mut Vec<u8>, bytes: &[u8]) {
    buf.push(b'"');
    for &b in bytes {
        match b {
            b'"' => buf.extend_from_slice(b"\\\""),
            b'\\' => buf.extend_from_slice(b"\\\\"),
            b'\n' => buf.extend_from_slice(b"\\n"),
            b'\r' => buf.extend_from_slice(b"\\r"),
            b'\t' => buf.extend_from_slice(b"\\t"),
            0x08 => buf.extend_from_slice(b"\\b"),
            0x0c => buf.extend_from_slice(b"\\f"),
            0..=0x1f => {
                buf.extend_from_slice(b"\\u00");
                buf.push(b"0123456789abcdef"[(b >> 4) as usize]);
                buf.push(b"0123456789abcdef"[(b & 15) as usize]);
            }
            _ => buf.push(b),
        }
    }
    buf.push(b'"');
}

fn key_i(buf: &mut Vec<u8>, first: bool, k: &str, v: i64) {
    if !first {
        buf.push(b',');
    }
    buf.push(b'"');
    buf.extend_from_slice(k.as_bytes());
    buf.extend_from_slice(b"\":");
    push_i64(buf, v);
}
fn key_s(buf: &mut Vec<u8>, first: bool, k: &str, v: &str) {
    if !first {
        buf.push(b',');
    }
    buf.push(b'"');
    buf.extend_from_slice(k.as_bytes());
    buf.extend_from_slice(b"\":");
    push_str(buf, v);
}
fn key_b(buf: &mut Vec<u8>, first: bool, k: &str, v: bool) {
    if !first {
        buf.push(b',');
    }
    buf.push(b'"');
    buf.extend_from_slice(k.as_bytes());
    buf.extend_from_slice(b"\":");
    buf.extend_from_slice(if v { b"true" } else { b"false" });
}

impl LogPayload<'_> {
    /// Appends the canonical JSON of the payload object.
    pub fn write_json(&self, b: &mut Vec<u8>) {
        b.push(b'{');
        match *self {
            LogPayload::Empty => {}
            LogPayload::Timer { timer_id } => key_s(b, true, "timer_id", timer_id),
            LogPayload::Report { order_id, status } => {
                key_i(b, true, "order_id", order_id);
                key_s(b, false, "status", status);
            }
            LogPayload::Trade { symbol, trade_id } => {
                key_s(b, true, "symbol", symbol);
                key_i(b, false, "trade_id", trade_id);
            }
            LogPayload::Quote { symbol } => key_s(b, true, "symbol", symbol),
            LogPayload::L2 { side, symbol } => {
                key_s(b, true, "side", side);
                key_s(b, false, "symbol", symbol);
            }
            LogPayload::Reference {
                aggressor_side,
                price,
                symbol,
                time_ns,
            } => {
                key_s(b, true, "aggressor_side", aggressor_side);
                key_i(b, false, "price", price);
                key_s(b, false, "symbol", symbol);
                key_i(b, false, "time_ns", time_ns);
            }
            LogPayload::Flush { delivered, symbol } => {
                key_b(b, true, "delivered", delivered);
                key_s(b, false, "symbol", symbol);
            }
            LogPayload::Submit { agent_id, symbol } => {
                key_i(b, true, "agent_id", agent_id);
                key_s(b, false, "symbol", symbol);
            }
            LogPayload::OrderRef { agent_id, order_id } => {
                key_i(b, true, "agent_id", agent_id);
                key_i(b, false, "order_id", order_id);
            }
            LogPayload::FeedTick { index, symbol } => {
                key_i(b, true, "index", index);
                key_s(b, false, "symbol", symbol);
            }
            LogPayload::Withdrawn {
                at_ns,
                resting_lots_at_best_ask,
                resting_lots_at_best_bid,
                lots_cancelled,
                orders_cancelled,
            } => {
                key_i(b, true, "at_ns", at_ns);
                key_i(b, false, "i5_lots_at_best_ask", resting_lots_at_best_ask);
                key_i(b, false, "i5_lots_at_best_bid", resting_lots_at_best_bid);
                key_i(b, false, "lots_cancelled", lots_cancelled);
                key_i(b, false, "orders_cancelled", orders_cancelled);
            }
            LogPayload::Undeliverable => key_s(b, true, "reason", "unknown_recipient"),
        }
        b.push(b'}');
    }
}

/// Canonical bytes of one event given the already-serialised payload JSON:
/// `{"kind":..,"payload":..,"recipient_id":..,"sender_id":..,"seq":..,"time_ns":..}`.
pub fn write_canonical(
    buf: &mut Vec<u8>,
    time_ns: i64,
    seq: i64,
    kind: &str,
    sender_id: i64,
    recipient_id: i64,
    payload_json: &[u8],
) {
    buf.extend_from_slice(b"{\"kind\":");
    push_str(buf, kind);
    buf.extend_from_slice(b",\"payload\":");
    buf.extend_from_slice(payload_json);
    buf.extend_from_slice(b",\"recipient_id\":");
    push_i64(buf, recipient_id);
    buf.extend_from_slice(b",\"sender_id\":");
    push_i64(buf, sender_id);
    buf.extend_from_slice(b",\"seq\":");
    push_i64(buf, seq);
    buf.extend_from_slice(b",\"time_ns\":");
    push_i64(buf, time_ns);
    buf.push(b'}');
}

/// An event kept in memory (`LogSink::Memory`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogRecord {
    /// Dispatch instant.
    pub time_ns: i64,
    /// Queue sequence number.
    pub seq: i64,
    /// Event kind.
    pub kind: LogKind,
    /// Sender id.
    pub sender_id: i64,
    /// Recipient id.
    pub recipient_id: i64,
    /// Canonical payload JSON.
    pub payload_json: String,
}

/// Where the event log keeps its events.
#[derive(Clone, Debug)]
pub enum LogSink {
    /// Only count: no serialisation, no hash (`log_hash` is `None`). Opt-in live mode of the
    /// CLI (`--event-log none`); never the default.
    CountOnly,
    /// Only count and hash.
    HashOnly,
    /// Also keep every record in memory (tests).
    Memory,
    /// Write `events-NNNNN.parquet` chunks into this directory.
    Parquet(PathBuf),
}

/// Final figures of an event log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogSummary {
    /// Number of events logged.
    pub event_count: u64,
    /// Lower-case hex SHA-256 of the canonical bytes.
    pub log_hash: String,
    /// File names of the parquet chunks written.
    pub chunk_files: Vec<String>,
}

#[derive(Clone, Debug, Default)]
struct Chunk {
    time_ns: Vec<i64>,
    seq: Vec<i64>,
    kind: Vec<LogKind>,
    sender: Vec<i64>,
    recipient: Vec<i64>,
    /// Concatenated payload JSON (valid UTF-8: built only from `&str` and ASCII).
    payload: Vec<u8>,
    /// Arrow offsets into `payload` (starts with 0 once the first row is pushed).
    offsets: Vec<i32>,
}

/// Canonical bytes are hashed in batches of about this size (SHA-256 of a concatenation does
/// not depend on how the input is split into `update` calls).
const HASH_BATCH: usize = 32 * 1024;

/// Event log: counts, hashes and stores the events of a run according to its [`LogSink`].
#[derive(Clone)]
pub struct EventLog {
    hasher: Sha256,
    count: u64,
    /// Canonical bytes not yet fed to `hasher`.
    hbuf: Vec<u8>,
    sink: LogSink,
    records: Vec<LogRecord>,
    chunk: Chunk,
    chunk_index: u32,
    chunk_files: Vec<String>,
}

impl EventLog {
    /// Creates an empty log writing to `sink`.
    pub fn new(sink: LogSink) -> Self {
        EventLog {
            hasher: Sha256::new(),
            count: 0,
            hbuf: Vec::with_capacity(HASH_BATCH + 512),
            sink,
            records: Vec::new(),
            chunk: Chunk::default(),
            chunk_index: 0,
            chunk_files: Vec::new(),
        }
    }

    /// Log that counts and hashes only.
    pub fn hash_only() -> Self {
        Self::new(LogSink::HashOnly)
    }

    /// Records one event: updates the hash and the sink.
    ///
    /// # Panics
    /// On parquet I/O failure at a chunk boundary (a run must never publish a log that silently
    /// lost events).
    pub fn record(
        &mut self,
        time_ns: i64,
        seq: i64,
        kind: LogKind,
        sender_id: i64,
        recipient_id: i64,
        payload: &LogPayload,
    ) {
        let t00 = crate::prof::now();
        self.count += 1;
        if matches!(self.sink, LogSink::CountOnly) {
            return;
        }
        // canonical bytes straight into the pending hash buffer; the payload JSON is the slice
        // [p0, p1) of it (same bytes as `write_canonical`)
        let hb = &mut self.hbuf;
        hb.extend_from_slice(kind.canonical_prefix());
        let p0 = hb.len();
        payload.write_json(hb);
        let p1 = hb.len();
        hb.extend_from_slice(b",\"recipient_id\":");
        push_i64(hb, recipient_id);
        hb.extend_from_slice(b",\"sender_id\":");
        push_i64(hb, sender_id);
        hb.extend_from_slice(b",\"seq\":");
        push_i64(hb, seq);
        hb.extend_from_slice(b",\"time_ns\":");
        push_i64(hb, time_ns);
        hb.push(b'}');
        crate::prof::add(9, t00);
        let t0 = crate::prof::now();
        match &self.sink {
            LogSink::CountOnly | LogSink::HashOnly => {}
            LogSink::Memory => self.records.push(LogRecord {
                time_ns,
                seq,
                kind,
                sender_id,
                recipient_id,
                payload_json: String::from_utf8_lossy(&hb[p0..p1]).into_owned(),
            }),
            LogSink::Parquet(_) => {
                let c = &mut self.chunk;
                if c.offsets.is_empty() {
                    c.offsets.push(0);
                }
                c.time_ns.push(time_ns);
                c.seq.push(seq);
                c.kind.push(kind);
                c.sender.push(sender_id);
                c.recipient.push(recipient_id);
                c.payload.extend_from_slice(&hb[p0..p1]);
                c.offsets
                    .push(i32::try_from(c.payload.len()).expect("event-log chunk payload exceeds 2 GiB"));
            }
        }
        crate::prof::add(11, t0);
        if hb.len() >= HASH_BATCH {
            let t0 = crate::prof::now();
            self.hasher.update(&*hb);
            hb.clear();
            crate::prof::add(10, t0);
        }
        if self.chunk.time_ns.len() >= CHUNK_ROWS {
            let t1 = crate::prof::now();
            self.flush_chunk().expect("failed to write event-log chunk");
            crate::prof::add(12, t1);
        }
        crate::prof::add(8, t00);
    }

    /// Number of events recorded so far.
    pub fn event_count(&self) -> u64 {
        self.count
    }

    /// Lower-case hex SHA-256 over every canonical event so far.
    /// (Empty-input hash for `LogSink::CountOnly`, which hashes nothing: use [`Self::hashes`].)
    pub fn log_hash(&self) -> String {
        let mut h = self.hasher.clone();
        h.update(&self.hbuf);
        hex::encode(h.finalize())
    }

    /// Whether this log computes `log_hash` (every sink but `CountOnly`).
    pub fn hashes(&self) -> bool {
        !matches!(self.sink, LogSink::CountOnly)
    }

    /// Events kept in memory (empty unless the sink is `LogSink::Memory`).
    pub fn records(&self) -> &[LogRecord] {
        &self.records
    }

    fn flush_chunk(&mut self) -> Result<(), String> {
        let LogSink::Parquet(dir) = &self.sink else {
            return Ok(());
        };
        if self.chunk.time_ns.is_empty() {
            return Ok(());
        }
        // keep the allocations for the next chunk
        let cap = |v: &Vec<i64>| Vec::with_capacity(v.capacity());
        let c = &mut self.chunk;
        let next = Chunk {
            time_ns: cap(&c.time_ns),
            seq: cap(&c.seq),
            kind: Vec::with_capacity(c.kind.capacity()),
            sender: cap(&c.sender),
            recipient: cap(&c.recipient),
            payload: Vec::with_capacity(c.payload.capacity()),
            offsets: Vec::with_capacity(c.offsets.capacity()),
        };
        let c = std::mem::replace(&mut self.chunk, next);
        self.chunk_index += 1;
        let name = format!("events-{:05}.parquet", self.chunk_index);
        write_chunk(dir, &name, c)?;
        self.chunk_files.push(name);
        Ok(())
    }

    /// Flushes the partial last chunk and returns the summary (the log stays usable).
    ///
    /// # Errors
    /// A message if the parquet chunk cannot be written.
    pub fn finish(&mut self) -> Result<LogSummary, String> {
        self.flush_chunk()?;
        Ok(LogSummary {
            event_count: self.count,
            log_hash: self.log_hash(),
            chunk_files: self.chunk_files.clone(),
        })
    }
}

fn chunk_schema() -> Arc<Schema> {
    Arc::new(Schema::new(vec![
        Field::new("time_ns", DataType::Int64, true),
        Field::new("seq", DataType::Int64, true),
        Field::new("kind", DataType::Utf8, true),
        Field::new("sender_id", DataType::Int64, true),
        Field::new("recipient_id", DataType::Int64, true),
        Field::new("payload_json", DataType::Utf8, true),
    ]))
}

/// Writer properties of the event-log chunks: ZSTD at the default level, one row group per
/// chunk, and dictionary encoding OFF. The values are identical either way; only the encoding
/// inside the file differs. Measured: about 25-30 % less time per chunk and smaller files, because
/// time_ns/seq are unique per row and payload_json compresses better with ZSTD than with a
/// dictionary.
fn chunk_props() -> WriterProperties {
    WriterProperties::builder()
        .set_compression(Compression::ZSTD(ZstdLevel::default()))
        .set_max_row_group_size(CHUNK_ROWS)
        .set_dictionary_enabled(false)
        .build()
}

fn write_chunk(dir: &Path, name: &str, c: Chunk) -> Result<(), String> {
    let e = |x: &dyn std::fmt::Display| x.to_string();
    std::fs::create_dir_all(dir).map_err(|x| e(&x))?;
    let payload = StringArray::try_new(
        OffsetBuffer::new(ScalarBuffer::from(c.offsets)),
        Buffer::from_vec(c.payload),
        None,
    )
    .map_err(|x| e(&x))?;
    let cols: Vec<ArrayRef> = vec![
        Arc::new(Int64Array::from(c.time_ns)),
        Arc::new(Int64Array::from(c.seq)),
        Arc::new(StringArray::from_iter_values(c.kind.iter().map(|k| k.as_str()))),
        Arc::new(Int64Array::from(c.sender)),
        Arc::new(Int64Array::from(c.recipient)),
        Arc::new(payload),
    ];
    let batch = RecordBatch::try_new(chunk_schema(), cols).map_err(|x| e(&x))?;
    let tmp = dir.join(format!(".{name}.tmp"));
    let file = std::fs::File::create(&tmp).map_err(|x| e(&x))?;
    let mut w = ArrowWriter::try_new(
        std::io::BufWriter::with_capacity(1 << 16, file),
        chunk_schema(),
        Some(chunk_props()),
    )
    .map_err(|x| e(&x))?;
    w.write(&batch).map_err(|x| e(&x))?;
    let mut bw = w.into_inner().map_err(|x| e(&x))?;
    std::io::Write::flush(&mut bw).map_err(|x| e(&x))?;
    drop(bw);
    std::fs::rename(&tmp, dir.join(name)).map_err(|x| e(&x))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canon(payload: LogPayload, kind: &str, t: i64, seq: i64, s: i64, r: i64) -> String {
        let mut p = Vec::new();
        payload.write_json(&mut p);
        let mut b = Vec::new();
        write_canonical(&mut b, t, seq, kind, s, r, &p);
        String::from_utf8(b).unwrap()
    }

    #[test]
    fn canonical_example_from_note() {
        let s = canon(
            LogPayload::Report {
                order_id: 12,
                status: "FILLED",
            },
            "agent_execution_report",
            5,
            3,
            -2,
            7,
        );
        assert_eq!(
            s,
            r#"{"kind":"agent_execution_report","payload":{"order_id":12,"status":"FILLED"},"recipient_id":7,"sender_id":-2,"seq":3,"time_ns":5}"#
        );
    }

    #[test]
    fn payload_shapes_sorted() {
        let j = |p: LogPayload| {
            let mut b = Vec::new();
            p.write_json(&mut b);
            String::from_utf8(b).unwrap()
        };
        assert_eq!(j(LogPayload::Empty), "{}");
        assert_eq!(
            j(LogPayload::Flush {
                delivered: false,
                symbol: "BTCUSDT"
            }),
            r#"{"delivered":false,"symbol":"BTCUSDT"}"#
        );
        assert_eq!(
            j(LogPayload::Reference {
                aggressor_side: "BUY",
                price: -3,
                symbol: "X",
                time_ns: 9
            }),
            r#"{"aggressor_side":"BUY","price":-3,"symbol":"X","time_ns":9}"#
        );
        assert_eq!(j(LogPayload::Undeliverable), r#"{"reason":"unknown_recipient"}"#);
        assert_eq!(
            j(LogPayload::Timer {
                timer_id: "a\"ñ\n\u{1}"
            }),
            "{\"timer_id\":\"a\\\"ñ\\n\\u0001\"}"
        );
        assert_eq!(
            j(LogPayload::Withdrawn {
                at_ns: 1,
                resting_lots_at_best_ask: 2,
                resting_lots_at_best_bid: 3,
                lots_cancelled: 4,
                orders_cancelled: 5
            }),
            r#"{"at_ns":1,"i5_lots_at_best_ask":2,"i5_lots_at_best_bid":3,"lots_cancelled":4,"orders_cancelled":5}"#
        );
    }

    #[test]
    fn int_edges() {
        let mut b = Vec::new();
        push_i64(&mut b, i64::MIN);
        b.push(b' ');
        push_i64(&mut b, 0);
        assert_eq!(String::from_utf8(b).unwrap(), "-9223372036854775808 0");
    }

    #[test]
    fn hash_is_incremental_sha256_of_concat() {
        let mut log = EventLog::new(LogSink::Memory);
        log.record(
            5,
            3,
            LogKind::AgentExecutionReport,
            -2,
            7,
            &LogPayload::Report {
                order_id: 12,
                status: "FILLED",
            },
        );
        log.record(6, 4, LogKind::AgentStart, -1, 0, &LogPayload::Empty);
        let mut all = Vec::new();
        for r in log.records() {
            write_canonical(
                &mut all,
                r.time_ns,
                r.seq,
                r.kind.as_str(),
                r.sender_id,
                r.recipient_id,
                r.payload_json.as_bytes(),
            );
        }
        assert_eq!(log.log_hash(), hex::encode(Sha256::digest(&all)));
        assert_eq!(log.event_count(), 2);
    }

    #[test]
    fn parquet_chunks_roundtrip() {
        let dir = std::env::temp_dir().join(format!("mlrs-log-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut log = EventLog::new(LogSink::Parquet(dir.clone()));
        for i in 0..(CHUNK_ROWS as i64 + 5) {
            log.record(
                i,
                i,
                LogKind::AgentTimerFired,
                1,
                1,
                &LogPayload::Timer { timer_id: "w" },
            );
        }
        let sum = log.finish().unwrap();
        assert_eq!(sum.chunk_files, vec!["events-00001.parquet", "events-00002.parquet"]);
        let f = std::fs::File::open(dir.join("events-00002.parquet")).unwrap();
        let rdr = parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder::try_new(f)
            .unwrap()
            .build()
            .unwrap();
        let rows: usize = rdr.map(|b| b.unwrap().num_rows()).sum();
        assert_eq!(rows, 5);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
