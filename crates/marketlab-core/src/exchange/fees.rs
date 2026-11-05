//! Maker/taker fee schedule and computation.

const RATE_DENOMINATOR: i128 = 100_000_000;
const MAX_RATE_E8: i64 = 100_000_000;
const MIN_MAKER_RATE_E8: i64 = -100_000;

/// Maker/taker rates in 10^-8 of the received amount; a negative maker rate is a rebate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FeeSchedule {
    /// Maker rate in units of 10^-8 (negative is a rebate).
    pub maker_rate_e8: i64,
    /// Taker rate in units of 10^-8.
    pub taker_rate_e8: i64,
}

impl FeeSchedule {
    /// Builds a schedule after validating the rate ranges.
    ///
    /// # Errors
    /// Returns a message when the taker rate is outside `[0, 10^8]`, the maker rate outside
    /// `[-100_000, 10^8]`, or their sum is negative.
    pub fn new(maker_rate_e8: i64, taker_rate_e8: i64) -> Result<Self, String> {
        if !(0..=MAX_RATE_E8).contains(&taker_rate_e8) {
            return Err(format!("taker_rate_e8 must be in [0, 10**8], got {taker_rate_e8}"));
        }
        if !(MIN_MAKER_RATE_E8..=MAX_RATE_E8).contains(&maker_rate_e8) {
            return Err(format!(
                "maker_rate_e8 must be in [-100_000, 10**8], got {maker_rate_e8}"
            ));
        }
        if maker_rate_e8 + taker_rate_e8 < 0 {
            return Err(format!(
                "maker_rate_e8 + taker_rate_e8 must not be negative, got {maker_rate_e8} + {taker_rate_e8}"
            ));
        }
        Ok(FeeSchedule {
            maker_rate_e8,
            taker_rate_e8,
        })
    }

    /// Builds a schedule from rates in basis points.
    ///
    /// # Errors
    /// Same conditions as [`FeeSchedule::new`].
    pub fn from_bps(maker_bps: i64, taker_bps: i64) -> Result<Self, String> {
        Self::new(maker_bps * 10_000, taker_bps * 10_000)
    }
}

/// `received * rate / 10^8` truncated towards zero in both signs (i128 intermediate).
pub fn compute_fee(received_balance_units: i64, rate_e8: i64) -> i64 {
    let product = received_balance_units as i128 * rate_e8 as i128;
    (product / RATE_DENOMINATOR) as i64
}
