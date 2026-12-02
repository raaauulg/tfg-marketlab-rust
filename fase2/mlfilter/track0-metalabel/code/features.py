"""track0 design matrix, shared by training (DataFrame) and the online filter (one event): FEATURES without the
window-clock features (n_bars, t_s), plus side-signed versions of the directional features and the side."""
from __future__ import annotations

import numpy as np

from mlfcommon.events import FEATURES

DIRN = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ofi_z05", "ti1", "ti5", "ti30", "ti300", "ti900",
        "ret1", "ret10", "ret60", "ret300", "ret900", "gap03", "gap05", "gap1", "gap2", "sig")
DROP = ("n_bars", "t_s")
BASE_COLS = [f for f in FEATURES if f not in DROP]
IDX = np.array([FEATURES.index(f) for f in BASE_COLS])
DIDX = np.array([FEATURES.index(f) for f in DIRN])
NAMES = BASE_COLS + [f"s_{f}" for f in DIRN] + ["side"]


def design_row(x: np.ndarray, side: int) -> np.ndarray:
    return np.concatenate([x[IDX], x[DIDX] * side, [float(side)]])


def design(df) -> np.ndarray:
    X = df[[f"f_{f}" for f in FEATURES]].to_numpy(np.float64)
    s = df["side"].to_numpy(np.float64)[:, None]
    return np.concatenate([X[:, IDX], X[:, DIDX] * s, s], axis=1)
