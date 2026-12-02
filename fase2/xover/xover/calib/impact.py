"""R2 own-impact calibration from public data only (docs/fase2/PREREG.md §4.3), on calibration-period real tapes.

1. Aggression events: maximal runs of same-sign public trades with gaps <= GAP_S; Q = run volume (lots), sign eps.
2. sigma (bp / sqrt(s)) and V (lots / s): the same EWMA definitions as env.models.MarketStats, at the event start.
3. Response I(l) = eps * (m(t_end + l) - m(t_start-)) / m(t_start-) * 1e4 at lags L_GRID (mid on the 100 ms grid).
4. Prefactor: I(L0) = Y * sigma * (Q/V)^0.5, L0 = 0.1 s (the first state after the event; the propagator's G(0) = 1,
   so Y is the peak), by weighted least squares through the origin on 20 log-spaced bins of Q/V (bin means). The
   free exponent delta and the prefactor at 1 s are reported as diagnostics (delta stays 0.5, Toth et al. 2011).
5. Kernel: normalised mean response g(l) = I(l) / I(L0) fitted by phi + (1 - phi)(w e^{-l/tau1} + (1 - w) e^{-l/tau2})
   on l - L0. Main R2 spec: phi = 0 imposed in the fit (purely transient, the declared design); the phi-free fit is the
   sensitivity variant. Caveat (declared): g is the response to public aggression runs, which mixes the propagator
   kernel with the autocorrelation of order signs (Bouchaud et al. 2004); no deconvolution is attempted.
"""
from __future__ import annotations

import json
import math

import numpy as np
from scipy.optimize import curve_fit
from scipy.signal import lfilter

from ..tape.tape import MarketTape

GAP_S = 1.0
L_GRID = (0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300)
L_REF = 0.1
HL_S = 1800.0
MIN_HISTORY_S = 600


def ewma(x, a):
    """EWMA of `x` with smoothing `a`, initialised at x[0]."""
    y, _ = lfilter([a], [1, -(1 - a)], x, zi=[(1 - a) * x[0]])
    return y


