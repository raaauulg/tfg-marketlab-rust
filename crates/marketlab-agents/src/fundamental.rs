//! Fundamental value processes `V(t)` (ou, gbm_jumps, sv_jumps, replay), exposed as one immutable
//! shared object ([`Fundamental`], normally in an `Arc`).
//!
//! The processes are "pure in t": `value_at(t)` depends only on `(seed, t // step)`, never on
//! who asks or when. Therefore the whole path over the run duration can be precomputed here from
//! the single `fundamental` stream with the same grid and the same per-step laws; the result is
//! statistically equivalent (the stream is not numpy's, see `rng.rs`). `replay` has no randomness.
//!
//! Roundings: `max(1, round_half_even(value))`, `np.rint` for sv_jumps.

use crate::common::*;
use anyhow::{anyhow, bail, Result};
use marketlab_config::{FundamentalConfig, OuParams, SvJumpsConfig};
use marketlab_core::rng::fundamental_rng;
use rand_distr::{Distribution, Poisson};
use std::sync::Arc;

const NS_PER_HOUR: f64 = 3_600_000_000_000.0;
const HOURS_PER_YEAR: f64 = 8760.0;
const STEP_NS_GRID: i64 = 1_000_000_000;

/// Tape of the real perpetual's aggTrades already loaded: absolute instants and prices in ticks.
#[derive(Clone, Debug)]
pub struct ReplayTape {
    /// Absolute instants of the trades in ns.
    pub t_ns: Arc<[i64]>,
    /// Trade prices in ticks, aligned with `t_ns`.
    pub price_ticks: Arc<[i64]>,
    /// First instant at or after the end of the tape's coverage (`value_end_ns`): queries at or
    /// after it fail (the interval is half-open; nothing is extrapolated).
    pub value_end_ns: i64,
}

/// The fundamental value `V(t)`: a precomputed grid path or a replay of a loaded tape.
#[derive(Clone, Debug)]
pub enum Fundamental {
    /// Precomputed grid path: `ticks[k]` is the value of grid cell `k` (`k = t // step_ns`).
    Grid {
        /// Duration of one grid cell in ns.
        step_ns: i64,
        /// Value of each cell in ticks.
        ticks: Vec<i64>,
    },
    /// Prices of a loaded tape, re-based to the start price of the run.
    Replay {
        /// The loaded tape.
        tape: ReplayTape,
        /// Instant of the tape that corresponds to simulated time 0.
        window_start_ns: i64,
        /// Start price of the run in ticks (the re-basing anchor).
        base_ticks: i64,
    },
}

impl Fundamental {
    /// The fundamental value in integer ticks at simulated time `t_ns` (a pure read).
    ///
    /// # Errors
    /// Returns an error for a negative time, a time beyond the precomputed horizon or the end of
    /// the replay tape.
    pub fn value_at(&self, t_ns: i64) -> Result<i64> {
        match self {
            Fundamental::Grid { step_ns, ticks } => {
                if t_ns < 0 {
                    bail!("time_ns must be >= 0, got {t_ns}");
                }
                let k = (t_ns / step_ns) as usize;
                ticks.get(k).copied().ok_or_else(|| {
                    anyhow!(
                        "fundamental queried at t={t_ns} ns beyond the precomputed horizon ({} cells)",
                        ticks.len()
                    )
                })
            }
            Fundamental::Replay {
                tape,
                window_start_ns,
                base_ticks,
            } => {
                let w = window_start_ns + t_ns;
                if w >= tape.value_end_ns {
                    bail!(
                        "window time {w} ns is at or after the end of the kept aggTrades range ({} ns)",
                        tape.value_end_ns
                    );
                }
                let j = tape.t_ns.partition_point(|&x| x <= w);
                if j == 0 {
                    bail!("no aggTrade instant at or before window time {w} ns");
                }
                Ok(tape.price_ticks[j - 1] - base_ticks)
            }
        }
    }

