"""Term-structure (v2) policy: choose the exit horizon with the largest predicted edge net of costs, abstain otherwise.

    action(x) = argmax_h  mu_h(x) - cost_h,   accept iff  max_h (mu_h(x) - cost_h) > margin
    executed as Decision(hold_s=h, exit="time", entry="market", exit_exec="market")  (or passive exit, see below)

Outcome labels per event and horizon come from the forward mid path (fwd_{h}s_bp in the dataset, signal direction).
Costs: taker both legs = 2 * taker_bp (VIP9 4.6, lp_rebate 4.6, zero 0). Per-window PnL uses the same occupation
rule as mlfcommon.cv.policy_pnl (an accepted trade occupies the base for hold + lockout).
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from .data import H_S

TAKER = {"vip9": 2.3, "lp_rebate": 2.3, "zero": 0.0, "retail": 10.0}
MAKER = {"vip9": 1.1, "lp_rebate": -0.8, "zero": 0.0, "retail": 10.0}


def choose(mu_h: np.ndarray, margin: float, fee: str = "vip9", horizons=H_S):
    """mu_h: (n, len(horizons)) predicted gross at each horizon. Returns (hold_s array, accept mask)."""
    edge = mu_h - 2.0 * TAKER[fee]
    j = np.nanargmax(np.nan_to_num(edge, nan=-99), axis=1)
    best = edge[np.arange(len(edge)), j]
    acc = np.isfinite(best) & (best > margin)
    hold = np.asarray(horizons, dtype=float)[j]
    return hold, acc


def replay(df: pd.DataFrame, hold: np.ndarray, acc: np.ndarray, fee: str, lockout_s: float = 1.0,
           horizons=H_S) -> pd.DataFrame:
    """Per-(window, base) PnL at `fee` of the horizon policy, replaying occupation. Realised gross = fwd_{h}s_bp."""
    Y = df[[f"fwd_{h}s_bp" for h in horizons]].to_numpy()
    hidx = {float(h): i for i, h in enumerate(horizons)}
    rows = []
    d = df[["window", "base", "day", "t_ns"]].copy()
    d["_h"], d["_a"], d["_i"] = hold, acc, np.arange(len(df))
    for (w, b), g in d.groupby(["window", "base"], sort=False):
        g = g.sort_values("t_ns")
        t = g["t_ns"].to_numpy()
        hh, aa, ii = g["_h"].to_numpy(), g["_a"].to_numpy(), g["_i"].to_numpy()
        free_at, n_acc, n_off, pnl, gross = -1, 0, 0, 0.0, 0.0
        for k in range(len(g)):
            if t[k] < free_at:
                continue
            n_off += 1
            if aa[k]:
                y = Y[ii[k], hidx[float(hh[k])]]
                if y == y:
                    n_acc += 1
                    gross += y
                    pnl += y - 2.0 * TAKER[fee]
                    free_at = t[k] + int(hh[k] * 1e9) + int(lockout_s * 1e9)
        rows.append({"window": w, "day": w[:8], "base": b, "offered": n_off, "accepted": n_acc,
                     "gross_bp": gross, f"pnl_{fee}": pnl})
    return pd.DataFrame(rows)


def select_margin(df_va, mu_h_va, grid, fee="vip9"):
    best = None
    table = {}
    for m in grid:
        hold, acc = choose(mu_h_va, float(m), fee)
        t = replay(df_va, hold, acc, fee)
        v, n = float(t[f"pnl_{fee}"].mean()), float(t["accepted"].mean())
        table[float(m)] = {"mean_bp": v, "acc": n}
        if best is None or v > best[1]:
            best = (float(m), v)
    return best[0], table


def summarize(t: pd.DataFrame, fee: str, B: int = 2000, seed: int = 20261111) -> dict:
    col = f"pnl_{fee}"
    days = t["day"].to_numpy()
    v = t[col].to_numpy(float)
    ud = np.unique(days)
    idx = [np.flatnonzero(days == d) for d in ud]
    rng = np.random.default_rng(seed)
    bs = [v[np.concatenate([idx[j] for j in rng.integers(0, len(ud), len(ud))])].mean() for _ in range(B)]
    return {"windows": int(len(t)), "mean_bp": float(v.mean()), "ci_lo": float(np.percentile(bs, 2.5)),
            "ci_hi": float(np.percentile(bs, 97.5)), "accepted_per_window": float(t["accepted"].mean()),
            "gross_per_window": float(t["gross_bp"].mean())}


def oracle(df: pd.DataFrame, fee: str = "vip9", horizons=H_S) -> dict:
    """Hindsight best horizon per event (upper bound of this action space; inflated by path variance)."""
    Y = df[[f"fwd_{h}s_bp" for h in horizons]].to_numpy()
    hold, acc = choose(np.nan_to_num(Y, nan=-99), 0.0, fee, horizons)
    return summarize(replay(df, hold, acc, fee), fee)
