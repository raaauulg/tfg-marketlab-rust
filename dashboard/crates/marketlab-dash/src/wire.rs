//! Messages of the feed protocol `mlf/1` (`dashboard/protocol/mlf1.md`) and their MessagePack encoding.
//!
//! Every message is one MessagePack map. Numeric arrays travel as a `bin` of little-endian values whose
//! key carries the element type as a suffix (`p_i32`, `q_f64`, ...): the structs below spell the wire
//! keys out, and [`Bin`] holds the raw bytes of one column. The encoding is deterministic: the same
//! message always gives the same bytes (struct fields in declaration order, JSON maps in insertion
//! order, integers in their shortest form, floats always as `float64`).
//!
//! The decoding side ([`decode_frame`], [`peek`], [`col`]) exists for the recordings and the tests.

use anyhow::{bail, Context, Result};
use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_derive::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fmt;

/// Version of the protocol spoken by this server.
pub const PROTO: u32 = 1;

/// Price sent for an empty side of the touch.
pub const EMPTY_PRICE: i32 = i32::MIN;

/// Reserved group id of the own desk (any seat).
pub const DESK_GROUP: u8 = 253;
/// Reserved group id of the initial liquidity seeded by the exchange (its owner is not an agent).
pub const SEEDED_GROUP: u8 = 254;
/// Reserved group id of what belongs to no known group (a feed without groups).
pub const NO_GROUP: u8 = 255;

/// Trade flag: the maker or the taker is a seat of the desk.
pub const FLAG_OWN_SEAT: u8 = 1;
/// Trade flag: the taker order was injected from outside.
pub const FLAG_INJECTED: u8 = 2;

/// `flow` kinds.
pub const FLOW_SUBMIT: u8 = 0;
/// `flow` kind of a cancel request.
pub const FLOW_CANCEL: u8 = 1;
/// `flow` kind of an amend request.
pub const FLOW_AMEND: u8 = 2;
/// `flow` kind of a rejection.
pub const FLOW_REJECT: u8 = 3;

/// `lat` direction: market data and reports reaching the agent (the probe's *outbound* latency).
pub const LAT_TO_AGENT: u8 = 0;
/// `lat` direction: requests reaching the exchange (the probe's *inbound* latency).
pub const LAT_TO_EXCHANGE: u8 = 1;

// ---- columns ------------------------------------------------------------------------------------

/// The bytes of one numeric column, sent as a MessagePack `bin`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Bin(pub Vec<u8>);

impl Bin {
    /// Whether the column has no element.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl Serialize for Bin {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        s.serialize_bytes(&self.0)
    }
}

struct BinVisitor;

impl<'de> Visitor<'de> for BinVisitor {
    type Value = Bin;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a binary column")
    }

    fn visit_bytes<E: de::Error>(self, v: &[u8]) -> std::result::Result<Bin, E> {
        Ok(Bin(v.to_vec()))
    }

    fn visit_byte_buf<E: de::Error>(self, v: Vec<u8>) -> std::result::Result<Bin, E> {
        Ok(Bin(v))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Bin, A::Error> {
        let mut out = Vec::new();
        while let Some(b) = seq.next_element::<u8>()? {
            out.push(b);
        }
        Ok(Bin(out))
    }
}

impl<'de> Deserialize<'de> for Bin {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Bin, D::Error> {
        d.deserialize_bytes(BinVisitor)
    }
}

/// An element type of a numeric column.
pub trait Elem: Copy {
    /// Bytes of one element.
    const SIZE: usize;
    /// Appends the little-endian bytes of `self`.
    fn put(self, out: &mut Vec<u8>);
    /// Reads one element from `SIZE` little-endian bytes.
    fn get(bytes: &[u8]) -> Self;
}

macro_rules! elem {
    ($t:ty, $n:expr) => {
        impl Elem for $t {
            const SIZE: usize = $n;
            fn put(self, out: &mut Vec<u8>) {
                out.extend_from_slice(&self.to_le_bytes());
            }
            fn get(bytes: &[u8]) -> Self {
                let mut a = [0u8; $n];
                a.copy_from_slice(&bytes[..$n]);
                <$t>::from_le_bytes(a)
            }
        }
    };
}
elem!(i8, 1);
elem!(u8, 1);
elem!(u16, 2);
elem!(i32, 4);
elem!(u32, 4);
elem!(f64, 8);

/// Appends one element to a column.
pub fn push<T: Elem>(col: &mut Bin, v: T) {
    v.put(&mut col.0);
}

