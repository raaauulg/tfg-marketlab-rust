//! Exact decimals and rationals for the config edge.
//!
//! A [`Decimal`] keeps the coefficient and exponent as written (`"0.01000000"` is `1000000e-8`), so
//! its text form is the one the reference prototype's decimal type prints (needed for a byte-identical manifest dump). All arithmetic
//! goes through [`Ratio`] (exact `i128` rationals, always reduced).

use anyhow::{anyhow, bail, Result};
use std::cmp::Ordering;
use std::fmt;

fn gcd(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

fn pow10(n: u32) -> Option<i128> {
    10i128.checked_pow(n)
}

/// A finite decimal number `coef * 10^exp` (sign carried by `coef`).
#[derive(Clone, Copy, Debug)]
pub struct Decimal {
    /// Signed coefficient.
    pub coef: i128,
    /// Decimal exponent.
    pub exp: i32,
}

impl PartialEq for Decimal {
    fn eq(&self, other: &Self) -> bool {
        self.cmp_value(other) == Ordering::Equal
    }
}

impl Decimal {
    /// Builds `coef * 10^exp`.
    pub fn new(coef: i128, exp: i32) -> Self {
        Decimal { coef, exp }
    }

    /// Decimal of an integer (exponent 0).
    pub fn from_i64(v: i64) -> Self {
        Decimal {
            coef: v as i128,
            exp: 0,
        }
    }

    /// Parses a finite decimal number (plain or scientific notation).
    ///
    /// # Errors
    /// Returns an error if the input is malformed or fails validation; the message names the offending path or value.
    pub fn parse(text: &str) -> Result<Self> {
        let s = text.trim();
        let (neg, rest) = match s.as_bytes().first() {
            Some(b'-') => (true, &s[1..]),
            Some(b'+') => (false, &s[1..]),
            _ => (false, s),
        };
        let (mant, exp_part) = match rest.find(['e', 'E']) {
            Some(i) => (&rest[..i], Some(&rest[i + 1..])),
            None => (rest, None),
        };
        let (int_part, frac_part) = match mant.find('.') {
            Some(i) => (&mant[..i], &mant[i + 1..]),
            None => (mant, ""),
        };
        if int_part.is_empty() && frac_part.is_empty() {
            bail!("{text:?} is not a decimal number");
        }
        if !int_part.bytes().all(|b| b.is_ascii_digit()) || !frac_part.bytes().all(|b| b.is_ascii_digit()) {
            bail!("{text:?} is not a decimal number");
        }
        let mut exp: i32 = match exp_part {
            None => 0,
            Some(e) => e
                .parse::<i32>()
                .map_err(|_| anyhow!("{text:?} is not a decimal number"))?,
        };
        if exp_part == Some("") || exp_part.is_some_and(|e| e.starts_with("++") || e.starts_with("--")) {
            bail!("{text:?} is not a decimal number");
        }
        let digits: String = format!("{int_part}{frac_part}");
        let trimmed = digits.trim_start_matches('0');
        let coef: i128 = if trimmed.is_empty() {
            0
        } else {
            trimmed
                .parse::<i128>()
                .map_err(|_| anyhow!("{text:?}: too many digits"))?
        };
        exp -= frac_part.len() as i32;
        Ok(Decimal {
            coef: if neg { -coef } else { coef },
            exp,
        })
    }

    /// Decimal of a float through its shortest round-trip text.
    ///
    /// # Errors
    /// Returns an error if `x` is not finite.
    pub fn from_f64_repr(x: f64) -> Result<Self> {
        if !x.is_finite() {
            bail!("non-finite float {x}");
        }
        Decimal::parse(&shortest_float_repr(x))
    }

    /// Whether the value is zero.
    pub fn is_zero(&self) -> bool {
        self.coef == 0
    }

    /// Whether the value is below zero.
    pub fn is_negative(&self) -> bool {
        self.coef < 0
    }

    /// Exact rational value.
    ///
    /// # Errors
    /// If the exponent is too large for `i128` arithmetic.
    pub fn to_ratio(&self) -> Result<Ratio> {
        if self.exp >= 0 {
            let p = pow10(self.exp as u32).ok_or_else(|| anyhow!("decimal overflow"))?;
            let n = self.coef.checked_mul(p).ok_or_else(|| anyhow!("decimal overflow"))?;
            Ok(Ratio::new(n, 1))
        } else {
            let p = pow10((-self.exp) as u32).ok_or_else(|| anyhow!("decimal overflow"))?;
            Ok(Ratio::new(self.coef, p))
        }
    }

    /// Correctly rounded `float(Decimal)`.
    pub fn to_f64(&self) -> f64 {
        self.to_ratio().map(|r| r.to_f64()).unwrap_or(f64::NAN)
    }

    /// Compares by numeric value, ignoring the representation (`1.0` equals `1`).
    pub fn cmp_value(&self, other: &Decimal) -> Ordering {
        match (self.to_ratio(), other.to_ratio()) {
            (Ok(a), Ok(b)) => a.cmp(&b),
            _ => Ordering::Equal,
        }
    }

    /// Whether the value is above zero.
    pub fn gt_zero(&self) -> bool {
        self.coef > 0
    }

    /// Whether the value is zero or above.
    pub fn ge_zero(&self) -> bool {
        self.coef >= 0
    }

    /// `Decimal.scaleb(n)`: the same coefficient, exponent shifted.
    pub fn scaleb(&self, n: i32) -> Decimal {
        Decimal {
            coef: self.coef,
            exp: self.exp + n,
        }
    }

    /// Text of the decimal: plain, or scientific notation when the exponent is large.
    pub fn to_canonical_string(&self) -> String {
        let neg = self.coef < 0;
        let coefstr = self.coef.unsigned_abs().to_string();
        let exp = self.exp as i64;
        let leftdigits = exp + coefstr.len() as i64;
        let dotplace: i64 = if exp <= 0 && leftdigits > -6 { leftdigits } else { 1 };
        let (intpart, fracpart): (String, String) = if dotplace <= 0 {
            ("0".into(), format!(".{}{}", "0".repeat((-dotplace) as usize), coefstr))
        } else if dotplace as usize >= coefstr.len() {
            (
                format!("{}{}", coefstr, "0".repeat(dotplace as usize - coefstr.len())),
                String::new(),
            )
        } else {
            (
                coefstr[..dotplace as usize].to_string(),
                format!(".{}", &coefstr[dotplace as usize..]),
            )
        };
        let exp_part = if leftdigits == dotplace {
            String::new()
        } else {
            format!("E{:+}", leftdigits - dotplace)
        };
        format!("{}{}{}{}", if neg { "-" } else { "" }, intpart, fracpart, exp_part)
    }

    /// `format(Decimal, "f")`: fixed notation, never an exponent.
    pub fn to_fixed_string(&self) -> String {
        let neg = self.coef < 0;
        let digits = self.coef.unsigned_abs().to_string();
        let body = if self.exp >= 0 {
            if self.coef == 0 {
                "0".to_string()
            } else {
                format!("{}{}", digits, "0".repeat(self.exp as usize))
            }
        } else {
            let frac = (-self.exp) as usize;
            if digits.len() > frac {
                format!("{}.{}", &digits[..digits.len() - frac], &digits[digits.len() - frac..])
            } else {
                format!("0.{}{}", "0".repeat(frac - digits.len()), digits)
            }
        };
        format!("{}{}", if neg { "-" } else { "" }, body)
    }
}

impl fmt::Display for Decimal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_canonical_string())
    }
}