    /// The whole grid path (for sv_jumps this is also what a reference feed would be derived from).
    pub fn grid(&self) -> Option<(i64, &[i64])> {
        match self {
            Fundamental::Grid { step_ns, ticks } => Some((*step_ns, ticks)),
            _ => None,
        }
    }
}

/// Build the fundamental of the run. `duration_ns` is the simulated horizon the path is
/// precomputed for (a margin of a few cells is added); `replay` is required iff the config
/// process is `replay` (`window_start_ns`/`base_ticks` come from the config's replay block).
///
/// # Errors
/// Returns an error if the process parameters are invalid or a required replay tape is missing.
pub fn build_fundamental(
    cfg: &FundamentalConfig,
    seed: u64,
    start_value_ticks: i64,
    duration_ns: i64,
    replay: Option<ReplayTape>,
) -> Result<Fundamental> {
    if start_value_ticks <= 0 {
        bail!("start_value_ticks must be positive, got {start_value_ticks}");
    }
    match cfg {
        FundamentalConfig::Ou(p) => Ok(ou_path(p, seed, start_value_ticks, duration_ns, false)),
        FundamentalConfig::GbmJumps(p) => Ok(ou_path(p, seed, start_value_ticks, duration_ns, true)),
        FundamentalConfig::SvJumps(s) => sv_path(s, seed, start_value_ticks, duration_ns),
        FundamentalConfig::Replay(r) => {
            let tape = replay.ok_or_else(|| anyhow!("process 'replay' needs the loaded aggTrade tape"))?;
            Ok(Fundamental::Replay {
                tape,
                window_start_ns: r.window_start_ns(),
                base_ticks: r.base_ticks,
            })
        }
    }
}

/// Cells of the precomputed path: the run duration plus a margin of 60 s of simulated time (or 3
/// cells at least). Agents only query at event times <= duration, so the margin is never needed;
/// a query past it returns an `Err` (no panic). The path prefix does not depend on the margin.
fn n_cells(duration_ns: i64, step_ns: i64) -> usize {
    (duration_ns.max(0) / step_ns) as usize + 3 + (60_000_000_000 / step_ns) as usize
}

/// `ou` / `gbm_jumps`: one grid step per second (`dt = 1/3600` h).
pub(crate) fn ou_path(p: &OuParams, seed: u64, start: i64, duration_ns: i64, gbm: bool) -> Fundamental {
    let mut rng = fundamental_rng(seed);
    let n = n_cells(duration_ns, STEP_NS_GRID);
    let dt_h = STEP_NS_GRID as f64 / NS_PER_HOUR;
    let start_f = start as f64;
    let mut value = start_f;
    let mut ticks = Vec::with_capacity(n);
    ticks.push(round_i64(value).max(1));
    let poisson =
        (p.jump_intensity_per_hour * dt_h > 0.0).then(|| Poisson::new(p.jump_intensity_per_hour * dt_h).unwrap());
    for k in 1..n as i64 {
        if !gbm {
            let t_years = (k * STEP_NS_GRID) as f64 / (NS_PER_HOUR * HOURS_PER_YEAR);
            let level = start_f * (1.0 + p.drift_annual * t_years);
            let sig_h = p.sigma_annual * start_f / HOURS_PER_YEAR.sqrt();
            let z = std_normal(&mut rng);
            let drift = p.mean_reversion * (level - value) * dt_h;
            let diffusion = sig_h * dt_h.sqrt() * z;
            value = value + drift + diffusion;
        } else {
            let sigma_h = p.sigma_annual / HOURS_PER_YEAR.sqrt();
            let drift_h = p.drift_annual / HOURS_PER_YEAR;
            let z = std_normal(&mut rng);
            value *= ((drift_h - 0.5 * sigma_h.powi(2)) * dt_h + sigma_h * dt_h.sqrt() * z).exp();
            let nj = poisson.as_ref().map_or(0.0, |d| d.sample(&mut rng)) as i64;
            for _ in 0..nj {
                let zj = std_normal(&mut rng);
                value *= (p.jump_sigma * zj).exp();
            }
            value = value.max(1.0);
        }
        ticks.push(round_i64(value).max(1));
    }
    Fundamental::Grid {
        step_ns: STEP_NS_GRID,
        ticks,
    }
}