/// A column built from values.
pub fn bin<T: Elem>(values: impl IntoIterator<Item = T>) -> Bin {
    let mut b = Bin::default();
    for v in values {
        push(&mut b, v);
    }
    b
}

/// The values of a column.
///
/// # Errors
/// Fails if the length of the column is not a multiple of the element size.
pub fn col<T: Elem>(b: &Bin) -> Result<Vec<T>> {
    if !b.0.len().is_multiple_of(T::SIZE) {
        bail!("column of {} bytes is not a multiple of {}", b.0.len(), T::SIZE);
    }
    Ok(b.0.chunks_exact(T::SIZE).map(T::get).collect())
}

// ---- frames -------------------------------------------------------------------------------------

/// Touch at the end of each quantum of a frame.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct L1 {
    /// Best bid (offset from `price_base`; [`EMPTY_PRICE`] when empty).
    pub bb_i32: Bin,
    /// Quantity at the best bid, in lots.
    pub bq_f64: Bin,
    /// Best ask.
    pub ba_i32: Bin,
    /// Quantity at the best ask.
    pub aq_f64: Bin,
}

/// Level rows: quantity after the change at the end of quantum `q0 + k`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct BookRows {
    /// `true` on a key frame: the rows with `k = 0` are the complete book.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<bool>,
    /// Quantum offset of each row.
    pub k_u16: Bin,
    /// Side: +1 bid, -1 ask.
    pub s_i8: Bin,
    /// Price offset.
    pub p_i32: Bin,
    /// Quantity after the change (0 removes the level).
    pub q_f64: Bin,
}

/// Trades, one row each, never merged.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Trades {
    /// Execution time, ns since the start of the session.
    pub ts_f64: Bin,
    /// Price offset.
    pub p_i32: Bin,
    /// Quantity in lots.
    pub q_f64: Bin,
    /// Aggressor: +1 buy, -1 sell.
    pub a_i8: Bin,
    /// Group of the taker.
    pub tg_u8: Bin,
    /// Group of the maker.
    pub mg_u8: Bin,
    /// Best bid just before the trade.
    pub pb_i32: Bin,
    /// Best ask just before the trade.
    pub pa_i32: Bin,
    /// Flags ([`FLAG_OWN_SEAT`], [`FLAG_INJECTED`]).
    pub fl_u8: Bin,
}

/// Prints of the reference (perpetual).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Refs {
    /// Dispatch time.
    pub ts_f64: Bin,
    /// Price offset.
    pub p_i32: Bin,
    /// Aggressor sign.
    pub s_i8: Bin,
}

/// Order messages by group and kind, per quantum.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Flow {
    /// Quantum offset.
    pub k_u16: Bin,
    /// Group.
    pub g_u8: Bin,
    /// Kind ([`FLOW_SUBMIT`], [`FLOW_CANCEL`], [`FLOW_AMEND`], [`FLOW_REJECT`]).
    pub kind_u8: Bin,
    /// Count.
    pub c_u32: Bin,
}

/// Per agent (index = agent id): balances, cumulative maker / taker notional and cumulative fees.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Acct {
    /// Quote asset (free + locked), in units of the quote asset.
    pub quote_f64: Bin,
    /// Base asset (free + locked), in units of the base asset.
    pub base_f64: Bin,
    /// Cumulative notional traded as maker, in units of the quote asset.
    pub mkr_f64: Bin,
    /// Cumulative notional traded as taker, in units of the quote asset.
    pub tkr_f64: Bin,
    /// Cumulative fees paid to the exchange in the quote asset, in units of the quote asset (a rebate is
    /// negative). The balances already include them. Absent in recordings written before the column existed.
    #[serde(default)]
    pub feeq_f64: Bin,
    /// Cumulative fees paid to the exchange in the base asset, in units of the base asset (a rebate is
    /// negative). The balances already include them. Absent in recordings written before the column existed.
    #[serde(default)]
    pub feeb_f64: Bin,
}

/// Latency samples since the previous slow block.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Lat {
    /// Group.
    pub g_u8: Bin,
    /// Direction ([`LAT_TO_AGENT`], [`LAT_TO_EXCHANGE`]).
    pub dir_u8: Bin,
    /// Half-octave bin of the probes' histograms.
    pub bin_u8: Bin,
    /// Count.
    pub c_u32: Bin,
}

/// Who owns the liquidity near the touch.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Own {
    /// Side.
    pub s_i8: Bin,
    /// Price offset.
    pub p_i32: Bin,
    /// Group of the owners.
    pub g_u8: Bin,
    /// Quantity owned by the group at the level, in lots.
    pub q_f64: Bin,
}