/// Shortest round-trip text of a float, in the notation used by the reference prototype
/// (`80000.0`, `1e-05`, `1e+16`).
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn shortest_float_repr(x: f64) -> String {
    if x == 0.0 {
        return if x.is_sign_negative() {
            "-0.0".into()
        } else {
            "0.0".into()
        };
    }
    let e = format!("{x:e}"); // e.g. "-1.5e-7", "8e4"
    let (mant, exp) = e.split_once('e').expect("LowerExp always has an exponent");
    let exp10: i32 = exp.parse().expect("valid exponent");
    let (neg, mant) = match mant.strip_prefix('-') {
        Some(m) => (true, m),
        None => (false, mant),
    };
    let digits: String = mant.chars().filter(|c| *c != '.').collect();
    let n = digits.len() as i32;
    let sign = if neg { "-" } else { "" };
    let decpt = exp10 + 1;
    if decpt <= -4 || decpt > 16 {
        let m = if n == 1 {
            digits.clone()
        } else {
            format!("{}.{}", &digits[..1], &digits[1..])
        };
        format!("{sign}{m}e{}{:02}", if exp10 < 0 { '-' } else { '+' }, exp10.abs())
    } else if decpt <= 0 {
        format!("{sign}0.{}{}", "0".repeat((-decpt) as usize), digits)
    } else if decpt >= n {
        format!("{sign}{}{}.0", digits, "0".repeat((decpt - n) as usize))
    } else {
        format!("{sign}{}.{}", &digits[..decpt as usize], &digits[decpt as usize..])
    }
}

