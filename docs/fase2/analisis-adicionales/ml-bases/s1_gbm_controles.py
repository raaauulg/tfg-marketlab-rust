"""Step 1 (track0 venv): reproduction controls C1-C3 and deterministic regeneration of the track0 GBM predictions.

  C1  accept-all on D (calibration) with the sequential evaluator  -> track0 PREREG s2: -1142 / -3903 / -21750
  C2  explore.py (Huber regressor of exec_gross, OOF in D)          -> logs/explore.log Spearman 0.161/0.319/0.316
  C3  oracle on the 97 windows                                       -> track1 DISENO s2.0: +7.7/+1.8/+10.3 bp/window
  G2  cv_select.py v1 (L2 regressor of net VIP9): OOF in D, fit D -> predict D (in-sample) and P (the pilot look)

The track0 code is imported read-only and not modified; the loops replicate its main() line by line.
Writes _raw/gbm_<base>.parquet (window, eid, period, g1_oof, g2_oof, g2_ins, g2_pil) and _raw/s1_controls.json.
"""
from __future__ import annotations

import json
import sys
import time

import numpy as np
import pandas as pd

sys.dont_write_bytecode = True
sys.path.insert(0, "/data/scratch-operator/mlfilter/track0-metalabel/code")
import lightgbm as lgb  # noqa: E402
from scipy.stats import spearmanr  # noqa: E402

import explore as T0X  # noqa: E402  (track0 exploration: design with all f_ columns)
from cv_select import LGB, SUB, fit_predict  # noqa: E402
from features import design  # noqa: E402
from mlfcommon.cv import purged_day_folds  # noqa: E402
from mlfcommon.data import load_events  # noqa: E402

from comun import BASES, RAW, gate  # noqa: E402

out = {}
for b in BASES:
    t0 = time.time()
    # ---------------- G2 + C1: cv_select.py v1, same ordering as its main()
    df = load_events(bases=[b])
    df = df[df["exec_gross_bp"].notna()].reset_index(drop=True)
    N = (df["net_bp_vip9"].to_numpy())[:, None]          # = labels()/net() for action "base" (checked below)
    assert np.allclose(N[:, 0], df["exec_gross_bp"].to_numpy() - 4.6)
    O = df["exec_hold_s"].to_numpy()[:, None]
    X = design(df)
    cal = (df["period"] == "calibration").to_numpy()
    dc = df[cal].reset_index(drop=True)
    Xc, Nc = X[cal], N[cal]
    oof = np.full((len(dc), 1), -np.inf)
    for tr, te in purged_day_folds(dc, n_folds=5, embargo_days=1, horizon_s=60):
        oof[te] = fit_predict(Xc[tr], Nc[tr], Xc[te], SUB[b])
    # final fit on all D (the pilot look): predict P and D
    y = Nc[:, 0]
    ok = np.flatnonzero(~np.isnan(y))[::SUB[b]]
    m = lgb.LGBMRegressor(**LGB).fit(Xc[ok], y[ok])
    pil = ~cal
    P_pil = m.predict(X[pil])
    P_ins = m.predict(Xc)
    # identical to fit_predict(Xc, Nc, X[pil], SUB) used by cv_select for the pilot look:
    chk = fit_predict(Xc, Nc, X[pil][:2000], SUB[b])[:, 0]
    assert np.array_equal(chk, P_pil[:2000])
    # C1 accept-all on D
    pw, _ = gate(dc, np.ones(len(dc), bool), dc["exec_hold_s"].to_numpy(), dc["net_bp_vip9"].to_numpy())
    c1 = float(pw["sum"].mean())
    # C3 oracle on the 97 windows (accept iff realised net VIP9 > 0)
    acc = df["net_bp_vip9"].to_numpy() > 0
    pw3, am = gate(df, acc, df["exec_hold_s"].to_numpy(), df["net_bp_vip9"].to_numpy())
    c3 = {"net_per_window": float(pw3["sum"].mean()), "ops_per_window": float(pw3["accepted"].mean()),
          "gross_per_op": float(df["exec_gross_bp"].to_numpy()[am].mean())}
    # ---------------- C2: explore.py, same as its main()
    dE = load_events(periods=["calibration"])
    g = dE[(dE.base == b) & dE.exec_gross_bp.notna()].reset_index(drop=True)
    XE = T0X.design(g)
    yE = g["exec_gross_bp"].to_numpy()
    oofE = np.full(len(g), np.nan)
    for tr, te in purged_day_folds(g, n_folds=5, embargo_days=1, horizon_s=60):
        mm = lgb.LGBMRegressor(n_estimators=300, learning_rate=0.05, num_leaves=31, min_child_samples=200,
                               subsample=0.8, subsample_freq=1, colsample_bytree=0.8, objective="huber", alpha=2.0,
                               num_threads=1, verbose=-1)
        mm.fit(XE.iloc[tr], yE[tr])
        oofE[te] = mm.predict(XE.iloc[te])
    okE = ~np.isnan(oofE)
    c2 = {"n": int(okE.sum()), "spearman": float(spearmanr(oofE[okE], yE[okE]).statistic)}
    for q in (0.5, 0.9, 0.99, 0.999):
        thr = np.quantile(oofE[okE], q)
        sel = okE & (oofE >= thr)
        c2[f"top{1-q:.3%}"] = {"n": int(sel.sum()), "mean_gross": float(yE[sel].mean()),
                               "p_gt_4.6": float((yE[sel] > 4.6).mean())}
    # ---------------- save predictions keyed by (window, eid)
    rec = df[["window", "eid", "period"]].copy()
    rec["g2_oof"] = np.nan
    rec["g2_ins"] = np.nan
    rec["g2_pil"] = np.nan
    rec.loc[cal, "g2_oof"] = oof[:, 0]
    rec.loc[cal, "g2_ins"] = P_ins
    rec.loc[pil, "g2_pil"] = P_pil
    k1 = g[["window", "eid"]].assign(g1_oof=oofE)
    rec = rec.merge(k1, on=["window", "eid"], how="left")
    rec.to_parquet(RAW / f"gbm_{b}.parquet")
    out[b] = {"C1_acceptall_D_net_per_window": c1, "C2_explore": c2, "C3_oracle_97": c3,
              "G2": {"n_cal": int(cal.sum()), "n_pilot": int(pil.sum()), "oof_max": float(oof.max()),
                     "pil_max": float(P_pil.max()), "ins_max": float(P_ins.max()),
                     "oof_ge_-1": int((oof >= -1).sum()), "pil_ge_-1": int((P_pil >= -1).sum())},
              "wall_s": time.time() - t0}
    print(b, json.dumps(out[b], indent=1), flush=True)
(RAW / "s1_controls.json").write_text(json.dumps(out, indent=1))
