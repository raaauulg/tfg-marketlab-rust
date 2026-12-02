"""Development data for the deep filter: events + 100 ms context bars, side-canonicalised, with purged folds.

Everything that is estimated (normalisation statistics) is estimated on the training indices passed in; nothing
here looks at a test fold. Only development windows (<= 2026-10-15) are readable through mlfcommon.data.

Canonical form ("buy" frame): for side = -1 the signed quantities change sign and bid/ask (buy/sell) swap, so the
model always predicts the gross return of a canonical buy. The same transform is applied online (filter_deep.py).
"""
from __future__ import annotations

from pathlib import Path

import numpy as np

import mlfcommon.data as MD
from mlfcommon.events import FEATURES

FEE_RT = {"vip9": 4.6, "retail": 20.0, "lp_rebate": 4.6, "zero": 0.0}      # taker round trip, bp
H_S = (1, 5, 10, 30, 60)                                                    # alpha term structure horizons (s)
H_COLS = tuple(f"fwd_{h}s_bp" for h in H_S)
BAR_S = 0.1

# ---- tabular features --------------------------------------------------------------------------------------------
SIGNED = {"imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60", "ret300",
          "gap03", "gap1", "sig", "ofi_z05", "ti1", "ti900", "ret900", "gap05", "gap2"}
SWAP = {"aq_rel": "bq_rel", "bq_rel": "aq_rel", "depth5_bid": "depth5_ask", "depth5_ask": "depth5_bid"}
LOG1P = {"depth5_bid", "depth5_ask", "aq_rel", "bq_rel"}
F_IDX = {f: i for i, f in enumerate(FEATURES)}
N_TAB = len(FEATURES)

# ---- context channels (same order as mlfcommon.data.CTX_CHANNELS) ------------------------------------------------
CTX = ("ret_bp", "spread", "log_bq", "log_aq", "imb1", "imb5", "log_buy", "log_sell", "n_trades", "perp_gap_bp", "perp_n")
CTX_SIGNED = np.array([c in ("ret_bp", "imb1", "imb5", "perp_gap_bp") for c in CTX])
CTX_SWAP = [(CTX.index("log_bq"), CTX.index("log_aq")), (CTX.index("log_buy"), CTX.index("log_sell"))]
N_CTX = len(CTX)


def tab_canonical(X: np.ndarray, side: np.ndarray) -> np.ndarray:
    """FEATURES (n, 31) -> canonical buy frame (n, 31) float32, raw scale (no standardisation yet)."""
    X = np.array(X, dtype=np.float64, copy=True)
    neg = side < 0
    for f in SIGNED:
        X[neg, F_IDX[f]] *= -1.0
    for a, b in (("aq_rel", "bq_rel"), ("depth5_bid", "depth5_ask")):
        ia, ib = F_IDX[a], F_IDX[b]
        tmp = X[neg, ia].copy()
        X[neg, ia] = X[neg, ib]
        X[neg, ib] = tmp
    for f in LOG1P:
        i = F_IDX[f]
        X[:, i] = np.log1p(np.maximum(X[:, i], 0.0))
    return X.astype(np.float32)


class RobustScaler:
    """Median / IQR scaling fitted on training rows only; NaN -> 0 after scaling; clipped to +-clip."""

    def __init__(self, clip: float = 10.0):
        self.clip = clip
        self.med = None
        self.scale = None

    def fit(self, X: np.ndarray):
        med = np.nanmedian(X, axis=0)
        q1, q3 = np.nanpercentile(X, [25, 75], axis=0)
        iqr = q3 - q1
        sd = np.nanstd(X, axis=0)
        scale = np.where(iqr > 1e-9, iqr / 1.349, np.where(sd > 1e-9, sd, 1.0))
        self.med = np.nan_to_num(med).astype(np.float32)
        self.scale = np.nan_to_num(scale, nan=1.0).astype(np.float32)
        return self

    def transform(self, X: np.ndarray) -> np.ndarray:
        Z = (X - self.med) / self.scale
        Z = np.nan_to_num(Z, nan=0.0, posinf=0.0, neginf=0.0)
        return np.clip(Z, -self.clip, self.clip).astype(np.float32)

    def state(self) -> dict:
        return {"med": self.med.tolist(), "scale": self.scale.tolist(), "clip": self.clip}