/// Running identity of the world.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct HashInfo {
    /// Event-log hash so far.
    pub log: String,
    /// Events logged so far.
    pub events: u64,
}

/// Pacing of the session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Perf {
    /// Achieved speed (simulated seconds per wall second) since the previous slow block; 0 when not
    /// paced against the wall clock.
    pub speed: f64,
    /// How far the simulation is behind the pacing target, in wall milliseconds.
    pub lag_ms: f64,
    /// Events logged per simulated second since the previous slow block.
    pub events_per_s: f64,
}

/// One open order of a seat.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SeatOpen {
    /// Exchange order id.
    pub order_id: i64,
    /// Client order id.
    pub cid: String,
    /// +1 buy, -1 sell.
    pub side: i8,
    /// Limit price in absolute ticks (`None` for a market order).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<i64>,
    /// Open quantity in lots.
    pub remaining: i64,
}

/// One execution report of a seat.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SeatReport {
    /// Exchange time of the report.
    pub ts: i64,
    /// Exchange order id.
    pub order_id: i64,
    /// Client order id.
    pub cid: String,
    /// Status (`ACCEPTED`, `FILLED`, ...).
    pub status: String,
    /// Quantity filled by this report, in lots.
    pub qty: i64,
    /// Price of the fill in absolute ticks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<i64>,
    /// Quantity still open.
    pub remaining: i64,
    /// Reject reason.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// State of one seat of the desk.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SeatSlow {
    /// Index of the seat.
    pub seat: u32,
    /// Position in lots relative to the start (one element).
    pub pos_f64: Bin,
    /// Cash in tick·lot units relative to the start (one element).
    pub cash_f64: Bin,
    /// Open orders.
    pub open: Vec<SeatOpen>,
    /// Reports since the previous slow block.
    pub reports: Vec<SeatReport>,
}

/// The low-cadence block, attached about once per simulated second.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Slow {
    /// Balances per agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acct: Option<Acct>,
    /// Latency samples.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lat: Option<Lat>,
    /// Owners near the touch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own: Option<Own>,
    /// Running hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hash: Option<HashInfo>,
    /// Pacing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perf: Option<Perf>,
    /// Seats of the desk (absent without seats).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seats: Option<Vec<SeatSlow>>,
}

/// One frame (`t: "f"`): `n` consecutive quanta of one feed from quantum `q0`. Empty tables are left
/// out; `l1` is always present.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Frame {
    /// Always `"f"`.
    pub t: String,
    /// Feed id.
    pub feed: u8,
    /// Instrument of the feed the frame is of (`hello` `feeds[].instruments`, draft 7); absent = `0`, the
    /// feed's own book. Never written for instrument `0`, so the frames of a feed with one instrument are those
    /// of earlier drafts byte for byte.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inst: Option<u8>,
    /// First quantum.
    pub q0: u64,
    /// Number of quanta.
    pub n: u32,
    /// Touch at the end of each quantum.
    pub l1: L1,
    /// Level rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub book: Option<BookRows>,
    /// Trades.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tr: Option<Trades>,
    /// Reference prints.
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub refs: Option<Refs>,
    /// Order flow.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow: Option<Flow>,
    /// Low-cadence block.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slow: Option<Slow>,
    /// Wall-clock instant, in ms since the Unix epoch, at which the end of the last quantum was due
    /// (only while a live session is paced; set by the session, not by the framer).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_ms: Option<f64>,
}

impl Frame {
    /// Whether this is a key frame.
    pub fn is_key(&self) -> bool {
        self.book.as_ref().and_then(|b| b.key).unwrap_or(false)
    }

    /// The envelope of the frame, as [`peek`] reads it from its bytes.
    pub fn envelope(&self) -> Envelope {
        Envelope::Frame {
            feed: self.feed,
            inst: self.inst.unwrap_or(0),
            q0: self.q0,
            n: self.n,
            key: self.is_key(),
        }
    }
}

/// Encodes a frame.
///
/// # Errors
/// Only if the serializer fails, which would be a bug.
pub fn encode_frame(f: &Frame) -> Result<Vec<u8>> {
    rmp_serde::to_vec_named(f).context("encoding a frame")
}

/// Decodes a frame.
///
/// # Errors
/// Fails if the bytes are not a frame.
pub fn decode_frame(bytes: &[u8]) -> Result<Frame> {
    let f: Frame = rmp_serde::from_slice(bytes).context("decoding a frame")?;
    if f.t != "f" {
        bail!("message of type {:?} is not a frame", f.t);
    }
    Ok(f)
}