fn f(text: &str) -> Result<f64> {
    text.trim()
        .parse::<f64>()
        .map_err(|e| anyhow!("sv_jumps: bad decimal {text:?}: {e}"))
}

/// `sv_jumps` path with the optional slow factor, AR(1) returns and intraday profile.
///
/// # Errors
/// Returns an error if a decimal parameter does not parse or the profile is inconsistent.
///
/// # Panics
/// Panics only if an internal invariant is broken (an `unwrap` or `expect` on a value guaranteed by earlier validation, or a poisoned lock); this indicates a bug, not invalid input.
pub fn sv_path(cfg: &SvJumpsConfig, seed: u64, start: i64, duration_ns: i64) -> Result<Fundamental> {
    let step_ns = cfg.step_ms * 1_000_000;
    let dt = cfg.step_ms as f64 / 1000.0;
    let kappa = f(&cfg.kappa_per_s)?;
    let xi = f(&cfg.xi_per_sqrt_s)?;
    let mu = f(&cfg.mu_logvar)?;
    let a = (-kappa * dt).exp();
    let c = xi * ((-(-2.0 * kappa * dt).exp_m1()) / (2.0 * kappa)).sqrt();
    let sigma_f = xi / (2.0 * kappa).sqrt();
    let lam_dt = f(&cfg.jump_rate_per_s)? * dt;
    let p_up = f(&cfg.jump_up_prob)?;
    let eta_up = f(&cfg.jump_up_mean_bps)?;
    let eta_dn = f(&cfg.jump_down_mean_bps)?;
    let profile: Option<Vec<f64>> = cfg
        .intraday_profile
        .as_ref()
        .map(|p| p.iter().map(|t| f(t)).collect::<Result<_>>())
        .transpose()?;
    let origin_ns = cfg.utc_origin_s_of_day * 1_000_000_000;
    let slow = match &cfg.slow_factor {
        None => None,
        Some(s) => {
            let ks = f(&s.kappa_per_s)?;
            let xis = f(&s.xi_per_sqrt_s)?;
            Some((
                (-ks * dt).exp(),
                xis * ((-(-2.0 * ks * dt).exp_m1()) / (2.0 * ks)).sqrt(),
                xis / (2.0 * ks).sqrt(),
            ))
        }
    };
    let phi = cfg.return_ar1_phi.as_deref().map(f).transpose()?;
    let (mut phi_norm, mut phi_inno) = (1.0, 0.0);
    if let Some(phi) = phi {
        let n = (1000 / cfg.step_ms) as f64;
        let s: f64 = (1..(n as i64)).map(|j| (n - j as f64) * phi.powi(j as i32)).sum();
        let c_phi = 1.0 + (2.0 / n) * s;
        phi_norm = 1.0 / c_phi.sqrt();
        phi_inno = (1.0 - phi * phi).sqrt();
    }
    let extended = slow.is_some() || phi.is_some();

    let mut rng = fundamental_rng(seed);
    // initial state: h0 = mu, x0 = 0; slow/AR(1) draw their stationary start in this order
    let (mut y_f, mut y_s, mut e_ar) = (0.0, 0.0, 0.0);
    if let Some((_, _, sig_s)) = slow {
        y_f = sigma_f * std_normal(&mut rng);
        y_s = sig_s * std_normal(&mut rng);
    }
    if phi.is_some() {
        e_ar = std_normal(&mut rng);
    }
    let poisson = (lam_dt > 0.0).then(|| Poisson::new(lam_dt).unwrap());
    let n = n_cells(duration_ns, step_ns);
    let start_f = start as f64;
    let sqrt_dt = dt.sqrt();
    let mut ticks = Vec::with_capacity(n);
    ticks.push(start);
    let (mut h, mut x) = (mu, 0.0f64);
    for k in 1..n as i64 {
        let z1 = std_normal(&mut rng);
        let z2 = std_normal(&mut rng);
        let nj = poisson.as_ref().map_or(0.0, |d| d.sample(&mut rng)) as i64;
        let mut jump_bp = 0.0;
        for _ in 0..nj {
            let up = u01(&mut rng) < p_up;
            let e = rng.standard_exponential();
            jump_bp += if up { eta_up * e } else { -eta_dn * e };
        }
        let mut innov = z2;
        if !extended {
            h = mu + (h - mu) * a + c * z1;
        } else {
            y_f = a * y_f + c * z1;
            h = mu + y_f;
            if let Some((a_s, c_s, _)) = slow {
                let z3 = std_normal(&mut rng);
                y_s = a_s * y_s + c_s * z3;
                h += y_s;
            }
            if let Some(phi) = phi {
                e_ar = phi * e_ar + phi_inno * z2;
                innov = e_ar * phi_norm;
            }
        }
        let s = match &profile {
            None => 1.0,
            Some(p) => p[(((k - 1) * step_ns + origin_ns) / 3_600_000_000_000 % 24) as usize],
        };
        let noise_bp = (h / 2.0).exp() * sqrt_dt * innov;
        x += 1e-4 * (s * noise_bp - 0.5e-4 * s * s * h.exp() * dt) + 1e-4 * jump_bp;
        ticks.push(round_i64(start_f * x.exp()).max(1));
    }
    Ok(Fundamental::Grid { step_ns, ticks })
}