/// An exact rational with `den > 0`, always in lowest terms.
#[derive(Clone, Copy, Debug)]
pub struct Ratio {
    /// Numerator (carries the sign).
    pub num: i128,
    /// Denominator, always positive.
    pub den: i128,
}

impl Ratio {
    /// Builds `num / den` in lowest terms.
    ///
    /// # Panics
    /// If `den` is zero.
    pub fn new(num: i128, den: i128) -> Ratio {
        assert!(den != 0, "zero denominator");
        let (num, den) = if den < 0 { (-num, -den) } else { (num, den) };
        let g = gcd(num.unsigned_abs(), den as u128).max(1) as i128;
        Ratio {
            num: num / g,
            den: den / g,
        }
    }

    /// Rational of an integer.
    pub fn from_int(v: i128) -> Ratio {
        Ratio { num: v, den: 1 }
    }

    /// Exact product.
    ///
    /// # Panics
    /// If an intermediate value overflows `i128`.
    #[allow(clippy::should_implement_trait)] // inherent: exact arithmetic with documented panics
    pub fn mul(self, o: Ratio) -> Ratio {
        // Cross-reduce first to keep intermediates small.
        let g1 = gcd(self.num.unsigned_abs(), o.den as u128).max(1) as i128;
        let g2 = gcd(o.num.unsigned_abs(), self.den as u128).max(1) as i128;
        let n = (self.num / g1).checked_mul(o.num / g2).expect("ratio overflow");
        let d = (self.den / g2).checked_mul(o.den / g1).expect("ratio overflow");
        Ratio::new(n, d)
    }

    /// Exact quotient.
    ///
    /// # Panics
    /// If `o` is zero or an intermediate value overflows `i128`.
    #[allow(clippy::should_implement_trait)] // inherent: exact arithmetic with documented panics
    pub fn div(self, o: Ratio) -> Ratio {
        assert!(o.num != 0, "division by zero");
        self.mul(Ratio {
            num: if o.num < 0 { -o.den } else { o.den },
            den: o.num.abs(),
        })
    }

    /// Exact sum.
    ///
    /// # Panics
    /// If an intermediate value overflows `i128`.
    #[allow(clippy::should_implement_trait)] // inherent: exact arithmetic with documented panics
    pub fn add(self, o: Ratio) -> Ratio {
        let n = self
            .num
            .checked_mul(o.den)
            .and_then(|a| o.num.checked_mul(self.den).and_then(|b| a.checked_add(b)));
        let d = self.den.checked_mul(o.den);
        Ratio::new(n.expect("ratio overflow"), d.expect("ratio overflow"))
    }

    /// Largest integer not above the value.
    pub fn floor(&self) -> i128 {
        self.num.div_euclid(self.den)
    }

    /// Smallest integer not below the value.
    pub fn ceil(&self) -> i128 {
        -((-self.num).div_euclid(self.den))
    }

    /// Whether the value is a whole number.
    pub fn is_integer(&self) -> bool {
        self.den == 1
    }

    /// Whether the value is zero.
    pub fn is_zero(&self) -> bool {
        self.num == 0
    }

