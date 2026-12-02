"""T6 training (calibration period only): HistGradientBoostingRegressor on the shared feature vector, target = forward
mid return over H seconds (bp), samples every second. Thresholds q99 / q999 = quantiles of |yhat| on the training set.
Deterministic (fixed random_state); the artifact records the training windows and its own sha256 is pinned in the
strategy params."""
from __future__ import annotations

import hashlib
import pickle
from pathlib import Path

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor

from ..features import VECTOR


def dataset(ex: list, H_s: int):
    """Training set (features at t, forward mid return in bp over H_s seconds) pooled over windows."""
    Xs, ys = [], []
    for e in ex:
        X, aux = e["X"], e["aux"]
        t = e["t"]
        if len(t) <= H_s + 1:
            continue
        mid = aux[:, 2]
        # samples are 1 s apart on the valid steps; require exact spacing for the target
        idx = np.searchsorted(t, t + int(H_s * 1e9))
        ok = (idx < len(t))
        idx = np.clip(idx, 0, len(t) - 1)
        ok &= (t[idx] == t + int(H_s * 1e9))
        y = 1e4 * (mid[idx] - mid) / mid
        Xs.append(X[ok])
        ys.append(y[ok])
    return np.concatenate(Xs), np.concatenate(ys)


def train(ex: list, H_s: int, out: Path, windows: list) -> dict:
    """Fit the T6 model on calibration windows, pickle the artifact at `out`; returns its path, sha256, thresholds and sample count."""
    X, y = dataset(ex, H_s)
    g = np.isfinite(y)
    X, y = X[g], y[g]
    m = HistGradientBoostingRegressor(max_iter=200, learning_rate=0.05, max_leaf_nodes=31, min_samples_leaf=200,
                                      l2_regularization=1.0, random_state=0, early_stopping=False)
    m.fit(X, y)
    yh = m.predict(X)
    thr = {"q99": float(np.quantile(np.abs(yh), 0.99)), "q999": float(np.quantile(np.abs(yh), 0.999))}
    corr = float(np.corrcoef(yh, y)[0, 1])
    art = {"model": m, "features": list(VECTOR), "H_s": H_s, "thresholds": thr, "train_windows": windows,
           "n_samples": int(len(y)), "in_sample_corr": corr}
    b = pickle.dumps(art, protocol=5)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(b)
    return {"path": str(out), "sha256": hashlib.sha256(b).hexdigest(), "H_s": H_s, "thresholds": thr,
            "n_samples": int(len(y)), "in_sample_corr": corr}
