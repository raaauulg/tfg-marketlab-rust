//! YAML loading with PyYAML (YAML 1.1) scalar semantics where they differ from `serde_yaml`, and
//! the strict field extractors the config models share (lax and strict readers).
//!
//! Everything downstream works on `serde_json::Value` (which keeps the int / float distinction).

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::BTreeSet;
use std::path::Path;

use crate::decimal::Decimal;

// ------------------------------------------------------------------------------------ loading

/// PyYAML reads `6642e45` and `1.5e5` as strings (its float needs a dot and a signed exponent),
/// while `serde_yaml` reads them as floats. Quote such plain scalars that stand alone as a value.
fn is_exponent_token(tok: &str) -> bool {
    let b = tok.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let ds = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    let mut has_dot = false;
    if i < b.len() && b[i] == b'.' {
        has_dot = true;
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    if i == ds || i >= b.len() || (b[i] != b'e' && b[i] != b'E') {
        return false;
    }
    if has_dot && i == ds + 1 {
        // ".e5" without digits
        return false;
    }
    i += 1;
    let signed = i < b.len() && (b[i] == b'+' || b[i] == b'-');
    if signed {
        i += 1;
    }
    let es = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i != b.len() || i == es {
        return false;
    }
    // PyYAML float iff it has a dot and a signed exponent.
    !(has_dot && signed)
}

fn quote_pyyaml_string_scalars(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for line in text.split_inclusive('\n') {
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        let (mut in_s, mut in_d) = (false, false);
        let mut prev_sig: Option<char> = None; // previous non-space char outside quotes
        let mut prev_was_space = true;
        while i < chars.len() {
            let c = chars[i];
            if in_s {
                out.push(c);
                if c == '\'' {
                    in_s = false;
                    prev_sig = Some('\'');
                }
                i += 1;
                continue;
            }
            if in_d {
                out.push(c);
                if c == '\\' && i + 1 < chars.len() {
                    out.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if c == '"' {
                    in_d = false;
                    prev_sig = Some('"');
                }
                i += 1;
                continue;
            }
            match c {
                '\'' if prev_was_space || matches!(prev_sig, Some(':' | ',' | '[' | '{' | '-')) => {
                    in_s = true;
                    out.push(c);
                    i += 1;
                    continue;
                }
                '"' if prev_was_space || matches!(prev_sig, Some(':' | ',' | '[' | '{' | '-')) => {
                    in_d = true;
                    out.push(c);
                    i += 1;
                    continue;
                }
                '#' if prev_was_space => {
                    out.extend(&chars[i..]);
                    break;
                }
                _ => {}
            }
            let starts_token = (c.is_ascii_digit() || c == '+' || c == '-' || c == '.')
                && prev_was_space
                && matches!(prev_sig, Some(':' | ',' | '[' | '{' | '-'));
            if starts_token {
                let mut j = i;
                while j < chars.len() && !matches!(chars[j], ' ' | '\t' | ',' | '}' | ']' | '\n' | '\r' | '#') {
                    j += 1;
                }
                let tok: String = chars[i..j].iter().collect();
                let mut k = j;
                while k < chars.len() && (chars[k] == ' ' || chars[k] == '\t') {
                    k += 1;
                }
                let ends_value = k >= chars.len() || matches!(chars[k], ',' | '}' | ']' | '\n' | '\r' | '#');
                if ends_value && is_exponent_token(&tok) {
                    out.push('"');
                    out.push_str(&tok);
                    out.push('"');
                    prev_sig = Some('"');
                    prev_was_space = false;
                    i = j;
                    continue;
                }
            }
            out.push(c);
            prev_was_space = c == ' ' || c == '\t';
            if !prev_was_space && c != '\n' && c != '\r' {
                prev_sig = Some(c);
            }
            i += 1;
        }
    }
    out
}

fn yaml_to_json(v: serde_yaml::Value, path: &str) -> Result<Value> {
    use serde_yaml::Value as Y;
    Ok(match v {
        Y::Null => Value::Null,
        Y::Bool(b) => Value::Bool(b),
        Y::Number(n) => {
            if let Some(i) = n.as_i64() {
                Value::from(i)
            } else if let Some(u) = n.as_u64() {
                Value::from(u)
            } else {
                let f = n.as_f64().ok_or_else(|| anyhow!("{path}: unsupported number"))?;
                Value::Number(serde_json::Number::from_f64(f).ok_or_else(|| anyhow!("{path}: non-finite number"))?)
            }
        }
        Y::String(s) => Value::String(s),
        Y::Sequence(seq) => Value::Array(
            seq.into_iter()
                .enumerate()
                .map(|(i, x)| yaml_to_json(x, &format!("{path}[{i}]")))
                .collect::<Result<_>>()?,
        ),
        Y::Mapping(m) => {
            let mut out = Map::new();
            for (k, x) in m {
                let key = match k {
                    Y::String(s) => s,
                    other => bail!("{path}: non-string mapping key {other:?}"),
                };
                let sub = format!("{path}.{key}");
                out.insert(key, yaml_to_json(x, &sub)?);
            }
            Value::Object(out)
        }
        Y::Tagged(t) => bail!("{path}: YAML tags are not supported ({})", t.tag),
    })
}

/// Parse YAML text into a JSON value (PyYAML scalar semantics for exponent-like strings).
///
/// # Errors
/// Returns an error if the file cannot be read or parsed, or if its content fails validation; the message names the offending path or key.
pub fn parse_yaml_str(text: &str) -> Result<Value> {
    let prepared = quote_pyyaml_string_scalars(text);
    let y: serde_yaml::Value = serde_yaml::from_str(&prepared).context("invalid YAML")?;
    yaml_to_json(y, "$")
}

/// Read and parse a YAML file (path relative to the current directory).
///
/// # Errors
/// Returns an error if the file cannot be read or parsed, or if its content fails validation; the message names the offending path or key.
pub fn load_yaml_file(path: &Path) -> Result<Value> {
    let text = std::fs::read_to_string(path).with_context(|| format!("cannot read {}", path.display()))?;
    parse_yaml_str(&text).with_context(|| format!("while parsing {}", path.display()))
}

// ----------------------------------------------------------------------------------- objects

/// A mapping being consumed field by field; [`Obj::finish`] rejects unread (unknown) keys,
/// i.e. unknown keys are errors.
pub(crate) struct Obj<'a> {
    /// Path of the mapping in the document, used as prefix of error messages.
    pub(crate) path: String,
    map: &'a Map<String, Value>,
    seen: RefCell<BTreeSet<&'a str>>,
}

/// Views `v` as a mapping.
///
/// # Errors
/// If `v` is not a mapping.
pub(crate) fn obj<'a>(v: &'a Value, path: &str) -> Result<Obj<'a>> {
    match v {
        Value::Object(m) => Ok(Obj {
            path: path.to_string(),
            map: m,
            seen: RefCell::new(BTreeSet::new()),
        }),
        other => bail!("{path}: expected a mapping, got {}", describe(other)),
    }
}

