"""Offline labels of the track0 action menu (per event: net bp at every fee table and base occupancy).

Menu (interface v2, mlfcommon.actions):
  "base"          market entry, base exit rule (the v1 meta-labelling action): exec_gross_bp, both legs taker;
  "m_H{h}"        market entry, exit after h s at market ("time" rule): mid path from the decision bar;
  "p{tau}_H{h}"   passive entry joining the touch with TTL tau (dropped if not fully filled), exit h s after the fill
                  at market: mid path from the fill bar; R2 fill times from the dataset (pe_R2_full_s);
  "pp{tau}_H{h}"  same entry, passive exit joining the opposite touch h s after the fill, TTL 1 s, then market:
                  exit fill simulated on the development tape (mlfcommon.passive, R2 rule).
Costs per leg from xover's fee tables (taker 2.3 / maker 1.1 bp at VIP9). Spread (1 tick = 0.001 bp) ignored.
"""
from __future__ import annotations

import math

import numpy as np

from mlfcommon.data import bars
from xover.campaign import study as XS

FEES = XS.fees(XS.load(frozen=None))
HOLDS = (1, 5, 30)
TAUS = (1, 5)


EXIT_TTL = 1.0


def menu():
    """Names of the actions, in column order: base, m_H*, p{tau}_H*, pp{tau}_H*."""
    return (["base"] + [f"m_H{h}" for h in HOLDS] + [f"p{t}_H{h}" for t in TAUS for h in HOLDS]
            + [f"pp{t}_H{h}" for t in TAUS for h in HOLDS])


def _parse(a):
    """-> (entry, tau, h, exit)"""
    if a == "base":
        return "market", None, None, "base"
    if a.startswith("m_H"):
        return "market", None, int(a[3:]), "market"
    pp = a.startswith("pp")
    tau, h = a[2 if pp else 1:].split("_H")
    return "passive", int(tau), int(h), ("passive" if pp else "market")


def labels(df, rule: str = "R2"):
    """-> gross (n, A), occ_s (n, A), maker_in (A,) for the events of df (any bases/windows)."""
    acts = menu()
    n = len(df)
    G = np.full((n, len(acts)), np.nan)
    O = np.full((n, len(acts)), np.nan)
    G[:, 0] = df["exec_gross_bp"].to_numpy()
    O[:, 0] = df["exec_hold_s"].to_numpy()
    pe = df[f"pe_{rule}_full_s"].to_numpy()
    side = df["side"].to_numpy().astype(float)
    k_all = df["bar_k"].to_numpy().astype(np.int64)
    win = df["window"].to_numpy()
    XM = np.zeros((n, len(acts)), bool)               # exit leg filled as maker
    for w in np.unique(win):
        ii = np.flatnonzero(win == w)
        mid = bars(w)["mid"].astype(np.float64)
        nb = len(mid)
        k = k_all[ii]
        ti = None
        for j, a in enumerate(acts[1:], start=1):
            entry, tau, h, ex = _parse(a)
            if entry == "market":
                k0 = k
                ok = np.ones(len(ii), bool)
                occ = np.full(len(ii), float(h))
            else:
                f = pe[ii]
                ok = f <= tau
                k0 = k + np.ceil(np.nan_to_num(f, nan=0.0) * 10).astype(np.int64)
                occ = np.where(ok, np.nan_to_num(f, nan=0.0) + h, float(tau))
            k1 = k0 + 10 * h
            g = np.zeros(len(ii))                       # unfilled passive entry: no trade, 0 bp
            if ex == "passive":
                if ti is None:
                    from mlfcommon.data import dev_tape
                    from mlfcommon.passive import TapeIndex
                    ti = TapeIndex(dev_tape(w))
                from mlfcommon.passive import sim_passive
                for q in np.flatnonzero(ok):
                    kx = int(k1[q])
                    if kx + 10 >= nb or kx >= ti.n:
                        g[q] = np.nan
                        continue
                    s = int(side[ii[q]])
                    px = ti.touch(kx, -s)
                    full = sim_passive(ti, kx * 100_000_000, -s, px, 10_000, EXIT_TTL, rule)[0] if px else np.nan
                    if full == full:
                        XM[ii[q], j] = True
                        g[q] = s * (mid[kx] / mid[k0[q]] - 1.0) * 1e4
                        occ[q] += full
                    else:
                        g[q] = s * (mid[kx + 10] / mid[k0[q]] - 1.0) * 1e4
                        occ[q] += EXIT_TTL
            else:
                valid = ok & (k1 < nb)
                g[valid] = side[ii][valid] * (mid[k1[valid]] / mid[k0[valid]] - 1.0) * 1e4
                g[ok & ~(k1 < nb)] = np.nan
            G[ii, j] = g
            O[ii, j] = occ
    filled = np.ones_like(G, dtype=bool)
    for j, a in enumerate(acts):
        entry, tau, h, ex = _parse(a)
        if entry == "passive":
            filled[:, j] = pe <= tau
    return acts, G, O, filled, XM


def net(acts, G, filled, XM, fee: str):
    """Net bp per (event, action) at fee table `fee`: gross minus per-leg fees (maker for passive entries and filled
    passive exits, taker otherwise); an unfilled passive entry is 0."""
    fs = FEES[fee]
    N = np.empty_like(G)
    for j, a in enumerate(acts):
        c_in = fs["maker_bp"] if a.startswith("p") else fs["taker_bp"]
        c_out = np.where(XM[:, j], fs["maker_bp"], fs["taker_bp"])
        N[:, j] = np.where(filled[:, j], G[:, j] - c_in - c_out, 0.0)
    return N


def policy_eval(df, choice, N, O, lockout_s: float = 1.0):
    """Sequential online gating per (window, base). choice[i] = action index or -1 (abstain).
    An abstention costs lockout_s; an action occupies the base O[i, a] + lockout_s. Returns per-window DataFrame."""
    import pandas as pd
    rows = []
    t_all = df["t_ns"].to_numpy()
    for (w, b), g in df.groupby(["window", "base"], sort=False):
        ii = g.index.to_numpy()
        ii = ii[np.argsort(t_all[ii], kind="stable")]
        free = -1
        pnl = 0.0
        acc = off = 0
        for i in ii:
            t = t_all[i]
            if t < free:
                continue
            off += 1
            a = choice[i]
            if a < 0:
                continue
            o = O[i, a]
            v = N[i, a]
            if o != o:
                continue
            acc += 1
            pnl += v if v == v else 0.0
            free = t + int((o + lockout_s) * 1e9)
        rows.append({"window": w, "day": w[:8], "base": b, "offered": off, "accepted": acc, "pnl": pnl})
    return pd.DataFrame(rows)
