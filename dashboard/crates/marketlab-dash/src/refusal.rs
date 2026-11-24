//! Why a control message was refused: an English `reason`, a stable `code` the front end translates and,
//! when useful, `data` (protocol §3, "Refusals").

use serde_json::{json, Value};
use std::fmt;

/// The codes of the protocol.
pub mod code {
    /// A field outside its range: `data: {field, min, max}`.
    pub const OUT_OF_RANGE: &str = "out_of_range";
    /// An instant that cannot be reached in time: `data: {earliest_ns}`.
    pub const TOO_LATE: &str = "too_late";
    /// The action needs a session with probes.
    pub const NEEDS_PROBES: &str = "needs_probes";
    /// The action needs a desk seat.
    pub const NEEDS_SEAT: &str = "needs_seat";
    /// A rebuild is running.
    pub const BUSY: &str = "busy";
    /// A set of overrides with errors: `data: {errors}` as `/api/validate`.
    pub const INVALID_OVERRIDES: &str = "invalid_overrides";
    /// Nothing held for that instant and kind.
    pub const NOT_SCHEDULED: &str = "not_scheduled";
    /// The seat does not exist.
    pub const UNKNOWN_SEAT: &str = "unknown_seat";
    /// The order is not open.
    pub const UNKNOWN_ORDER: &str = "unknown_order";
    /// A `post_only` limit order that would take liquidity at the boundary it is applied at:
    /// `data: {field: "limit_price", touch}` (the opposite best price, in absolute ticks).
    pub const WOULD_CROSS: &str = "would_cross";
    /// A withdrawal that meets another one on a group they share: `data: {field: "at_ns", other: {at_ns,
    /// until_ns, groups}}`.
    pub const OVERLAP: &str = "overlap";
    /// A window of the real market that ends after the seal (2026-11-08T00:00Z): its data is kept for a later
    /// evaluation and never opened (protocol §6.5). `data: {window}`.
    pub const SEALED: &str = "sealed";
    /// A window that is not one of the windows of the study (or not a window token at all), or that no preset
    /// of the server offers (protocol §6.5). `data: {window}`.
    pub const UNKNOWN_WINDOW: &str = "unknown_window";
    /// Anything else: a malformed message, a session that cannot do it now.
    pub const BAD_REQUEST: &str = "bad_request";
    /// The server runs offline (`serve --offline`): nothing that simulates or converts is started (protocol §7).
    pub const OFFLINE: &str = "offline";
    /// No recording (or session) of that name (protocol §7).
    pub const NOT_FOUND: &str = "not_found";
    /// A recording of that name exists already (protocol §7).
    pub const EXISTS: &str = "exists";
    /// Not a name of the library: letters, digits, `.`, `_` and `-` (protocol §7).
    pub const BAD_NAME: &str = "bad_name";
    /// An imported file larger than the server takes: `data: {max_bytes}` (protocol §7).
    pub const TOO_LARGE: &str = "too_large";
    /// An imported file that is not a complete recording (protocol §7).
    pub const UNREADABLE: &str = "unreadable";
    /// What was asked does not apply to that recording (a real tape or a comparison cannot be replayed from a
    /// specification): `data: {source}` (protocol §7).
    pub const NOT_APPLICABLE: &str = "not_applicable";
    /// A new session past the live sessions the server keeps (`limits.max_live` of `/api/meta`): `data:
    /// {max_live, live}` (protocol §5).
    pub const MAX_LIVE: &str = "max_live";
}

/// A refusal. See the module documentation.
#[derive(Clone, Debug, PartialEq)]
pub struct Refused {
    /// Stable code ([`code`]).
    pub code: &'static str,
    /// English text.
    pub reason: String,
    /// Details for the code, if any.
    pub data: Option<Value>,
}

impl Refused {
    /// A refusal with a code and details.
    pub fn new(code: &'static str, reason: impl Into<String>, data: Option<Value>) -> Refused {
        Refused {
            code,
            reason: reason.into(),
            data,
        }
    }

    /// A refusal without a more precise code.
    pub fn bad(reason: impl Into<String>) -> Refused {
        Refused::new(code::BAD_REQUEST, reason, None)
    }

    /// The refusal an error carries (the outermost one of its chain), with the whole chain as the
    /// reason; `bad_request` when it carries none.
    pub fn of(e: &anyhow::Error) -> Refused {
        let found = e.chain().find_map(|c| c.downcast_ref::<Refused>());
        let reason = format!("{e:#}");
        match found {
            Some(r) => Refused {
                code: r.code,
                reason,
                data: r.data.clone(),
            },
            None => Refused::bad(reason),
        }
    }

    /// `out_of_range` for `field` and its bounds (`Null` for an open end).
    pub fn out_of_range(field: &str, min: Value, max: Value, reason: impl Into<String>) -> Refused {
        Refused::new(
            code::OUT_OF_RANGE,
            reason,
            Some(json!({"field": field, "min": min, "max": max})),
        )
    }
}

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.reason)
    }
}

impl std::error::Error for Refused {}

impl std::ops::Deref for Refused {
    type Target = str;
    fn deref(&self) -> &str {
        &self.reason
    }
}

impl From<String> for Refused {
    fn from(reason: String) -> Refused {
        Refused::bad(reason)
    }
}

impl From<&str> for Refused {
    fn from(reason: &str) -> Refused {
        Refused::bad(reason)
    }
}

/// Returns early with a [`Refused`] wrapped in an `anyhow::Error`.
#[macro_export]
macro_rules! refuse {
    ($r:expr) => {
        return Err(anyhow::Error::new($r))
    };
}

/// Like `ensure!`, with a [`Refused`].
#[macro_export]
macro_rules! require {
    ($cond:expr, $r:expr) => {
        if !$cond {
            return Err(anyhow::Error::new($r));
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context;

    #[test]
    fn the_code_survives_context() {
        let e: anyhow::Result<()> = Err(anyhow::Error::new(Refused::new(code::BUSY, "a rebuild runs", None)));
        let e = e.context("respec").unwrap_err();
        let r = Refused::of(&e);
        assert_eq!(r.code, code::BUSY);
        assert!(r.contains("respec") && r.contains("a rebuild runs"));
        assert_eq!(Refused::of(&anyhow::anyhow!("x")).code, code::BAD_REQUEST);
    }
}