/// Short description of a value (its kind and content) for error messages.
pub(crate) fn describe(v: &Value) -> String {
    let kind = match v {
        Value::Null => "null",
        Value::Bool(_) => "bool",
        Value::Number(n) if n.is_f64() => "float",
        Value::Number(_) => "int",
        Value::String(_) => "str",
        Value::Array(_) => "list",
        Value::Object(_) => "mapping",
    };
    format!("{kind} {v}")
}

impl<'a> Obj<'a> {
    /// The value of `key`, marking the key as read.
    pub(crate) fn get(&self, key: &str) -> Option<&'a Value> {
        let (k, v) = self.map.get_key_value(key)?;
        self.seen.borrow_mut().insert(k.as_str());
        Some(v)
    }
    /// Whether `key` is present (does not mark it as read).
    pub(crate) fn has(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }
    /// The value of `key`, marking it as read.
    ///
    /// # Errors
    /// If the key is missing.
    pub(crate) fn req(&self, key: &str) -> Result<&'a Value> {
        self.get(key)
            .ok_or_else(|| anyhow!("{}: missing required key {key:?}", self.path))
    }
    /// Dotted path of `key` inside this mapping, for error messages.
    pub(crate) fn p(&self, key: &str) -> String {
        if self.path.is_empty() {
            key.to_string()
        } else {
            format!("{}.{key}", self.path)
        }
    }
    /// Checks that every key was read.
    ///
    /// # Errors
    /// If the mapping holds a key that was never read.
    pub(crate) fn finish(&self) -> Result<()> {
        let seen = self.seen.borrow();
        let unknown: Vec<&str> = self
            .map
            .keys()
            .map(|k| k.as_str())
            .filter(|k| !seen.contains(k))
            .collect();
        if unknown.is_empty() {
            Ok(())
        } else {
            bail!("{}: unknown key(s) {:?} (extra keys are forbidden)", self.path, unknown)
        }
    }
    /// Optional key; an explicit `null` is `None`.
    pub(crate) fn opt(&self, key: &str) -> Option<&'a Value> {
        self.get(key).filter(|v| !v.is_null())
    }
    /// Every key of the mapping, read or not.
    pub(crate) fn keys(&self) -> impl Iterator<Item = &'a String> {
        self.map.keys()
    }
}

// --------------------------------------------------------------------------------- extractors

/// Lax `float`: int, float, or a numeric string (bool is rejected).
pub(crate) fn f64_lax(v: &Value, path: &str) -> Result<f64> {
    match v {
        Value::Number(n) => n.as_f64().ok_or_else(|| anyhow!("{path}: bad number")),
        Value::String(s) => {
            let f: f64 = s.trim().parse().map_err(|_| anyhow!("{path}: {s:?} is not a number"))?;
            if f.is_finite() {
                Ok(f)
            } else {
                bail!("{path}: non-finite number")
            }
        }
        other => bail!("{path}: must be a number, got {}", describe(other)),
    }
}

