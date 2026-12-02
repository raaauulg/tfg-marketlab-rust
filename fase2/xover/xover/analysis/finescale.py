"""Fine-scale check, real vs simulated (annex, docs/fase2/PREREG.md §10): trade-level statistics below 100 ms.

Real trades carry ms stamps (the book only 100 ms); the simulation stamps in ns. To compare like with like, trades
are first collapsed into *aggressions*: consecutive prints with the same stamp, rounded to 1 ms in both sources, and
the same aggressor side (one taker order hitting several resting orders).

* inter-aggression times: quantiles and P(gap < 1 / 10 / 50 ms);
* bursts: share of aggressions with another aggression within 10 / 50 ms before them;
* perp -> spot lead-lag at trade level: Hayashi-Yoshida correlation of log trade-price changes with the perp stamps
  shifted by theta (theta > 0 = the perp leads), theta in -200 .. +200 ms.
"""
from __future__ import annotations

import numpy as np

MS = 1_000_000


def aggressions(t, p, s):
    """Collapse prints to aggressions (consecutive same-ms, same-side prints): (time ms, last print price)."""
    tm = (np.asarray(t) // MS).astype(np.int64)
    s = np.asarray(s)
    if len(tm) == 0:
        return tm, np.asarray(p)
    new = np.ones(len(tm), bool)
    new[1:] = (tm[1:] != tm[:-1]) | (s[1:] != s[:-1])
    last = np.r_[np.flatnonzero(new)[1:] - 1, len(tm) - 1]
    return tm[new], np.asarray(p)[last]          # time of the aggression (ms), last print price


def interarrival(tm) -> dict:
    """Inter-arrival statistics of aggression times in ms: quantiles, P(gap < x ms), burst shares, rate per s."""
    g = np.diff(tm).astype(float)
    if len(g) == 0:
        return {}
    q = np.percentile(g, [10, 25, 50, 75, 90, 99])
    out = {f"q{k}_ms": float(v) for k, v in zip((10, 25, 50, 75, 90, 99), q)}
    for th in (1, 10, 50):
        out[f"P_gap_lt_{th}ms"] = float(np.mean(g < th))
    for w in (10, 50):
        out[f"burst_share_{w}ms"] = float(np.mean(g < w))
    out["rate_per_s"] = float(len(tm) / max(1.0, (tm[-1] - tm[0]) / 1000))
    out["cv_gap"] = float(np.std(g) / np.mean(g)) if np.mean(g) > 0 else float("nan")
    return out


def hy_curve(ts, ps, tp, pp, thetas_ms=tuple(sorted(set(range(-200, 201, 10)) | set(range(-50, 51, 2))))) -> dict:
    """HY correlation between spot and perp log-price changes on their own (ms) clocks, perp shifted by +theta."""
    ts, tp = np.asarray(ts, dtype=np.int64), np.asarray(tp, dtype=np.int64)
    ls, lp = np.log(np.asarray(ps, float)), np.log(np.asarray(pp, float))
    # keep only price changes
    ks = np.r_[True, np.diff(ls) != 0]
    kp = np.r_[True, np.diff(lp) != 0]
    ts, ls, tp, lp = ts[ks], ls[ks], tp[kp], lp[kp]
    rs, rp = np.diff(ls), np.diff(lp)
    a, b = ts[:-1], ts[1:]
    vs, vp = float(np.sum(rs * rs)), float(np.sum(rp * rp))
    out = {}
    for th in thetas_ms:
        c, d = tp[:-1] + th, tp[1:] + th      # perp move at t aligned with spot move at t + th
        # overlap of (a_i, b_i] with (c_j, d_j]: j from first d_j > a_i to last c_j < b_i
        j0 = np.searchsorted(d, a, side="right")
        j1 = np.searchsorted(c, b, side="left") - 1
        ok = j1 >= j0
        cum = np.r_[0.0, np.cumsum(rp)]
        sp = np.where(ok, cum[np.clip(j1 + 1, 0, len(rp))] - cum[np.clip(j0, 0, len(rp))], 0.0)
        out[int(th)] = float(np.sum(rs * sp) / np.sqrt(vs * vp)) if vs > 0 and vp > 0 else float("nan")
    peak = max(out, key=lambda k: out[k] if out[k] == out[k] else -9)
    return {"curve": out, "peak_theta_ms": peak, "peak": out[peak], "at0": out.get(0)}


def window_stats(tape) -> dict:
    """tape: MarketTape (real or shadow). The perp stamps are shifted by +theta, aligning a perp move at t with a
    spot move at t + theta: a peak at theta > 0 means the perp leads."""
    ta, pa = aggressions(tape.tr_t, tape.tr_p, tape.tr_s)
    tpa, ppa = aggressions(tape.pp_t, tape.pp_p, tape.pp_s)
    return {"spot": interarrival(ta), "perp": interarrival(tpa), "n_spot_aggr": int(len(ta)),
            "hy": hy_curve(ta, pa, tpa, ppa)}
