//! Instruments, market phases and calendars of a feed (protocol `mlf/1`, draft 7, §2.5).
//!
//! A feed is one world (or one real tape) and may carry more than one instrument: the book it simulates, the
//! external tape that drives it (the perpetual), and, in a world that had one, a second book of its own. Every
//! feed declares its instruments in `hello` (`feeds[].instruments`); a frame names its instrument with `inst`
//! (absent = `0`, the feed's own book), and the reference prints of the frames of instrument `0` (`ref`) are
//! those of the instrument with `role: "reference"`.
//!
//! The market of the reference model trades without interruption: one phase (`continuous`) and no calendar.
//! A world that opens, closes or runs auctions publishes `phase` events and a calendar; with the defaults none
//! of that is written, so the frames and events of earlier drafts are unchanged byte for byte.

use crate::wire;
use serde_json::{json, Map, Value};

/// Phase of continuous trading: the default, never announced.
pub const PHASE_CONTINUOUS: &str = "continuous";
/// Phase of a call auction: orders are collected and matched at one price when it ends.
pub const PHASE_AUCTION: &str = "auction";
/// The market is closed: nothing is accepted.
pub const PHASE_CLOSED: &str = "closed";
/// Trading is halted (suspended) outside the calendar.
pub const PHASE_HALTED: &str = "halted";
/// Every phase of the protocol.
pub const PHASES: [&str; 4] = [PHASE_CONTINUOUS, PHASE_AUCTION, PHASE_CLOSED, PHASE_HALTED];

/// Instrument id of the feed's own book.
pub const PRIMARY: u8 = 0;
/// Instrument id given to the reference tape of a feed that has one.
pub const REFERENCE: u8 = 1;

/// The `instruments` of a feed whose `hello` description is `feed` (built from its own fields): instrument
/// `0`, the book of the feed (`book: "own"`, `role: "traded"`, spot), and, when the feed has a reference
/// (`caps.reference`), instrument `1`, the perpetual that drives it, an external tape of prints
/// (`book: "tape"`, `role: "reference"`, `of: 0`, with the basis `base_ticks` when the feed has one).
/// `reference_symbol` names that tape (`None`: the symbol of the feed with `-PERP`).
pub fn declare(feed: &Value, reference_symbol: Option<&str>) -> Value {
    let symbol = feed["symbol"].as_str().unwrap_or_default();
    let mut list = vec![json!({
        "inst": PRIMARY, "symbol": symbol, "kind": "spot", "role": "traded", "book": "own",
        "tick_size": feed["tick_size"], "lot_size": feed["lot_size"], "price_base": feed["price_base"],
    })];
    if feed["caps"]["reference"] == true {
        let mut r = json!({
            "inst": REFERENCE,
            "symbol": reference_symbol.map_or_else(|| format!("{symbol}-PERP"), str::to_string),
            "kind": "perp", "role": "reference", "book": "tape", "of": PRIMARY,
            "tick_size": feed["tick_size"], "lot_size": feed["lot_size"], "price_base": feed["price_base"],
        });
        if let Some(b) = feed.get("ref_base_ticks") {
            r["base_ticks"] = b.clone();
        }
        list.push(r);
    }
    Value::Array(list)
}

/// A `phase` event (`ev` `kind: "phase"`): instrument `inst` of feed `feed` enters `phase` at `ts_ns`.
/// `indicative` is the indicative price (ticks from the instrument's `price_base`) and volume (lots) of an
/// auction; `until_ns` the instant the phase is scheduled to end, when known. `feed` and `inst` are written
/// only when they are not `0`.
///
/// # Panics
/// If `phase` is not one of [`PHASES`] (a bug of the caller).
pub fn phase_event(
    ts_ns: i64,
    feed: u8,
    inst: u8,
    phase: &str,
    indicative: Option<(i32, f64)>,
    until_ns: Option<i64>,
) -> Value {
    assert!(PHASES.contains(&phase), "unknown phase {phase:?}");
    let mut m = Map::new();
    if feed != 0 {
        m.insert("feed".into(), Value::from(feed));
    }
    if inst != 0 {
        m.insert("inst".into(), Value::from(inst));
    }
    m.insert("phase".into(), Value::from(phase));
    if let Some((p, q)) = indicative {
        m.insert("indicative".into(), json!({"p": p, "q": q}));
    }
    if let Some(u) = until_ns {
        m.insert("until_ns".into(), Value::from(u));
    }
    wire::event(ts_ns, "phase", m)
}

