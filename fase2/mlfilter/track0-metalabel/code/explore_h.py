"""track0 exploration: what if the filter could choose the holding horizon? Out-of-fold LightGBM regression on
fwd_{h}s_bp (mid return in the signal direction, h = 10, 30, 60 s; no crossing cost), purged day-block CV on the
calibration period; prints rho and the mean forward return in the top prediction quantiles. T5 is subsampled 1:5.

    python code/explore_h.py BASE [BASE ...]   (run from the track0-metalabel directory; needs data/dev/events.parquet)
"""
import sys, numpy as np, lightgbm as lgb
from scipy.stats import spearmanr
from mlfcommon.data import load_events
from mlfcommon.cv import purged_day_folds
sys.path.insert(0, "code"); from explore import design
df = load_events(periods=["calibration"])
for b in sys.argv[1:]:
    for h in ("10", "30", "60"):
        col = f"fwd_{h}s_bp"
        g = df[(df.base == b) & df[col].notna()].reset_index(drop=True)
        if b == "T5": g = g.iloc[::5].reset_index(drop=True)
        X = design(g); y = g[col].to_numpy(); oof = np.full(len(g), np.nan)
        for tr, te in purged_day_folds(g, 5, 1, 60):
            m = lgb.LGBMRegressor(n_estimators=300, learning_rate=0.05, min_child_samples=200, subsample=0.8,
                                  subsample_freq=1, colsample_bytree=0.8, objective="huber", alpha=5.0, num_threads=1, verbose=-1)
            m.fit(X.iloc[tr], y[tr]); oof[te] = m.predict(X.iloc[te])
        ok = ~np.isnan(oof)
        out = [f"{b} h={h}s n={ok.sum()} rho={spearmanr(oof[ok], y[ok]).statistic:.3f} mean={y[ok].mean():.2f} sd={y[ok].std():.1f}"]
        for q in (0.9, 0.99, 0.999):
            s = ok & (oof >= np.quantile(oof[ok], q)); out.append(f"top{1-q:.1%}={y[s].mean():.2f}")
        print(" ".join(out), flush=True)