#[cfg(test)]
mod tests {
    use super::*;
    use marketlab_config::ReplayConfig;

    fn ou(sigma: f64, mr: f64, drift: f64) -> OuParams {
        OuParams {
            mean_reversion: mr,
            sigma_annual: sigma,
            drift_annual: drift,
            jump_intensity_per_hour: 0.0,
            jump_sigma: 0.0,
        }
    }

    #[test]
    fn ou_deterministic_and_pure_in_t() {
        let p = ou(0.8, 2.0, 0.0);
        let a = ou_path(&p, 1, 1_000_000, 3_600_000_000_000, false);
        let b = ou_path(&p, 1, 1_000_000, 3_600_000_000_000, false);
        assert_eq!(a.grid().unwrap().1, b.grid().unwrap().1);
        assert_eq!(a.value_at(0).unwrap(), 1_000_000);
        assert_eq!(a.value_at(999_999_999).unwrap(), 1_000_000);
        let v = a.value_at(1_000_000_000).unwrap();
        assert_eq!(v, a.value_at(1_999_999_999).unwrap());
        let c = ou_path(&p, 2, 1_000_000, 3_600_000_000_000, false);
        assert_ne!(a.grid().unwrap().1, c.grid().unwrap().1);
        assert!(a.value_at(9_000_000_000_000).is_err());
    }

    #[test]
    fn ou_zero_sigma_flat_and_drift_level() {
        let p = ou(0.0, 5.0, 0.0);
        let a = ou_path(&p, 3, 500, 100_000_000_000, false);
        assert!(a.grid().unwrap().1.iter().all(|&v| v == 500));
    }

    #[test]
    fn ou_increment_std_matches_theory() {
        // zero reversion: increments of V per second are N(0, sig_h^2 dt_h)
        let p = ou(0.5, 0.0, 0.0);
        let start = 10_000_000i64;
        let f = ou_path(&p, 5, start, 40_000_000_000_000, false);
        let t = f.grid().unwrap().1;
        let incs: Vec<f64> = t.windows(2).map(|w| (w[1] - w[0]) as f64).collect();
        let var = incs.iter().map(|x| x * x).sum::<f64>() / incs.len() as f64;
        let sig_h = 0.5 * start as f64 / 8760f64.sqrt();
        let expected = sig_h * sig_h / 3600.0; // dt_h = 1/3600
        assert!((var / expected - 1.0).abs() < 0.08, "var {var} vs {expected}");
    }