// ---- other messages -----------------------------------------------------------------------------

/// Encodes a JSON value (a `hello`, an `ev`, an `ack`) as MessagePack.
///
/// # Errors
/// Only if the serializer fails, which would be a bug.
pub fn encode_value(v: &Value) -> Result<Vec<u8>> {
    rmp_serde::to_vec_named(v).context("encoding a message")
}

/// Decodes any message into a JSON value; binary columns become arrays of bytes.
///
/// # Errors
/// Fails if the bytes are not MessagePack.
pub fn decode_value(bytes: &[u8]) -> Result<Value> {
    let v: AnyValue = rmp_serde::from_slice(bytes).context("decoding a message")?;
    Ok(v.0)
}

/// A JSON value that also takes MessagePack `bin` (as an array of bytes).
struct AnyValue(Value);

impl<'de> Deserialize<'de> for AnyValue {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        d.deserialize_any(AnyVisitor)
    }
}

struct AnyVisitor;

impl<'de> serde::de::Visitor<'de> for AnyVisitor {
    type Value = AnyValue;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a MessagePack value")
    }
    fn visit_bool<E>(self, v: bool) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::from(v)))
    }
    fn visit_i64<E>(self, v: i64) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::from(v)))
    }
    fn visit_u64<E>(self, v: u64) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::from(v)))
    }
    fn visit_f64<E>(self, v: f64) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(
            serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number),
        ))
    }
    fn visit_str<E>(self, v: &str) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::from(v)))
    }
    fn visit_string<E>(self, v: String) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::from(v)))
    }
    fn visit_bytes<E>(self, v: &[u8]) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::Array(v.iter().map(|&b| Value::from(b)).collect())))
    }
    fn visit_unit<E>(self) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::Null))
    }
    fn visit_none<E>(self) -> std::result::Result<AnyValue, E> {
        Ok(AnyValue(Value::Null))
    }
    fn visit_some<D: serde::Deserializer<'de>>(self, d: D) -> std::result::Result<AnyValue, D::Error> {
        AnyValue::deserialize(d)
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut a: A) -> std::result::Result<AnyValue, A::Error> {
        let mut out = Vec::new();
        while let Some(AnyValue(v)) = a.next_element()? {
            out.push(v);
        }
        Ok(AnyValue(Value::Array(out)))
    }
    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut a: A) -> std::result::Result<AnyValue, A::Error> {
        let mut out = Map::new();
        while let Some((k, AnyValue(v))) = a.next_entry::<String, AnyValue>()? {
            out.insert(k, v);
        }
        Ok(AnyValue(Value::Object(out)))
    }
}

/// An `ev` message: `{t: "ev", ts, kind, ...fields}`.
pub fn event(ts_ns: i64, kind: &str, fields: Map<String, Value>) -> Value {
    let mut m = Map::new();
    m.insert("t".into(), Value::from("ev"));
    m.insert("ts".into(), Value::from(ts_ns));
    m.insert("kind".into(), Value::from(kind));
    for (k, v) in fields {
        m.insert(k, v);
    }
    Value::Object(m)
}

/// An `ack` message.
pub fn ack(id: &Value, ok: bool, reason: Option<&str>) -> Value {
    let mut m = Map::new();
    m.insert("t".into(), Value::from("ack"));
    m.insert("id".into(), id.clone());
    m.insert("ok".into(), Value::from(ok));
    if let Some(r) = reason {
        m.insert("reason".into(), Value::from(r));
    }
    Value::Object(m)
}

/// An `ack` refusing a control message, with the code and the details of the refusal (protocol §3).
pub fn refusal_ack(id: &Value, r: &crate::refusal::Refused) -> Value {
    let mut v = ack(id, false, Some(&r.reason));
    v["code"] = Value::from(r.code);
    if let Some(d) = &r.data {
        v["data"] = d.clone();
    }
    v
}

/// The envelope of a message: its type and, for a frame, feed, instrument, quanta and key flag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Envelope {
    /// A frame.
    Frame {
        /// Feed id.
        feed: u8,
        /// Instrument of the feed (`inst` of the frame, `0` when absent).
        inst: u8,
        /// First quantum.
        q0: u64,
        /// Number of quanta.
        n: u32,
        /// Whether it is a key frame.
        key: bool,
    },
    /// A `hello`.
    Hello,
    /// An `ev`.
    Event,
    /// An `ack`.
    Ack,
}