/// Real number only (no bool, no string): the `_real_number_only` validators.
pub(crate) fn f64_real(v: &Value, path: &str) -> Result<f64> {
    match v {
        Value::Number(n) => {
            let f = n.as_f64().ok_or_else(|| anyhow!("{path}: bad number"))?;
            if !f.is_finite() {
                bail!("{path}: must be finite");
            }
            Ok(f)
        }
        other => bail!("{path}: must be a number, got {}", describe(other)),
    }
}

/// Lax `int`: an int, a float with no fractional part, or an integer string.
pub(crate) fn i64_lax(v: &Value, path: &str) -> Result<i64> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(i)
            } else if let Some(f) = n
                .as_f64()
                .filter(|f| f.fract() == 0.0 && f.abs() < 9.2e18 && !n.is_u64())
            {
                Ok(f as i64)
            } else {
                bail!("{path}: must be an integer, got {v}")
            }
        }
        Value::String(s) => s
            .trim()
            .parse::<i64>()
            .map_err(|_| anyhow!("{path}: {s:?} is not an integer")),
        other => bail!("{path}: must be an integer, got {}", describe(other)),
    }
}

/// `StrictInt`: an int only (no bool, float or string).
pub(crate) fn i64_strict(v: &Value, path: &str) -> Result<i64> {
    match v {
        Value::Number(n) if n.is_i64() => Ok(n.as_i64().unwrap()),
        other => bail!("{path}: must be a strict integer, got {}", describe(other)),
    }
}

/// A strict boolean (no coercion from other types).
///
/// # Errors
/// If `v` is not a boolean.
pub(crate) fn bool_strict(v: &Value, path: &str) -> Result<bool> {
    match v {
        Value::Bool(b) => Ok(*b),
        other => bail!("{path}: must be a bool, got {}", describe(other)),
    }
}

/// A strict string.
///
/// # Errors
/// If `v` is not a string.
pub(crate) fn str_strict(v: &Value, path: &str) -> Result<String> {
    match v {
        Value::String(s) => Ok(s.clone()),
        other => bail!("{path}: must be a string, got {}", describe(other)),
    }
}

/// A non-empty string.
///
/// # Errors
/// If `v` is not a string or is empty.
pub(crate) fn non_empty_str(v: &Value, path: &str) -> Result<String> {
    let s = str_strict(v, path)?;
    if s.is_empty() {
        bail!("{path}: must not be empty");
    }
    Ok(s)
}

/// `Decimal`: an int, a float (read through its repr, `Decimal(str(x))`) or a string.
pub(crate) fn decimal(v: &Value, path: &str) -> Result<Decimal> {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(Decimal::from_i64(i))
            } else if let Some(u) = n.as_u64() {
                Ok(Decimal::new(u as i128, 0))
            } else {
                Decimal::from_f64_repr(n.as_f64().unwrap()).with_context(|| path.to_string())
            }
        }
        Value::String(s) => Decimal::parse(s).with_context(|| path.to_string()),
        other => bail!("{path}: must be a decimal number, got {}", describe(other)),
    }
}

/// A sequence.
///
/// # Errors
/// If `v` is not a sequence.
pub(crate) fn list<'a>(v: &'a Value, path: &str) -> Result<&'a Vec<Value>> {
    match v {
        Value::Array(a) => Ok(a),
        other => bail!("{path}: expected a list, got {}", describe(other)),
    }
}

/// Recursively sort mapping keys (the manifest is dumped with sorted keys).
pub fn sort_keys(v: Value) -> Value {
    match v {
        Value::Object(m) => {
            let mut entries: Vec<(String, Value)> = m.into_iter().map(|(k, x)| (k, sort_keys(x))).collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Value::Object(entries.into_iter().collect())
        }
        Value::Array(a) => Value::Array(a.into_iter().map(sort_keys).collect()),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pyyaml_exponent_strings_are_quoted() {
        let v = parse_yaml_str("a:\n  commit: 6642e45\n  note: x @ 6642e45\n  f: 1.5e+3\n  g: 1.5e3\n  h: 80000\n")
            .unwrap();
        assert_eq!(v["a"]["commit"], "6642e45");
        assert_eq!(v["a"]["note"], "x @ 6642e45");
        assert!(v["a"]["f"].is_f64());
        assert_eq!(v["a"]["g"], "1.5e3");
        assert!(v["a"]["h"].is_i64());
        let v = parse_yaml_str("k: {a: 1e5, b: 2.0, c: 'x'}\n").unwrap();
        assert_eq!(v["k"]["a"], "1e5");
        assert!(v["k"]["b"].is_f64());
    }

    #[test]
    fn lax_ints() {
        assert_eq!(i64_lax(&Value::from(5.0), "x").unwrap(), 5);
        assert!(i64_lax(&Value::from(5.5), "x").is_err());
        assert!(i64_strict(&Value::from(5.0), "x").is_err());
        assert!(i64_lax(&Value::Bool(true), "x").is_err());
    }
}