    #[test]
    fn gbm_floor_and_jumps() {
        let p = OuParams {
            mean_reversion: 0.0,
            sigma_annual: 0.1,
            drift_annual: 0.0,
            jump_intensity_per_hour: 3600.0,
            jump_sigma: 0.001,
        };
        let f = ou_path(&p, 9, 1000, 20_000_000_000_000, true);
        assert!(f.grid().unwrap().1.iter().all(|&v| v >= 1));
    }

    fn sv_cfg() -> SvJumpsConfig {
        SvJumpsConfig {
            step_ms: 100,
            kappa_per_s: "0.05".into(),
            mu_logvar: "-1.0".into(),
            xi_per_sqrt_s: "0.2".into(),
            jump_rate_per_s: "0.01".into(),
            jump_up_prob: "0.5".into(),
            jump_up_mean_bps: "2.0".into(),
            jump_down_mean_bps: "2.0".into(),
            intraday_profile: None,
            estimation_provenance: vec![],
            slow_factor: None,
            return_ar1_phi: None,
            utc_origin_s_of_day: 0,
        }
    }

    #[test]
    fn sv_path_shape_and_variance() {
        let cfg = sv_cfg();
        let f = sv_path(&cfg, 4, 5_000_000, 3_600_000_000_000).unwrap();
        let (step, t) = f.grid().unwrap();
        assert_eq!(step, 100_000_000);
        assert_eq!(t[0], 5_000_000);
        assert!(t.len() >= 36_000);
        assert_eq!(f.value_at(50_000_000).unwrap(), 5_000_000);
        // log-return per step has std ~ exp(h/2)*sqrt(dt)*1e-4 with h ~ -1: ~ 0.607*0.316 bp = 0.19 bp
        let rets: Vec<f64> = t
            .windows(2)
            .map(|w| ((w[1] as f64) / (w[0] as f64)).ln() * 1e4)
            .collect();
        let sd = (rets.iter().map(|r| r * r).sum::<f64>() / rets.len() as f64).sqrt();
        assert!(sd > 0.05 && sd < 2.0, "sd bp {sd}");
        // extended options run and are deterministic
        let mut c2 = sv_cfg();
        c2.slow_factor = Some(marketlab_config::SvSlowFactor {
            kappa_per_s: "0.001".into(),
            xi_per_sqrt_s: "0.05".into(),
        });
        c2.return_ar1_phi = Some("0.2".into());
        c2.intraday_profile = Some((0..24).map(|i| format!("{}", 0.5 + i as f64 / 24.0)).collect());
        let g1 = sv_path(&c2, 4, 5_000_000, 600_000_000_000).unwrap();
        let g2 = sv_path(&c2, 4, 5_000_000, 600_000_000_000).unwrap();
        assert_eq!(g1.grid().unwrap().1, g2.grid().unwrap().1);
    }

    #[test]
    fn replay_lookup() {
        let tape = ReplayTape {
            t_ns: Arc::from(vec![100, 200, 300]),
            price_ticks: Arc::from(vec![1010, 1020, 1030]),
            value_end_ns: 1000,
        };
        let cfg_r: Option<ReplayConfig> = None;
        let _ = cfg_r;
        let f = Fundamental::Replay {
            tape,
            window_start_ns: 150,
            base_ticks: 1000,
        };
        assert!(f.value_at(-100).is_err()); // before first instant (window 50)
        assert_eq!(f.value_at(0).unwrap(), 10); // 150 -> 100
        assert_eq!(f.value_at(50).unwrap(), 20); // 200 inclusive
        assert_eq!(f.value_at(500).unwrap(), 30);
        assert!(f.value_at(850).is_err()); // 1000 = end
    }
}