#[derive(Deserialize)]
struct PeekBook {
    #[serde(default)]
    key: Option<bool>,
}

#[derive(Deserialize)]
struct PeekMsg {
    t: String,
    #[serde(default)]
    feed: Option<u8>,
    #[serde(default)]
    inst: Option<u8>,
    #[serde(default)]
    q0: Option<u64>,
    #[serde(default)]
    n: Option<u32>,
    #[serde(default)]
    book: Option<PeekBook>,
}

/// What identifies a `phase` event (`ev` `kind: "phase"`, protocol §2.5): when it was announced and for which
/// instrument.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhaseKey {
    /// `ts` of the event.
    pub ts: i64,
    /// Feed (`0` when absent).
    pub feed: u8,
    /// Instrument (`0` when absent).
    pub inst: u8,
}

#[derive(Deserialize)]
struct PeekEvent {
    t: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    ts: Option<f64>,
    #[serde(default)]
    feed: Option<u8>,
    #[serde(default)]
    inst: Option<u8>,
}

/// The [`PhaseKey`] of an encoded message, if it is a `phase` event.
pub fn peek_phase(bytes: &[u8]) -> Option<PhaseKey> {
    let e: PeekEvent = rmp_serde::from_slice(bytes).ok()?;
    if e.t != "ev" || e.kind.as_deref() != Some("phase") {
        return None;
    }
    Some(PhaseKey {
        ts: e.ts? as i64,
        feed: e.feed.unwrap_or(0),
        inst: e.inst.unwrap_or(0),
    })
}

/// Reads the envelope of an encoded message.
///
/// # Errors
/// Fails if the bytes are not a message of a known type.
pub fn peek(bytes: &[u8]) -> Result<Envelope> {
    let m: PeekMsg = rmp_serde::from_slice(bytes).context("reading the envelope of a message")?;
    Ok(match m.t.as_str() {
        "f" => Envelope::Frame {
            feed: m.feed.context("frame without feed")?,
            inst: m.inst.unwrap_or(0),
            q0: m.q0.context("frame without q0")?,
            n: m.n.context("frame without n")?,
            key: m.book.and_then(|b| b.key).unwrap_or(false),
        },
        "hello" => Envelope::Hello,
        "ev" => Envelope::Event,
        "ack" => Envelope::Ack,
        other => bail!("unknown message type {other:?}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_are_little_endian_bins() {
        let f = Frame {
            t: "f".into(),
            feed: 0,
            q0: 7,
            n: 1,
            l1: L1 {
                bb_i32: bin([-3i32]),
                bq_f64: bin([2.0f64]),
                ba_i32: bin([EMPTY_PRICE]),
                aq_f64: bin([0.0f64]),
            },
            book: Some(BookRows {
                key: Some(true),
                k_u16: bin([0u16]),
                s_i8: bin([1i8]),
                p_i32: bin([-3i32]),
                q_f64: bin([2.0f64]),
            }),
            ..Frame::default()
        };
        let bytes = encode_frame(&f).unwrap();
        // the key of the touch column and its bin header (0xc4 = bin 8, 4 bytes) followed by -3 LE
        let needle = [
            0xa6, b'b', b'b', b'_', b'i', b'3', b'2', 0xc4, 4, 0xfd, 0xff, 0xff, 0xff,
        ];
        assert!(bytes.windows(needle.len()).any(|w| w == needle), "{bytes:02x?}");
        let back = decode_frame(&bytes).unwrap();
        assert_eq!(back, f);
        assert!(back.is_key());
        assert_eq!(col::<i32>(&back.l1.ba_i32).unwrap(), vec![EMPTY_PRICE]);
        assert_eq!(
            peek(&bytes).unwrap(),
            Envelope::Frame {
                feed: 0,
                inst: 0,
                q0: 7,
                n: 1,
                key: true
            }
        );
        // empty tables are left out entirely
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains("tr") && !text.contains("slow"));
    }

    #[test]
    fn events_and_acks_have_their_envelope() {
        let mut fields = Map::new();
        fields.insert("state".into(), Value::from("running"));
        let ev = encode_value(&event(100, "status", fields)).unwrap();
        assert_eq!(peek(&ev).unwrap(), Envelope::Event);
        let a = encode_value(&ack(&Value::from(3), false, Some("no"))).unwrap();
        assert_eq!(peek(&a).unwrap(), Envelope::Ack);
        let v = decode_value(&a).unwrap();
        assert_eq!(v["reason"], "no");
        assert_eq!(v["id"], 3);
    }
}