/// A trading calendar: the sessions in which the market is open, in ns since the start of the window, sorted
/// and disjoint. Outside them it is closed. The calendar of a market that never closes is no calendar at all.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Calendar {
    /// `[open, close)` of every session.
    pub sessions: Vec<(i64, i64)>,
    /// Instants of the auctions that open or close a session (`[from, to)`), if any.
    pub auctions: Vec<(i64, i64)>,
}

impl Calendar {
    /// The calendar as `hello` carries it (`{sessions: [[open, close], ...], auctions?: [[from, to], ...]}`).
    pub fn to_json(&self) -> Value {
        let pairs = |v: &[(i64, i64)]| Value::Array(v.iter().map(|(a, b)| json!([a, b])).collect());
        let mut m = Map::new();
        m.insert("sessions".into(), pairs(&self.sessions));
        if !self.auctions.is_empty() {
            m.insert("auctions".into(), pairs(&self.auctions));
        }
        Value::Object(m)
    }

    /// The closed gaps of `[0, horizon_ns)`: what lies between, before and after the sessions.
    pub fn closed_gaps(&self, horizon_ns: i64) -> Vec<(i64, i64)> {
        let mut out = Vec::new();
        let mut at = 0;
        for &(open, close) in &self.sessions {
            if open > at {
                out.push((at, open.min(horizon_ns)));
            }
            at = at.max(close);
        }
        if at < horizon_ns {
            out.push((at, horizon_ns));
        }
        out.retain(|(a, b)| b > a);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_feed_with_a_reference_declares_two_instruments() {
        let feed = json!({"feed": 0, "symbol": "BTCUSDT", "tick_size": 0.01, "lot_size": 1e-5, "price_base": 8_488_719,
                          "caps": {"reference": true}, "ref_base_ticks": 12});
        let i = declare(&feed, Some("BTCUSDT-PERP"));
        assert_eq!(i[0]["inst"], 0);
        assert_eq!(i[0]["book"], "own");
        assert_eq!(i[1]["symbol"], "BTCUSDT-PERP");
        assert_eq!(i[1]["book"], "tape");
        assert_eq!(i[1]["base_ticks"], 12);
        let none = declare(&json!({"symbol": "X", "caps": {"reference": false}}), None);
        assert_eq!(none.as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_phase_event_leaves_the_defaults_out() {
        let e = phase_event(5, 0, 0, PHASE_CLOSED, None, None);
        assert_eq!(e, json!({"t": "ev", "ts": 5, "kind": "phase", "phase": "closed"}));
        let e = phase_event(5, 1, 2, PHASE_AUCTION, Some((-3, 1.5)), Some(9));
        assert_eq!(e["feed"], 1);
        assert_eq!(e["inst"], 2);
        assert_eq!(e["indicative"], json!({"p": -3, "q": 1.5}));
        assert_eq!(e["until_ns"], 9);
    }

    #[test]
    fn the_closed_gaps_are_the_complement_of_the_sessions() {
        let c = Calendar {
            sessions: vec![(10, 20), (30, 40)],
            auctions: vec![],
        };
        assert_eq!(c.closed_gaps(50), vec![(0, 10), (20, 30), (40, 50)]);
        assert_eq!(c.closed_gaps(35), vec![(0, 10), (20, 30)]);
        assert!(c.to_json().get("auctions").is_none());
    }
}
