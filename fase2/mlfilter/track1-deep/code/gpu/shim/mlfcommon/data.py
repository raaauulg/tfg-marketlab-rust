"""Development data access for GPU jobs: events.parquet + bars (per-window npz if present, else the long-format
bars.parquet of the common export, one row group per window). Same functions and outputs as mlfcommon.data.

Set the data directory with the environment variable MLF_DATA_DIR (or by assigning DEV before use). Without it, the
default is `<MLFILTER_ROOT>/common/data/dev` (MLFILTER_ROOT defaults to `fase2/mlfilter` of this repository).
Only development windows (<= 2026-10-15) are readable."""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

import numpy as np

from .events import CTX_F32, CTX_F64

_MLF_ROOT = Path(os.environ.get("MLFILTER_ROOT", Path(__file__).resolve().parents[5]))
DEV = Path(os.environ.get("MLF_DATA_DIR", _MLF_ROOT / "common" / "data" / "dev"))
DEV_END = "20261015"

CTX_CHANNELS = ("ret_bp", "spread", "log_bq", "log_aq", "imb1", "imb5", "log_buy", "log_sell", "n_trades",
                "perp_gap_bp", "perp_n")


def load_events(path: Path | None = None, bases=None, periods=None, columns=None):
    import pandas as pd
    df = pd.read_parquet(path or DEV / "events.parquet", columns=columns)
    if bases is not None:
        df = df[df["base"].isin(list(bases))]
    if periods is not None:
        df = df[df["period"].isin(list(periods))]
    return df.reset_index(drop=True)


def _from_long(window: str) -> dict:
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    t = pq.read_table(DEV / "bars.parquet", filters=[("window", "==", window)])
    t = t.sort_by("bar_k")
    k = t["bar_k"].to_numpy()
    n = int(k.max()) + 1
    assert len(k) == n and (k == np.arange(n)).all(), f"{window}: bars not contiguous"
    out = {}
    for c in CTX_F64:
        out[c] = t[c].to_numpy(zero_copy_only=False).astype(np.float64)
    for c in CTX_F32:
        out[c] = t[c].to_numpy(zero_copy_only=False).astype(np.float32)
    return out


@lru_cache(maxsize=8)
def bars(window: str) -> dict:
    if window[:8] > DEV_END:
        raise PermissionError("development bars only (<= 2026-10-15)")
    npz = DEV / "bars" / f"{window}.npz"
    if npz.exists():
        z = np.load(npz)
        return {k: z[k] for k in z.files}
    cache = Path(os.environ.get("MLF_BARS_CACHE", str(DEV / "bars_cache")))
    cp = cache / f"{window}.npz"
    if cp.exists():
        z = np.load(cp)
        return {k: z[k] for k in z.files}
    b = _from_long(window)
    try:
        cache.mkdir(parents=True, exist_ok=True)
        np.savez(cp, **b)
    except OSError:
        pass
    return b


def context(window: str, bar_k: int, seconds: float = 30.0) -> dict:
    b = bars(window)
    n = int(round(seconds * 10))
    e = int(bar_k) + 1
    s = e - n
    out = {}
    for c in CTX_F64 + CTX_F32:
        a = b[c][max(0, s):e]
        if s < 0:
            a = np.concatenate([np.full(-s, np.nan, a.dtype), a])
        out[c] = a
    return out


def ctx_matrix(ctx: dict) -> np.ndarray:
    mid = ctx["mid"].astype(np.float64)
    m0 = mid[-1] if mid[-1] == mid[-1] else np.nan
    perp = ctx["perp_last"].astype(np.float64)
    with np.errstate(invalid="ignore", divide="ignore"):
        ret = 1e4 * np.log(mid / m0)
        gap = 1e4 * (perp / mid - 1.0)
        gap = gap - (gap[-1] if gap[-1] == gap[-1] else 0.0)
    M = np.stack([ret, ctx["spread"], np.log1p(ctx["bid_qty"]), np.log1p(ctx["ask_qty"]), ctx["imb1"], ctx["imb5"],
                  np.log1p(ctx["buy_vol"]), np.log1p(ctx["sell_vol"]), ctx["n_trades"], gap, ctx["perp_n"]], axis=1)
    return np.nan_to_num(M.astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
