"""Filter features: the 31 harness features (`mlfcommon.events.FEATURES`), derived regime features computed from the
100 ms context bars (31 s), and versions aligned with the signal direction (`d_*` = side * feature).

The same function (`derived`) is used offline (bars from `mlfcommon.data.context`) and online
(`SignalEvent.context`), so the value is identical in development and in R1/R2/R3. Convention: NaN when there is
not enough history; a predicate on NaN is false. `ALL` fixes the column order of the feature matrix and of rule
artifacts.
"""
from __future__ import annotations

import math

import numpy as np

from mlfcommon.events import FEATURES

CTX_S = 31.0                 # context seconds requested (300 bars = 30 s, plus 10 bars of lag for 1 s returns)
N_BARS = int(round(CTX_S * 10))

DERIVED = ("rv30", "rv5", "vol_ratio", "range30", "mid_chg30", "trades30", "lots30", "perp_n30", "basis_bp",
           "spread_mean30", "spread_frac1", "imb_streak", "ofi_streak", "q_cons_rel", "q_same_rel",
           "depth_cons", "depth_same", "last_s", "last_dir_s", "q_same_lots", "q_opp_lots")
# directional FEATURES columns aligned with the signal side (d_* = side * feature)
DIRECTIONAL = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ofi_z05", "ti1", "ti5", "ti30", "ti300", "ti900",
               "ret1", "ret10", "ret60", "ret300", "ret900", "gap03", "gap05", "gap1", "gap2", "sig")
ALIGNED = tuple("d_" + f for f in DIRECTIONAL) + ("d_basis",)
# columns excluded from the grammar (session time, not a mechanism)
EXCLUDE = ("t_s", "n_bars")

ALL = tuple(f for f in FEATURES if f not in EXCLUDE) + DERIVED + ALIGNED
FI = {f: i for i, f in enumerate(FEATURES)}


def _streak(cond: np.ndarray) -> int:
    """Number of consecutive bars with cond true ending at the last bar."""
    n = 0
    for j in range(len(cond) - 1, -1, -1):
        if cond[j]:
            n += 1
        else:
            break
    return n


