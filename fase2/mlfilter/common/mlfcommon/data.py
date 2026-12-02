"""Loading the development dataset and building context matrices (identical offline and online).

    df = load_events(bases=["T5"], periods=["calibration"])
    ctx = context(window, bar_k, seconds=30)            # dict of arrays (offline, from data/dev/bars)
    M = ctx_matrix(ctx)                                 # (n_bars, len(CTX_CHANNELS)) float32, normalised
    M = ctx_matrix(ev.context(30))                      # the same function inside a filter (online)
"""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

import numpy as np

from .events import CTX_F32, CTX_F64

ROOT = Path(__file__).resolve().parents[1]
DEV = ROOT / "data" / "dev"

CTX_CHANNELS = ("ret_bp", "spread", "log_bq", "log_aq", "imb1", "imb5", "log_buy", "log_sell", "n_trades",
                "perp_gap_bp", "perp_n")


def load_events(path: Path | None = None, bases=None, periods=None, columns=None):
    """Development events parquet (default data/dev/events.parquet) as a DataFrame, optionally filtered by base/period."""
    import pandas as pd
    df = pd.read_parquet(path or DEV / "events.parquet", columns=columns)
    if bases is not None:
        df = df[df["base"].isin(list(bases))]
    if periods is not None:
        df = df[df["period"].isin(list(periods))]
    return df.reset_index(drop=True)


@lru_cache(maxsize=8)
def bars(window: str) -> dict:
    """100 ms context bars of a development window (cached): dict of arrays, one per CTX_F64 + CTX_F32 channel."""
    if window[:8] > "20261015":
        raise PermissionError("development bars only (<= 2026-10-15)")
    z = np.load(DEV / "bars" / f"{window}.npz")
    return {k: z[k] for k in z.files}


def context(window: str, bar_k: int, seconds: float = 30.0) -> dict:
    """Same output as SignalEvent.context(seconds) online: the last n bars ending at bar_k (NaN-padded)."""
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
    """Normalised context matrix (n_bars x CTX_CHANNELS): mid log return vs the decision bar (bp), spread (ticks),
    log1p queue sizes and flows, imbalances, perp - spot gap (bp) vs the decision bar. NaN -> 0."""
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


def context_tensor(df, seconds: float = 30.0) -> np.ndarray:
    """(n_events, n_bars, channels) float32 for a dataframe of events (offline training of sequence models)."""
    n = int(round(seconds * 10))
    out = np.zeros((len(df), n, len(CTX_CHANNELS)), np.float32)
    for i, (w, k) in enumerate(zip(df["window"].to_numpy(), df["bar_k"].to_numpy())):
        out[i] = ctx_matrix(context(w, int(k), seconds))
    return out


def forward_path(window: str, bar_k: int, seconds: float = 60.0, side: int = 1) -> np.ndarray:
    """LABELS ONLY (future): mid return path after the decision bar, in bp in the trade's direction, at 100 ms:
    out[j] = side * (mid[bar_k + 1 + j] / mid[bar_k] - 1) * 1e4, j = 0..n-1 (NaN past the window end). Use it to
    label/evaluate exit rules offline; never as an input feature."""
    mid = bars(window)["mid"].astype(np.float64)
    n = int(round(seconds * 10))
    k = int(bar_k)
    seg = mid[k + 1:k + 1 + n]
    out = np.full(n, np.nan)
    out[:len(seg)] = side * (seg / mid[k] - 1.0) * 1e4
    return out


def forward_tensor(df, seconds: float = 60.0) -> np.ndarray:
    """(n_events, n_bars) float32 forward paths (`forward_path`) for a dataframe of events."""
    n = int(round(seconds * 10))
    out = np.full((len(df), n), np.nan, np.float32)
    for i, (w, k, s) in enumerate(zip(df["window"].to_numpy(), df["bar_k"].to_numpy(), df["side"].to_numpy())):
        out[i] = forward_path(w, int(k), seconds, int(s))
    return out


def dev_tape(window: str):
    """The real tape of a DEVELOPMENT window (for mlfcommon.passive.sim_passive on custom exit/entry times)."""
    from xover.campaign import study as XS
    from xover.tape.tape import MarketTape
    if window[:8] > "20261015":
        raise PermissionError("development tapes only (<= 2026-10-15)")
    return MarketTape.load(XS.TAPES / f"{window}.npz")
