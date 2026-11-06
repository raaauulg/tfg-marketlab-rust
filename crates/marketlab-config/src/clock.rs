//! Duration grammar (`"60s"`, `"1.5ms"`, ...) parsed with exact integer arithmetic, no floats.

use anyhow::{anyhow, bail, Result};

/// Nanoseconds in a microsecond.
pub const NS_PER_US: i128 = 1_000;
/// Nanoseconds in a millisecond.
pub const NS_PER_MS: i128 = 1_000_000;
/// Nanoseconds in a second.
pub const NS_PER_S: i128 = 1_000_000_000;

fn unit_ns(unit: &str) -> Option<i128> {
    Some(match unit {
        "ns" => 1,
        "us" => NS_PER_US,
        "ms" => NS_PER_MS,
        "s" => NS_PER_S,
        "m" => 60 * NS_PER_S,
        "h" => 3600 * NS_PER_S,
        "d" => 86400 * NS_PER_S,
        _ => return None,
    })
}

/// Parse `"6h"`, `"30m"`, `"250ms"`, `"1.5h"`, `"200us"` into nanoseconds. Errors when the value
/// is not a whole number of nanoseconds (`"1.5ns"`).
///
/// # Errors
/// Returns an error if the text is not a number followed by a supported unit, or the duration is not a whole number of nanoseconds.
pub fn parse_duration_ns(text: &str) -> Result<i64> {
    let t = text.trim();
    let split = t
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .ok_or_else(|| anyhow!("invalid duration {text:?}; use e.g. 6h, 30m, 90s, 250ms, 200us"))?;
    let (num, unit) = t.split_at(split);
    let unit = unit.trim_start();
    let bad = || anyhow!("invalid duration {text:?}; use e.g. 6h, 30m, 90s, 250ms, 200us");
    let unit_ns = unit_ns(unit).ok_or_else(bad)?;
    if num.is_empty() || num.starts_with('.') || num.ends_with('.') || num.matches('.').count() > 1 {
        return Err(bad());
    }
    let (int_part, frac_part) = num.split_once('.').unwrap_or((num, ""));
    let scale: i128 = 10i128.checked_pow(frac_part.len() as u32).ok_or_else(bad)?;
    let numerator: i128 = int_part
        .parse::<i128>()
        .map_err(|_| bad())?
        .checked_mul(scale)
        .ok_or_else(bad)?
        + if frac_part.is_empty() {
            0
        } else {
            frac_part.parse::<i128>().map_err(|_| bad())?
        };
    let total = numerator.checked_mul(unit_ns).ok_or_else(bad)?;
    if total % scale != 0 {
        bail!("duration {text:?} does not convert to a whole number of nanoseconds ({total}/{scale} ns)");
    }
    i64::try_from(total / scale).map_err(|_| anyhow!("duration {text:?} overflows i64 nanoseconds"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grammar() {
        assert_eq!(parse_duration_ns("2ms").unwrap(), 2_000_000);
        assert_eq!(parse_duration_ns("200us").unwrap(), 200_000);
        assert_eq!(parse_duration_ns("6h").unwrap(), 21_600_000_000_000);
        assert_eq!(parse_duration_ns("1.5h").unwrap(), 5_400_000_000_000);
        assert_eq!(parse_duration_ns(" 5 s ").unwrap(), 5_000_000_000);
        assert!(parse_duration_ns("1.5ns").is_err());
        assert!(parse_duration_ns("5").is_err());
        assert!(parse_duration_ns("5µs").is_err());
        assert!(parse_duration_ns("-5s").is_err());
        assert!(parse_duration_ns("").is_err());
    }
}
