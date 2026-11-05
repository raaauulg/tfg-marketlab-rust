//! Intensity-coupling files and the shared wake-up arming.

use super::files::read_checked;
use super::rng::Draws;
use super::sizing::exp_delay_ns;
use anyhow::{anyhow, bail, Context, Result};
use marketlab_config::FileRef;

/// `intensity_coupling/1` file: integer intensity multipliers (ppm) per time bin.
#[derive(Clone, Debug, PartialEq)]
pub struct Intensity {
    /// Width of one time bin in ns.
    pub bin_ns: i64,
    /// Intensity multiplier of each bin in parts per million.
    pub m_ppm: Vec<i64>,
    /// `window_start` as written (string or integer rendered as text), for consistency checks by the host.
    pub window_start: String,
}

impl Intensity {
    /// Builds a series from its bins (`window_start` empty).
    pub fn new(bin_ns: i64, m_ppm: Vec<i64>) -> Self {
        Intensity {
            bin_ns,
            m_ppm,
            window_start: String::new(),
        }
    }

    /// Loads and validates an `intensity_coupling/1` file.
    ///
    /// # Errors
    /// Returns an error if the file cannot be read, its SHA-256 differs from the config or its content is invalid.
    pub fn load(f: &FileRef) -> Result<Intensity> {
        let bytes = read_checked(&f.path, &f.sha256)?;
        let v: serde_json::Value =
            serde_json::from_slice(&bytes).with_context(|| format!("{}: invalid JSON", f.path))?;
        if v.get("schema").and_then(|s| s.as_str()) != Some("intensity_coupling/1") {
            bail!("{}: schema must be intensity_coupling/1", f.path);
        }
        let bin_ms = v
            .get("bin_ms")
            .and_then(|x| x.as_i64())
            .filter(|x| *x > 0)
            .ok_or_else(|| anyhow!("{}: bad bin_ms", f.path))?;
        let m: Vec<i64> = v
            .get("m_ppm")
            .and_then(|x| x.as_array())
            .ok_or_else(|| anyhow!("{}: no m_ppm", f.path))?
            .iter()
            .map(|x| {
                x.as_i64()
                    .filter(|n| *n >= 0)
                    .ok_or_else(|| anyhow!("{}: m_ppm entries must be ints >= 0", f.path))
            })
            .collect::<Result<_>>()?;
        if m.is_empty() || v.get("n_bins").and_then(|x| x.as_i64()) != Some(m.len() as i64) {
            bail!("{}: n_bins must equal len(m_ppm) > 0", f.path);
        }
        let ws = match v.get("window_start") {
            Some(serde_json::Value::String(s)) => s.clone(),
            Some(n) => n.to_string(),
            None => bail!("{}: no window_start", f.path),
        };
        Ok(Intensity {
            bin_ns: bin_ms * 1_000_000,
            m_ppm: m,
            window_start: ws,
        })
    }

    /// `next_delay_ns`: the base exponential delay read as intensity time (exact integer walk).
    pub fn next_delay_ns(&self, now: i64, base_ns: i64) -> i64 {
        let ppm: i128 = 1_000_000;
        let mut need = base_ns as i128 * ppm;
        let mut pos = now as i128;
        let bin = self.bin_ns as i128;
        let mut cell = now.div_euclid(self.bin_ns) as i128;
        let n = self.m_ppm.len() as i128;
        let ceil = |a: i128, b: i128| -((-a).div_euclid(b));
        while cell < n {
            let end = (cell + 1) * bin;
            let m = self.m_ppm[cell as usize] as i128;
            let cap = m * (end - pos);
            if m > 0 && need <= cap {
                return ((pos - now as i128 + ceil(need, m)).max(1)) as i64;
            }
            need -= cap;
            pos = end;
            cell += 1;
        }
        ((pos - now as i128 + ceil(need, ppm)).max(1)) as i64
    }
}

/// The wake-up arming shared by ZI/Noise/Chartist/Fundamentalist: one exponential draw, optionally
/// read as intensity time. Returns the delay in ns.
pub fn wakeup_delay<R: Draws + ?Sized>(rate_per_s: f64, rng: &mut R, now: i64, coupling: Option<&Intensity>) -> i64 {
    let d = exp_delay_ns(rate_per_s, rng);
    match coupling {
        Some(c) => c.next_delay_ns(now, d),
        None => d,
    }
}
