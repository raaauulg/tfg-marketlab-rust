"""Decision rules and offline evaluation of a filter policy on labelled events.

The economic object is the per-window PnL of the gated base in bp of its clip notional (study-1 units), computed
by mlfcommon.cv.policy_pnl, which replays the online occupation rule (an accepted event occupies the base until its
virtual exit + lockout). Everything here is per base.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from mlfcommon.cv import day_bootstrap_ci, policy_pnl

from .data import FEE_RT


def size_threshold(mu: np.ndarray, margin: float, fee_rt: float = FEE_RT["vip9"]) -> np.ndarray:
    return (mu - fee_rt - margin > 0).astype(float)


def size_kelly(mu, sigma, margin, k, size_max, fee_rt=FEE_RT["vip9"]):
    edge = mu - fee_rt - margin
    s = np.clip(k * edge / (sigma ** 2 + 1e-6), 0.0, size_max)
    return np.where(edge > 0, s, 0.0)


def per_window(df_sub, size, fee: str = "vip9") -> pd.DataFrame:
    """policy_pnl on a subset dataframe (one base) -> per-window rows with pnl, offered, accepted."""
    t = policy_pnl(df_sub, size, fee=None)
    return t


def summarize(t: pd.DataFrame, fee: str = "vip9", B: int = 2000) -> dict:
    col = f"pnl_{fee}"
    pw = t[["day", col]]
    mean, lo, hi = day_bootstrap_ci(pw, B=B)
    return {"windows": int(len(t)), "mean_bp": float(mean), "ci_lo": float(lo), "ci_hi": float(hi),
            "accepted_per_window": float(t["accepted"].mean()), "offered_per_window": float(t["offered"].mean()),
            "pnl_zero_bp": float(t["pnl_zero"].mean()), "pnl_retail_bp": float(t["pnl_retail"].mean())}


def choose_margin(df_sub, mu, grid, fee_rt=FEE_RT["vip9"], fee="vip9", min_accept: int = 0) -> tuple[float, dict]:
    """Margin maximising mean per-window PnL on the given (inner-validation) events."""
    best, table = None, {}
    for m in grid:
        s = size_threshold(mu, m, fee_rt)
        t = policy_pnl(df_sub, s, fee=fee)
        v = float(t[f"pnl_{fee}"].mean())
        n = float(t["accepted"].mean())
        table[float(m)] = {"mean_bp": v, "accepted_per_window": n}
        if n * len(t) < min_accept:
            continue
        if best is None or v > best[1]:
            best = (float(m), v)
    if best is None:
        best = (float(grid[-1]), float("nan"))
    return best[0], table


def references(df_sub) -> dict:
    """Accept-all (= unfiltered base), reject-all (0) and oracle (perfect foresight on net_bp_vip9 > 0)."""
    n = len(df_sub)
    out = {}
    out["accept_all"] = summarize(policy_pnl(df_sub, np.ones(n)))
    oracle = (df_sub["net_bp_vip9"].to_numpy() > 0).astype(float)
    out["oracle"] = summarize(policy_pnl(df_sub, oracle))
    out["reject_all"] = {"mean_bp": 0.0}
    return out
