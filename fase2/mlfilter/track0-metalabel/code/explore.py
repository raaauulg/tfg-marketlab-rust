"""track0 exploration: is there a predictable tail of exec_gross_bp above the VIP9 round-trip cost (4.6 bp)?

Out-of-fold LightGBM (Huber loss, 1 thread) with purged day-block CV inside the calibration period; prints, per base,
the Spearman correlation of prediction vs realised gross bp and the mean gross bp / P(gross > 4.6 bp) in the top
prediction quantiles. Exploration only: no filter or artifact is produced.

    python code/explore.py [BASE ...]          (default: T3 T4 T5; needs data/dev/events.parquet)
"""
import sys
import numpy as np
import pandas as pd
import lightgbm as lgb
from scipy.stats import spearmanr

from mlfcommon.data import load_events
from mlfcommon.cv import purged_day_folds

DIRN = ["imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ofi_z05", "ti1", "ti5", "ti30", "ti300", "ti900",
        "ret1", "ret10", "ret60", "ret300", "ret900", "gap03", "gap05", "gap1", "gap2", "sig"]


def design(df):
    X = df[[c for c in df.columns if c.startswith("f_")]].copy()
    for c in DIRN:
        X["s_" + c] = X["f_" + c] * df["side"]
    X["side"] = df["side"]
    return X


def main(bases):
    df = load_events(periods=["calibration"])
    for b in bases:
        g = df[(df.base == b) & df.exec_gross_bp.notna()].reset_index(drop=True)
        X = design(g)
        y = g["exec_gross_bp"].to_numpy()
        oof = np.full(len(g), np.nan)
        for tr, te in purged_day_folds(g, n_folds=5, embargo_days=1, horizon_s=60):
            m = lgb.LGBMRegressor(n_estimators=300, learning_rate=0.05, num_leaves=31, min_child_samples=200,
                                  subsample=0.8, subsample_freq=1, colsample_bytree=0.8, objective="huber", alpha=2.0,
                                  num_threads=1, verbose=-1)
            m.fit(X.iloc[tr], y[tr])
            oof[te] = m.predict(X.iloc[te])
        ok = ~np.isnan(oof)
        r = spearmanr(oof[ok], y[ok]).statistic
        print(f"{b}: n={ok.sum()} spearman(oof,gross)={r:.3f} mean gross={y[ok].mean():.3f}")
        for q in (0.5, 0.9, 0.99, 0.999):
            thr = np.quantile(oof[ok], q)
            sel = ok & (oof >= thr)
            print(f"   top {1-q:.3%}: n={sel.sum()} pred>={thr:.2f} mean gross={y[sel].mean():.3f} "
                  f"P(gross>4.6)={(y[sel] > 4.6).mean():.3f}")
        sys.stdout.flush()


if __name__ == "__main__":
    main(sys.argv[1:] or ["T3", "T4", "T5"])