    /// Correctly rounded (nearest, ties to even) conversion to `f64`.
    pub fn to_f64(&self) -> f64 {
        if self.num == 0 {
            return 0.0;
        }
        let neg = self.num < 0;
        let n = self.num.unsigned_abs();
        let d = self.den as u128;
        let nb = 128 - n.leading_zeros() as i32;
        let db = 128 - d.leading_zeros() as i32;
        let s = 56 - (nb - db); // q = floor(n * 2^s / d) has 56..57 bits
        let (q, sticky) = if s >= 0 {
            if nb + s > 127 {
                return (n as f64 / d as f64) * if neg { -1.0 } else { 1.0 };
            }
            let nn = n << s;
            (nn / d, !nn.is_multiple_of(d))
        } else {
            let dd = d << (-s);
            (n / dd, !n.is_multiple_of(dd))
        };
        let l = 128 - q.leading_zeros() as i32;
        let shift = l - 53;
        let low = q & ((1u128 << shift) - 1);
        let mut m = q >> shift;
        let half = 1u128 << (shift - 1);
        if low > half || (low == half && (sticky || m & 1 == 1)) {
            m += 1;
        }
        let e = shift - s; // value = m * 2^e
        let mut v = m as f64;
        let mut e = e;
        while e > 0 {
            let step = e.min(1000);
            v *= 2f64.powi(step);
            e -= step;
        }
        while e < 0 {
            let step = (-e).min(1000);
            v /= 2f64.powi(step);
            e += step;
        }
        if neg {
            -v
        } else {
            v
        }
    }

    /// Exact rational of a float's shortest decimal text.
    ///
    /// # Errors
    /// Returns an error if `x` is not finite.
    pub fn from_f64_repr(x: f64) -> Result<Ratio> {
        Decimal::from_f64_repr(x)?.to_ratio()
    }
}

impl PartialEq for Ratio {
    fn eq(&self, o: &Self) -> bool {
        self.num == o.num && self.den == o.den
    }
}
impl Eq for Ratio {}
impl PartialOrd for Ratio {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for Ratio {
    fn cmp(&self, o: &Self) -> Ordering {
        match (self.num.checked_mul(o.den), o.num.checked_mul(self.den)) {
            (Some(a), Some(b)) => a.cmp(&b),
            _ => self.to_f64().partial_cmp(&o.to_f64()).unwrap_or(Ordering::Equal),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_strings_match_reference() {
        let cases = [
            ("0.01000000", "0.01000000"),
            ("80000", "80000"),
            ("1e5", "1E+5"),
            ("0.0000001", "1E-7"),
            ("0.000001", "0.000001"),
            ("-12.50", "-12.50"),
            ("0", "0"),
            ("0.00", "0.00"),
            ("1.5e+16", "1.5E+16"),
        ];
        for (inp, out) in cases {
            assert_eq!(Decimal::parse(inp).unwrap().to_canonical_string(), out, "{inp}");
        }
        assert_eq!(Decimal::parse("1e5").unwrap().to_fixed_string(), "100000");
        assert_eq!(Decimal::parse("0.01000000").unwrap().to_fixed_string(), "0.01000000");
    }

    #[test]
    fn float_repr_matches_reference() {
        assert_eq!(shortest_float_repr(80000.0), "80000.0");
        assert_eq!(shortest_float_repr(0.0625), "0.0625");
        assert_eq!(shortest_float_repr(1e-5), "1e-05");
        assert_eq!(shortest_float_repr(1e16), "1e+16");
        assert_eq!(shortest_float_repr(1e15), "1000000000000000.0");
        assert_eq!(shortest_float_repr(1.5e-7), "1.5e-07");
        assert_eq!(shortest_float_repr(0.0001), "0.0001");
        assert_eq!(
            Decimal::from_f64_repr(80000.0).unwrap().to_canonical_string(),
            "80000.0"
        );
    }

    #[test]
    fn ratio_to_f64_is_correctly_rounded() {
        assert_eq!(Ratio::new(1, 3).to_f64(), 1.0 / 3.0);
        assert_eq!(Ratio::new(40000, 80000).to_f64(), 0.5);
        assert_eq!(Ratio::new(1, 10).to_f64(), 0.1);
        assert_eq!(Ratio::new(-7, 3).to_f64(), -7.0 / 3.0);
        let big = Ratio::new(123456789012345678901234567890i128, 98765432109876543210i128);
        assert_eq!(big.to_f64(), 1249999988.609375);
        assert_eq!(Ratio::new(10i128.pow(30), 3).to_f64(), 3.333333333333333e+29);
    }

    #[test]
    fn floors() {
        assert_eq!(Ratio::new(-7, 2).floor(), -4);
        assert_eq!(Ratio::new(-7, 2).ceil(), -3);
        assert_eq!(Ratio::new(7, 2).ceil(), 4);
    }
}
