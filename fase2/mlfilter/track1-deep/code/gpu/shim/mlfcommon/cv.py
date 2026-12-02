"""Purged day folds and the offline policy evaluator (copied from mlfcommon.cv; fee names hardcoded)."""
from __future__ import annotations

from datetime import datetime, timezone

import numpy as np

FEES = ("retail", "vip9", "lp_rebate", "zero")


def window_start_ns(token: str) -> int:
    d = datetime.strptime(token, "%Y%m%dT%HZ").replace(tzinfo=timezone.utc)
    return int(d.timestamp()) * 10**9


def abs_time(df) -> np.ndarray:
    st = {w: window_start_ns(w) for w in df["window"].unique()}
    return df["window"].map(st).to_numpy(np.int64) + df["t_ns"].to_numpy(np.int64)


def purged_day_folds(df, n_folds: int = 5, embargo_days: float = 1.0, horizon_s: float = 60.0):
    days = np.array(sorted(df["day"].unique()))
    blocks = np.array_split(days, n_folds)
    t = abs_time(df)
    t_end = t + int(horizon_s * 1e9)
    out = []
    for blk in blocks:
        te_mask = df["day"].isin(blk).to_numpy()
        lo = window_start_ns(blk[0] + "T00Z")
        hi = window_start_ns(blk[-1] + "T00Z") + 86400 * 10**9
        overlap = (t_end >= lo) & (t < hi)
        emb = (t >= hi) & (t < hi + int(embargo_days * 86400e9))
        tr_mask = ~te_mask & ~overlap & ~emb
        out.append((np.flatnonzero(tr_mask), np.flatnonzero(te_mask)))
    return out


def policy_pnl(df, size, fee: str | None = None, lockout_s: float = 1.0):
    import pandas as pd
    fees = list(FEES) if fee is None else [fee]
    size = np.asarray(size, dtype=float)
    rows = []
    d = df.assign(_size=size, _i=np.arange(len(df)))
    for (w, b), g in d.groupby(["window", "base"], sort=False):
        g = g.sort_values("t_ns")
        t = g["t_ns"].to_numpy()
        hold = g["exec_hold_s"].to_numpy()
        s = g["_size"].to_numpy()
        nets = {f: g[f"net_bp_{f}"].to_numpy() for f in fees}
        free_at = -1
        acc = off = 0
        pnl = {f: 0.0 for f in fees}
        for i in range(len(g)):
            if t[i] < free_at:
                continue
            off += 1
            if s[i] > 0 and hold[i] == hold[i]:
                acc += 1
                for f in fees:
                    v = nets[f][i]
                    pnl[f] += s[i] * (v if v == v else 0.0)
                free_at = t[i] + int(hold[i] * 1e9) + int(lockout_s * 1e9)
        rows.append({"window": w, "day": w[:8], "base": b, "offered": off, "accepted": acc,
                     **{f"pnl_{f}": v for f, v in pnl.items()}})
    return pd.DataFrame(rows)


def day_bootstrap_ci(per_window, B: int = 2000, seed: int = 20261111):
    days = per_window["day"].to_numpy()
    v = per_window.iloc[:, -1].to_numpy(dtype=float)
    ud = np.unique(days)
    idx = [np.flatnonzero(days == d) for d in ud]
    rng = np.random.default_rng(seed)
    bs = []
    for _ in range(B):
        pick = rng.integers(0, len(ud), len(ud))
        ii = np.concatenate([idx[j] for j in pick])
        bs.append(v[ii].mean())
    return float(v.mean()), float(np.percentile(bs, 2.5)), float(np.percentile(bs, 97.5))