# ---- context bars -------------------------------------------------------------------------------------------------
class BarStore:
    """Per-window arrays prepared once so that a batch of contexts is a fancy-index gather.

    Channels are stored as in mlfcommon.data.ctx_matrix except the two that are relative to the decision bar
    (ret_bp, perp_gap_bp), which are formed at gather time: ret = 1e4 log(mid / mid_k), gap = gap_raw - gap_raw_k."""

    def __init__(self):
        self.win: dict = {}

    def load(self, windows):
        for w in windows:
            if w in self.win:
                continue
            b = MD.bars(w)
            mid = b["mid"].astype(np.float64)
            perp = b["perp_last"].astype(np.float64)
            with np.errstate(invalid="ignore", divide="ignore"):
                gap = (1e4 * (perp / mid - 1.0)).astype(np.float32)
            F = np.stack([b["spread"], np.log1p(b["bid_qty"]), np.log1p(b["ask_qty"]), b["imb1"], b["imb5"],
                          np.log1p(b["buy_vol"]), np.log1p(b["sell_vol"]), b["n_trades"], b["perp_n"]], axis=1)
            self.win[w] = {"mid": mid, "gap": gap, "F": np.nan_to_num(F.astype(np.float32)), "n": len(mid)}
        return self

    def gather(self, windows: np.ndarray, bar_k: np.ndarray, side: np.ndarray, n_bars: int) -> np.ndarray:
        """(B, n_bars, 11) float32 canonical context for a batch of events (NaN-padded positions -> 0)."""
        B = len(bar_k)
        out = np.zeros((B, n_bars, N_CTX), np.float32)
        offs = np.arange(-n_bars + 1, 1)
        # group by window to gather from each store once
        order = np.argsort(windows, kind="stable")
        ws = windows[order]
        bounds = np.flatnonzero(np.r_[True, ws[1:] != ws[:-1], True])
        for a, b in zip(bounds[:-1], bounds[1:]):
            rows = order[a:b]
            st = self.win[ws[a]]
            k = bar_k[rows].astype(np.int64)
            idx = k[:, None] + offs[None, :]
            valid = idx >= 0
            idx = np.clip(idx, 0, st["n"] - 1)
            mid = st["mid"][idx]
            m0 = st["mid"][k][:, None]
            with np.errstate(invalid="ignore", divide="ignore"):
                ret = (1e4 * np.log(mid / m0)).astype(np.float32)
            gap = st["gap"][idx] - st["gap"][k][:, None]
            F = st["F"][idx]                                   # (b, n, 9)
            M = np.concatenate([ret[..., None], F[..., :8], gap[..., None], F[..., 8:9]], axis=2)
            M = np.nan_to_num(M, nan=0.0, posinf=0.0, neginf=0.0)
            M[~valid] = 0.0
            out[rows] = M
        return canonical_ctx(out, side)


def canonical_ctx(M: np.ndarray, side: np.ndarray) -> np.ndarray:
    neg = side < 0
    if neg.any():
        Mn = M[neg]
        Mn[:, :, CTX_SIGNED] *= -1.0
        for i, j in CTX_SWAP:
            tmp = Mn[:, :, i].copy()
            Mn[:, :, i] = Mn[:, :, j]
            Mn[:, :, j] = tmp
        M[neg] = Mn
    return M


# ---- dataset ------------------------------------------------------------------------------------------------------
LABEL_COLS = ["exec_gross_bp", "exec_hold_s", "exec_exit", "y_vip9", "y_gross", "avail_unfiltered",
              "net_bp_vip9", "net_bp_retail", "net_bp_lp_rebate", "net_bp_zero"] + list(H_COLS)
ID_COLS = ["window", "day", "period", "seed", "base", "eid", "t_ns", "bar_k", "side"]


def load(bases=("T5",), periods=None, path: Path | None = None):
    """Events dataframe of the development set for the given bases (all periods by default)."""
    cols = ID_COLS + [f"f_{f}" for f in FEATURES] + LABEL_COLS
    df = MD.load_events(path, bases=list(bases), periods=list(periods) if periods else None, columns=cols)
    df = df.sort_values(["window", "base", "t_ns"]).reset_index(drop=True)
    return df


def arrays(df):
    X = df[[f"f_{f}" for f in FEATURES]].to_numpy(np.float64)
    side = df["side"].to_numpy(np.int8)
    return {"Xtab": tab_canonical(X, side), "side": side, "window": df["window"].to_numpy(),
            "bar_k": df["bar_k"].to_numpy(np.int64), "gross": df["exec_gross_bp"].to_numpy(np.float64),
            "y": df["y_vip9"].to_numpy(np.float32), "hold": df["exec_hold_s"].to_numpy(np.float64),
            "Yh": df[list(H_COLS)].to_numpy(np.float32)}


def inner_split(df, train_idx: np.ndarray, frac_days: float = 0.25):
    """Time-ordered inner split of a training index set: the last `frac_days` of its days are inner validation."""
    days = df["day"].to_numpy()[train_idx]
    ud = np.array(sorted(np.unique(days)))
    n_val = max(1, int(round(frac_days * len(ud))))
    val_days = set(ud[-n_val:])
    m = np.array([d in val_days for d in days])
    return train_idx[~m], train_idx[m]