def derived(ctx: dict, side: int, x: np.ndarray, last_s: float, last_dir_s: float, q_same: float = math.nan,
            q_opp: float = math.nan) -> np.ndarray:
    """ctx: dict of arrays (CTX_F64 + CTX_F32) of N_BARS bars ending at the decision bar (NaN-padded at the start
    if history is missing). x: FEATURES of the event. last_s / last_dir_s: seconds since the previous event (any
    direction / same direction) of the base itself within the session (filter state; NaN if none).
    q_same / q_opp: touch queue sizes in lots (own side / opposite side). Returns the DERIVED vector (float64);
    returns in bp, volumes in lots, durations in s."""
    mid = np.asarray(ctx["mid"], dtype=np.float64)
    if len(mid) < N_BARS:                       # defensive padding (the harness already pads with NaN)
        pad = N_BARS - len(mid)
        ctx = {k: np.concatenate([np.full(pad, np.nan, dtype=np.asarray(v).dtype), np.asarray(v)])
               for k, v in ctx.items()}
        mid = np.asarray(ctx["mid"], dtype=np.float64)
    m30 = mid[-300:]
    m0 = mid[-1]
    out = np.full(len(DERIVED), np.nan)
    with np.errstate(invalid="ignore", divide="ignore"):
        r1 = 1e4 * np.log(mid[10:] / mid[:-10])                 # 1 s returns over the last 300 bars
        g = np.isfinite(r1)
        if g.sum() >= 30:
            out[0] = float(np.std(r1[g]))
        r5 = r1[-50:]
        g5 = np.isfinite(r5)
        if g5.sum() >= 10:
            out[1] = float(np.std(r5[g5]))
        vol = float(x[FI["vol"]])
        out[2] = out[0] / vol if (vol == vol and vol > 0 and out[0] == out[0]) else np.nan
        if np.isfinite(m30).sum() >= 30 and m0 == m0:
            out[3] = 1e4 * (np.nanmax(m30) - np.nanmin(m30)) / m0
            d = np.diff(m30)
            out[4] = float(np.sum(d[np.isfinite(d)] != 0))
        nt = np.asarray(ctx["n_trades"], dtype=np.float64)[-300:]
        bv = np.asarray(ctx["buy_vol"], dtype=np.float64)[-300:]
        sv = np.asarray(ctx["sell_vol"], dtype=np.float64)[-300:]
        if np.isfinite(nt).all():
            out[5] = float(nt.sum())
            out[6] = float(bv.sum() + sv.sum())
            out[7] = float(np.asarray(ctx["perp_n"], dtype=np.float64)[-300:].sum())
        pl = float(ctx["perp_last"][-1])
        out[8] = 1e4 * (pl / m0 - 1.0) if (pl == pl and m0 == m0 and m0 > 0) else np.nan
        sp = np.asarray(ctx["spread"], dtype=np.float64)[-300:]
        if np.isfinite(sp).all():
            out[9] = float(sp.mean())
            out[10] = float(np.mean(sp == 1))
        imb = np.asarray(ctx["imb1"], dtype=np.float64)[-300:]
        out[11] = float(_streak(side * imb > 0.5))
        # per-bar OFI (Cont-Kukanov-Stoikov) rebuilt from mid/spread/queues of consecutive bars
        b = mid - np.asarray(ctx["spread"], dtype=np.float64) / 2.0
        a = mid + np.asarray(ctx["spread"], dtype=np.float64) / 2.0
        bq = np.asarray(ctx["bid_qty"], dtype=np.float64)
        aq = np.asarray(ctx["ask_qty"], dtype=np.float64)
        e = (bq[1:] * (b[1:] >= b[:-1]) - bq[:-1] * (b[1:] <= b[:-1])
             - aq[1:] * (a[1:] <= a[:-1]) + aq[:-1] * (a[1:] >= a[:-1]))
        e = np.where(np.isfinite(e), e, 0.0)
        out[12] = float(_streak(np.sign(e[-300:]) == side))
        aq_rel, bq_rel = float(x[FI["aq_rel"]]), float(x[FI["bq_rel"]])
        d5b, d5a = float(x[FI["depth5_bid"]]), float(x[FI["depth5_ask"]])
        if side > 0:
            out[13], out[14], out[15], out[16] = aq_rel, bq_rel, d5a, d5b
        else:
            out[13], out[14], out[15], out[16] = bq_rel, aq_rel, d5b, d5a
        out[17] = last_s
        out[18] = last_dir_s
        out[19] = q_same
        out[20] = q_opp
    return out


def aligned(x: np.ndarray, der: np.ndarray, side: int) -> np.ndarray:
    """Direction-aligned features (ALIGNED order): side * DIRECTIONAL columns and side * basis_bp."""
    v = [side * float(x[FI[f]]) for f in DIRECTIONAL]
    v.append(side * float(der[DERIVED.index("basis_bp")]))
    return np.asarray(v, dtype=np.float64)


def full_vector(x: np.ndarray, der: np.ndarray, side: int) -> np.ndarray:
    """Full vector in the order of ALL (what a rule evaluates)."""
    base = [float(x[FI[f]]) for f in FEATURES if f not in EXCLUDE]
    return np.concatenate([np.asarray(base), der, aligned(x, der, side)])


def touch_queues(book, side: int) -> tuple:
    """(own queue, opposite queue) in lots from the decision book (bid/ask according to the side)."""
    bq, aq = float(book.bid_qty or 0), float(book.ask_qty or 0)
    return (bq, aq) if side > 0 else (aq, bq)


class SessionState:
    """Filter state within a session: time of the last event (any direction and per direction).
    In development it is rebuilt with the same rule over the recorded event stream."""

    def __init__(self):
        self.last_t = None
        self.last_dir_t = {1: None, -1: None}

    def before(self, t_ns: int, side: int) -> tuple:
        ls = (t_ns - self.last_t) / 1e9 if self.last_t is not None else math.nan
        ld = (t_ns - self.last_dir_t[side]) / 1e9 if self.last_dir_t[side] is not None else math.nan
        return ls, ld

    def after(self, t_ns: int, side: int):
        self.last_t = t_ns
        self.last_dir_t[side] = t_ns
