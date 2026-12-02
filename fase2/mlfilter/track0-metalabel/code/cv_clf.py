"""track0, variant v1 with the textbook meta-label classifiers (López de Prado 2018, ch. 3): LightGBM classifier on
  (a) y_vip9 = 1[net_bp_vip9 > 0] (the realised base-rule trade), and
  (b) the triple-barrier label tb_{h}s_1sd == +1 with h = the base horizon (T3: 5 s; T4/T5: 1 s),
probability threshold p* in {0.5, 0.6, 0.7, 0.8, 0.9} (p >= 0.5 is where the ch. 10 bet size is > 0), chosen by the
mean per-window CV policy PnL at VIP9 (harness policy_pnl, online gating); abstain-all if no p* has PnL > 0.

    python code/cv_clf.py BASE [--out runs/cv]
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import lightgbm as lgb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from features import design  # noqa: E402

from mlfcommon.cv import day_bootstrap_ci, policy_pnl, purged_day_folds  # noqa: E402
from mlfcommon.data import load_events  # noqa: E402

PSTAR = (0.5, 0.6, 0.7, 0.8, 0.9)
TBH = {"T3": 5, "T4": 1, "T5": 1}
LGB = dict(n_estimators=300, learning_rate=0.05, num_leaves=31, min_child_samples=500, subsample=0.8,
           subsample_freq=1, colsample_bytree=0.8, num_threads=1, verbose=-1, random_state=20261115)
SUB = {"T3": 1, "T4": 1, "T5": 3}


def oof_proba(df, X, y, sub):
    """Out-of-fold P(y = 1) with purged day folds (0 where a training fold has < 5 positives)."""
    p = np.full(len(df), np.nan)
    for tr, te in purged_day_folds(df, n_folds=5, embargo_days=1, horizon_s=60):
        tr = tr[::sub]
        if y[tr].sum() < 5:
            p[te] = 0.0
            continue
        m = lgb.LGBMClassifier(**LGB).fit(X[tr], y[tr])
        p[te] = m.predict_proba(X[te])[:, 1]
    return p


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("base")
    ap.add_argument("--out", default="runs/cv")
    a = ap.parse_args()
    t0 = time.time()
    df = load_events(bases=[a.base])
    df = df[df["exec_gross_bp"].notna() & (df["period"] == "calibration")].reset_index(drop=True)
    X = design(df)
    labels = {"y_vip9": df["y_vip9"].to_numpy().astype(int),
              f"tb_{TBH[a.base]}s_1sd": (df[f"tb_{TBH[a.base]}s_1sd"].to_numpy() == 1).astype(int)}
    res = {"base": a.base, "labels": {}}
    for name, y in labels.items():
        p = oof_proba(df, X, y, SUB[a.base])
        grid = {}
        for ps in PSTAR:
            size = (p >= ps).astype(float)
            pw = policy_pnl(df, size, fee="vip9")
            m, lo, hi = day_bootstrap_ci(pw[["day", "pnl_vip9"]])
            grid[str(ps)] = {"mean": m, "lo": lo, "hi": hi, "accepted": float(pw["accepted"].mean())}
        best = max(grid, key=lambda k: (grid[k]["mean"], float(k)))
        res["labels"][name] = {"pos_rate": float(y.mean()), "p_quantiles": np.nanpercentile(p, [50, 99, 99.9, 100]).tolist(),
                               "frac_p_ge_0.5": float(np.mean(p >= 0.5)), "grid": grid,
                               "choice": best if grid[best]["mean"] > 0 else "abstain"}
        print(a.base, name, json.dumps(res["labels"][name]), flush=True)
    res["wall_s"] = time.time() - t0
    Path(a.out).mkdir(parents=True, exist_ok=True)
    (Path(a.out) / f"{a.base}_clf_vip9.json").write_text(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