def market_stats(tp: MarketTape):
    """sigma[k], V[k] per step (EWMA, 30 min half-life), as MarketStats."""
    mid = tp.mid()
    a = 1 - 2 ** (-0.1 / HL_S)
    m = np.where(np.isfinite(mid), mid, np.nan)
    m = _ffill(m)
    r = np.full_like(m, 0.0)
    r[10:] = 1e4 * np.log(m[10:] / m[:-10])
    r = np.nan_to_num(r)
    var = ewma(r * r, a)
    vol = np.zeros(tp.n_steps + 1)
    k = np.minimum(tp.tr_t // tp.step_ns + 1, tp.n_steps)
    np.add.at(vol, k, tp.tr_q)
    V = ewma(vol * 10.0, a)
    return np.sqrt(var), V, m


def _ffill(x):
    idx = np.where(np.isfinite(x), np.arange(len(x)), 0)
    np.maximum.accumulate(idx, out=idx)
    y = x[idx]
    return y


def events(tp: MarketTape):
    t, q, s = tp.tr_t, tp.tr_q, tp.tr_s.astype(np.int64)
    if len(t) == 0:
        return np.zeros((0, 4), dtype=np.int64)
    brk = np.ones(len(t), bool)
    brk[1:] = (s[1:] != s[:-1]) | (t[1:] - t[:-1] > GAP_S * 1e9)
    start = np.flatnonzero(brk)
    end = np.r_[start[1:], len(t)] - 1
    Q = np.add.reduceat(q, start)
    return np.stack([t[start], t[end], Q, s[start]], axis=1)


def window_events(tp: MarketTape):
    """Per-event arrays: x = Q/V (s), z = sigma*sqrt(Q/V) (bp), I at every lag (bp)."""
    sig, V, m = market_stats(tp)
    ev = events(tp)
    st = tp.step_ns
    k0 = ev[:, 0] // st                 # state observed at or before the first print
    k1 = ev[:, 1] // st + 1             # first state after the last print
    ok = (k0 * st >= MIN_HISTORY_S * 1e9) & (tp.valid[k0] == 1)
    m0 = m[k0]
    ok &= k1 + int(round(max(L_GRID) * 1e9 / st)) <= tp.n_steps
    kL = np.stack([k1 + int(round(L * 1e9 / st)) for L in L_GRID], axis=1)
    sel = np.flatnonzero(ok)
    I = ev[sel, 3][:, None] * 1e4 * (m[kL[sel]] - m0[sel][:, None]) / m0[sel][:, None]
    x = ev[sel, 2] / np.maximum(V[k0[sel]], 1e-9)
    return {"x": x, "z": sig[k0[sel]] * np.sqrt(x), "sigma": sig[k0[sel]], "I": I, "Q": ev[sel, 2]}


def fit(evs: list) -> dict:
    """v1 fit (runs of same-sign trades, single-Y); kept as a diagnostic. Returns Y, kernel parameters and fit quality."""
    x = np.concatenate([e["x"] for e in evs])
    z = np.concatenate([e["z"] for e in evs])
    sig = np.concatenate([e["sigma"] for e in evs])
    I = np.concatenate([e["I"] for e in evs])
    jref = L_GRID.index(L_REF)
    good = np.isfinite(I).all(axis=1) & np.isfinite(z) & (x > 0)
    x, z, sig, I = x[good], z[good], sig[good], I[good]
    edges = np.quantile(np.log(x), np.linspace(0, 1, 21))
    b = np.clip(np.searchsorted(edges, np.log(x), side="right") - 1, 0, 19)
    bins = []
    for i in range(20):
        m = b == i
        if m.sum() >= 50:
            bins.append((np.exp(np.log(x[m]).mean()), z[m].mean(), I[m, jref].mean(), m.sum(), sig[m].mean()))
    bx, bz, bI, bn, bs = map(np.array, zip(*bins))
    Y = float(np.sum(bn * bz * bI) / np.sum(bn * bz * bz))
    pos = bI > 0
    delta = float(np.polyfit(np.log(bx[pos]), np.log(bI[pos] / bs[pos]), 1, w=np.sqrt(bn[pos]))[0]) if pos.sum() >= 3 else math.nan
    resp = I.mean(axis=0)
    g = resp / resp[0] if resp[0] != 0 else resp * np.nan
    Ls = np.array(L_GRID, dtype=float)

    def model(l, phi, w, t1, t2):
        return phi + (1 - phi) * (w * np.exp(-l / t1) + (1 - w) * np.exp(-l / t2))
    try:
        p, _ = curve_fit(model, Ls - Ls[0], g, p0=[0.2, 0.5, 1.0, 30.0],
                         bounds=([0, 0, 0.05, 2.0], [1.0, 1, 10.0, 3600.0]), maxfev=20000)
        phi, wf, t1f, t2f = map(float, p)
    except Exception:  # noqa: BLE001
        phi, wf, t1f, t2f = math.nan, math.nan, math.nan, math.nan
    try:
        p0, _ = curve_fit(lambda l, w, a, b: model(l, 0.0, w, a, b), Ls - Ls[0], g, p0=[0.5, 1.0, 300.0],
                          bounds=([0, 0.05, 2.0], [1, 10.0, 3600.0]), maxfev=20000)
        w, t1, t2 = map(float, p0)
    except Exception:  # noqa: BLE001
        w, t1, t2 = math.nan, math.nan, math.nan
    j1 = L_GRID.index(1)
    Y1 = float(np.sum(bn * bz * np.array([I[b == i, j1].mean() for i in range(20) if (b == i).sum() >= 50])) / np.sum(bn * bz * bz))
    # out-of-bin check: R^2 of Y*z against I(1 s) on the bins
    pred = Y * bz
    r2_bins = float(1 - np.sum(bn * (bI - pred) ** 2) / np.sum(bn * (bI - np.average(bI, weights=bn)) ** 2))
    return {"Y": Y, "Y_at_1s": Y1, "delta_free": delta, "w": w, "tau1_s": t1, "tau2_s": t2,
            "phi_free_fit": {"phi": phi, "w": wf, "tau1_s": t1f, "tau2_s": t2f},
            "n_events": int(len(x)), "lags_s": list(L_GRID), "mean_response_bp": resp.tolist(), "g": g.tolist(),
            "bins": {"x": bx.tolist(), "z": bz.tolist(), "I1s": bI.tolist(), "n": bn.tolist()}, "r2_bins": r2_bins,
            "x_range_s": [float(np.quantile(x, 0.01)), float(np.quantile(x, 0.99))]}


def validate(evs: list, Y: float) -> dict:
    """Out-of-sample check (pilot): R^2 of Y*z for event I(1 s), raw and on bins."""
    z = np.concatenate([e["z"] for e in evs])
    I = np.concatenate([e["I"] for e in evs])[:, L_GRID.index(L_REF)]
    x = np.concatenate([e["x"] for e in evs])
    good = np.isfinite(z) & np.isfinite(I)
    z, I, x = z[good], I[good], x[good]
    raw = float(1 - np.mean((I - Y * z) ** 2) / np.var(I))
    edges = np.quantile(np.log(x), np.linspace(0, 1, 21))
    b = np.clip(np.searchsorted(edges, np.log(x), side="right") - 1, 0, 19)
    bz = np.array([z[b == i].mean() for i in range(20)])
    bI = np.array([I[b == i].mean() for i in range(20)])
    rb = float(1 - np.sum((bI - Y * bz) ** 2) / np.sum((bI - bI.mean()) ** 2))
    slope = float(np.sum(bz * bI) / np.sum(bz * bz))
    return {"r2_raw": raw, "r2_bins": rb, "Y_oos_refit": slope, "n_events": int(len(z))}


def to_params(fitres: dict, main: bool = True) -> dict:
    """ImpactParams kwargs from a v1 fit (`main`: purely transient phi = 0)."""
    k = fitres if main else fitres["phi_free_fit"]
    return {"Y": fitres["Y"], "w": k["w"], "tau1_s": k["tau1_s"], "tau2_s": k["tau2_s"],
            "phi": 0.0 if main else k["phi"], "delta": 0.5,
            "q_max_over_v_s": float(max(60.0, fitres["x_range_s"][1]))}


def dumps(d):
    """Canonical JSON text (indent 1, sorted keys)."""
    return json.dumps(d, indent=1, sort_keys=True)


# ---- v2 (after the pre-freeze review): aggression-level events + propagator deconvolution ----------------------
# An aggression = consecutive public prints with the same ms stamp and side (one taker order). This is the object
# that matches one market order of a strategy; runs ended by an opposite trade (v1) build the reversal into I.

X_LO = 0.01         # lower end of the local Y fit (q/V, s)
LMAX = 1500          # event lags for the deconvolution (~3 min at ~8 aggressions/s)


def aggression_events(tp: MarketTape):
    t, q, s = tp.tr_t, tp.tr_q, tp.tr_s.astype(np.int64)
    if len(t) == 0:
        return {k: np.zeros(0) for k in ("x", "z", "sigma", "I", "eps", "m0", "t")}
    tm = t // 1_000_000
    new = np.ones(len(t), bool)
    new[1:] = (tm[1:] != tm[:-1]) | (s[1:] != s[:-1])
    st = np.flatnonzero(new)
    Q = np.add.reduceat(q, st)
    T, S = t[st], s[st]
    sig, V, m = market_stats(tp)
    k0 = T // tp.step_ns                       # state at or before the print (updates labelled <= k0)
    kL = np.stack([k0 + 1 + int(round(L * 1e9 / tp.step_ns)) - 1 for L in L_GRID], axis=1)
    ok = (k0 * tp.step_ns >= MIN_HISTORY_S * 1e9) & (tp.valid[k0] == 1) & (kL[:, -1] <= tp.n_steps)
    k0, kL, Q, S, T = k0[ok], kL[ok], Q[ok], S[ok], T[ok]
    m0 = m[k0]
    I = S[:, None] * 1e4 * (m[kL] - m0[:, None]) / m0[:, None]
    x = Q / np.maximum(V[k0], 1e-9)
    return {"x": x, "z": sig[k0] * np.sqrt(x), "sigma": sig[k0], "I": I, "eps": S.astype(float),
            "m0": m0, "t": T}


def response_and_sign_corr(ev: dict, L: int = LMAX):
    """Event-time response R(l) = E[eps_n (m_{n+l} - m_n)] (bp) and sign autocorrelation C(l), l = 0..2L."""
    eps, m = ev["eps"], ev["m0"]
    n = len(eps)
    if n < 4 * L:
        return None
    lm = 1e4 * np.log(m)
    R = np.array([np.mean(eps[: n - l] * (lm[l:] - lm[: n - l])) for l in range(L + 1)])
    f = np.fft.rfft(eps - 0.0, 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[: 2 * L + 1] / (n - np.arange(2 * L + 1))
    return R, ac, n


def deconvolve(R: np.ndarray, C: np.ndarray) -> np.ndarray:
    """Solve the propagator relation (Bouchaud et al. 2004) for G(1..L):
    R(l) = sum_{0<=j<l} G(l-j) C(j) + sum_{j>0} [G(l+j) - G(j)] C(j), with G(l) = G(L) for l > L."""
    L = len(R) - 1
    A = np.zeros((L, L))
    def gidx(k):
        return min(k, L) - 1
    for l in range(1, L + 1):
        for j in range(0, l):
            A[l - 1, gidx(l - j)] += C[j]
        for j in range(1, L + 1):
            A[l - 1, gidx(l + j)] += C[j]
            A[l - 1, gidx(j)] -= C[j]
    return np.linalg.lstsq(A, R[1:], rcond=None)[0]


def fit_v2(evs: list, rate_per_s: float) -> dict:
    """Y from I(0.1 s) on aggression events; kernel from the deconvolved event-time propagator G(l) / G(1),
    mapped to seconds with the mean aggression rate, fitted by w e^{-l/tau1} + (1-w) e^{-l/tau2} (phi = 0)."""
    x = np.concatenate([e["x"] for e in evs])
    z = np.concatenate([e["z"] for e in evs])
    I = np.concatenate([e["I"] for e in evs])[:, 0]
    g = np.isfinite(I) & np.isfinite(z) & (x > 0)
    x, z, I = x[g], z[g], I[g]
    edges = np.quantile(np.log(x), np.linspace(0, 1, 21))
    b = np.clip(np.searchsorted(edges, np.log(x), side="right") - 1, 0, 19)
    bx = np.array([np.exp(np.log(x[b == i]).mean()) for i in range(20)])
    bz = np.array([z[b == i].mean() for i in range(20)])
    bI = np.array([I[b == i].mean() for i in range(20)])
    bn = np.array([(b == i).sum() for i in range(20)])
    Y_all = float(np.sum(bn * bz * bI) / np.sum(bn * bz * bz))
    # local fit in the strategies' range of q/V (0.1 - 1 BTC clips and execution children: X_LO <= x <= p99)
    loc = (bx >= X_LO) & (bx <= np.quantile(x, 0.99))
    Y = float(np.sum(bn[loc] * bz[loc] * bI[loc]) / np.sum(bn[loc] * bz[loc] ** 2))
    delta = float(np.polyfit(np.log(bx), np.log(np.maximum(bI, 1e-9)), 1)[0])
    Rs, Cs, ns = [], [], []
    for e in evs:
        rc = response_and_sign_corr(e)
        if rc is not None:
            Rs.append(rc[0]); Cs.append(rc[1]); ns.append(rc[2])
    wts = np.array(ns, float) / sum(ns)
    R = np.sum([w * r for w, r in zip(wts, Rs)], axis=0)
    C = np.sum([w * c for w, c in zip(wts, Cs)], axis=0)
    G = deconvolve(R, C)
    lag_s = np.arange(1, len(G) + 1) / rate_per_s
    # G(l) rises over the first seconds: with the mid sampled on the 100 ms grid, events inside one bin share their
    # pre-state, so the short-lag part is not identified. The kernel is fitted on the decay after the peak.
    ipk = int(np.argmax(G))
    gn = G / G[ipk]
    sel_all = np.unique(np.round(np.geomspace(1, len(G), 40)).astype(int)) - 1
    sel = sel_all[sel_all >= ipk]

    def model(l, w, a, b_):
        return w * np.exp(-l / a) + (1 - w) * np.exp(-l / b_)
    try:
        p, _ = curve_fit(model, lag_s[sel] - lag_s[ipk], gn[sel], p0=[0.5, 1.0, 120.0],
                         bounds=([0, 0.01, 1.0], [1, 30.0, 3600.0]), maxfev=20000)
        w, t1, t2 = map(float, p)
    except Exception:  # noqa: BLE001
        w, t1, t2 = math.nan, math.nan, math.nan
    pred = Y * bz
    r2 = float(1 - np.sum(bn[loc] * (bI[loc] - pred[loc]) ** 2) / np.sum(bn[loc] * (bI[loc] - np.average(bI[loc], weights=bn[loc])) ** 2))
    raw = float(1 - np.mean((I - Y * z) ** 2) / np.var(I))
    return {"method": "v2_aggressions_deconvolution", "Y": Y, "Y_all_bins": Y_all, "x_lo_s": X_LO,
            "local_bins": int(loc.sum()), "G_peak_lag_s": float(lag_s[ipk]), "delta_free": delta, "w": w, "tau1_s": t1, "tau2_s": t2,
            "n_events": int(len(x)), "rate_per_s": rate_per_s, "r2_bins": r2, "r2_raw": raw,
            "bins": {"x": bx.tolist(), "z": bz.tolist(), "I": bI.tolist(), "n": bn.tolist()},
            "G_over_Gpeak": {f"{lag_s[i]:.2f}s": float(gn[i]) for i in sel_all}, "R_bp": R[::50].tolist(),
            "C": C[: 2 * LMAX + 1: 100].tolist(), "x_range_s": [float(np.quantile(x, 0.01)), float(np.quantile(x, 0.99))]}


def validate_v2(evs: list, Y: float) -> dict:
    """Out-of-sample check of a fitted Y on pilot aggression events (no parameter is changed)."""
    z = np.concatenate([e["z"] for e in evs])
    I = np.concatenate([e["I"] for e in evs])[:, 0]
    x = np.concatenate([e["x"] for e in evs])
    g = np.isfinite(z) & np.isfinite(I) & (x > 0)
    z, I, x = z[g], I[g], x[g]
    raw = float(1 - np.mean((I - Y * z) ** 2) / np.var(I))
    edges = np.quantile(np.log(x), np.linspace(0, 1, 21))
    b = np.clip(np.searchsorted(edges, np.log(x), side="right") - 1, 0, 19)
    bz = np.array([z[b == i].mean() for i in range(20)])
    bI = np.array([I[b == i].mean() for i in range(20)])
    return {"r2_raw": raw, "r2_bins": float(1 - np.sum((bI - Y * bz) ** 2) / np.sum((bI - bI.mean()) ** 2)),
            "Y_oos_refit": float(np.sum(bz * bI) / np.sum(bz * bz)), "n_events": int(len(z)), "bins_I": bI.tolist()}
