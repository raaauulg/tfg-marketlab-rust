"""Step 3 (track0 venv): trivial baselines fitted on D (calibration) only; scores for D and P (protocol s4-s5).

S2 univariate: 6 candidate features x 2 directions; per base the one with the largest Spearman with exec_gross on D.
   Decision threshold (track0 rule): calibration quantiles {50,80,90,95,99,99.5,99.9} %, max mean net VIP9 per window
   on D (sequential evaluator) with day-bootstrap lower bound > 0, else abstain.
S3 logistic L2 on track0's 51-feature design, target y_vip9; C by OOF log-loss in the purged CV (5 day folds, purge
   60 s, embargo 1 day) on D; T5 training rows subsampled 1/3 like track0. Decision: p* in {0.5,...,0.9}, same rule.
No label of P is read here. Writes _raw/bases_<base>.parquet and _raw/s3_selection.json.
"""
from __future__ import annotations

import json
import sys

import numpy as np
import pandas as pd

sys.dont_write_bytecode = True
sys.path.insert(0, "/data/scratch-operator/mlfilter/track0-metalabel/code")
from scipy.stats import spearmanr  # noqa: E402
from sklearn.linear_model import LogisticRegression  # noqa: E402
from sklearn.metrics import log_loss  # noqa: E402

from features import design  # noqa: E402
from mlfcommon.cv import day_bootstrap_ci, purged_day_folds  # noqa: E402

from comun import BASES, RAW, gate, load  # noqa: E402

CANDS = {"sig_al": ("f_sig", True), "imb1_al": ("f_imb1", True), "imb5_al": ("f_imb5", True),
         "spread": ("f_spread", False), "vol": ("f_vol", False), "gap1_al": ("f_gap1", True)}
QGRID = (0.5, 0.8, 0.9, 0.95, 0.99, 0.995, 0.999)
CGRID = (1e-4, 1e-3, 1e-2, 1e-1, 1.0)
PSTAR = (0.5, 0.6, 0.7, 0.8, 0.9)
SUB = {"T3": 1, "T4": 1, "T5": 3}


def cand_scores(df):
    s = df["side"].to_numpy(float)
    out = {}
    for k, (col, al) in CANDS.items():
        v = df[col].to_numpy(float) * (s if al else 1.0)
        out[k + "+"] = v
        out[k + "-"] = -v
    return out


def decide(dc, score, thr_list):
    """track0 rule on D: best mean net/window with day-bootstrap LB > 0; else abstain (None)."""
    rows = []
    for thr in thr_list:
        acc = np.nan_to_num(score, nan=-np.inf) >= thr
        pw, _ = gate(dc, acc, dc["exec_hold_s"].to_numpy(), dc["net_bp_vip9"].to_numpy())
        m, lo, hi = day_bootstrap_ci(pw[["day", "sum"]])
        rows.append({"thr": float(thr), "mean": m, "lo": lo, "hi": hi, "accepted_per_window": float(pw["accepted"].mean())})
    ok = [r for r in rows if r["lo"] > 0]
    choice = max(ok, key=lambda r: r["mean"])["thr"] if ok else None
    return choice, rows


def prep(Xtr, Xte):
    med = np.nanmedian(Xtr, axis=0)
    med = np.where(np.isfinite(med), med, 0.0)
    A = np.where(np.isnan(Xtr), med, Xtr)
    Bm = np.where(np.isnan(Xte), med, Xte)
    mu, sd = A.mean(0), A.std(0)
    sd = np.where(sd > 1e-12, sd, 1.0)
    return (A - mu) / sd, (Bm - mu) / sd


sel = {}
for b in BASES:
    df = load(b)
    cal = (df["period"] == "calibration").to_numpy()
    dc = df[cal].reset_index(drop=True)
    yg = dc["exec_gross_bp"].to_numpy()
    rec = df[["window", "eid", "period"]].copy()
    # ---------------- S2 univariate
    sc_all = cand_scores(df)
    rho = {k: float(spearmanr(v[cal], yg, nan_policy="omit").statistic) for k, v in sc_all.items()}
    best = max(rho, key=lambda k: rho[k])
    for k, v in sc_all.items():
        rec[f"u_{k}"] = v
    s_best = sc_all[best]
    qthr = [float(np.nanquantile(s_best[cal], q)) for q in QGRID]
    u_choice, u_rows = decide(dc, s_best[cal], qthr)
    rec["S2"] = s_best
    # ---------------- S3 logistic
    X = design(df)
    y = df["y_vip9"].to_numpy().astype(int)
    Xc, yc = X[cal], y[cal]
    cv = {}
    folds = purged_day_folds(dc, n_folds=5, embargo_days=1, horizon_s=60)
    for C in CGRID:
        oof = np.full(len(dc), np.nan)
        for tr, te in folds:
            tr = tr[::SUB[b]]
            A, Bm = prep(Xc[tr], Xc[te])
            m = LogisticRegression(C=C, max_iter=5000).fit(A, yc[tr])
            oof[te] = m.predict_proba(Bm)[:, 1]
        okk = ~np.isnan(oof)
        cv[str(C)] = {"logloss": float(log_loss(yc[okk], oof[okk], labels=[0, 1])), "oof": oof}
    Cb = min(cv, key=lambda k: cv[k]["logloss"])
    oof_b = cv[Cb]["oof"]
    tr = np.arange(len(dc))[::SUB[b]]
    A, Ball = prep(Xc[tr], X)
    m = LogisticRegression(C=float(Cb), max_iter=5000).fit(A, yc[tr])
    p_all = m.predict_proba(Ball)[:, 1]
    rec["S3"] = p_all                     # final model (fit on D) applied to D (in-sample) and P
    rec["S3_oof"] = np.nan
    rec.loc[cal, "S3_oof"] = oof_b
    l_choice, l_rows = decide(dc, oof_b, PSTAR)     # decision on OOF probabilities, as track0 cv_clf
    rec.to_parquet(RAW / f"bases_{b}.parquet")
    sel[b] = {"S2_rho_D": rho, "S2_choice": best, "S2_thr_grid": dict(zip(map(str, QGRID), qthr)),
              "S2_decision": {"choice_thr": u_choice, "grid": u_rows},
              "S3_cv_logloss": {k: v["logloss"] for k, v in cv.items()}, "S3_C": float(Cb),
              "S3_pos_rate_D": float(yc.mean()), "S3_npos_D": int(yc.sum()),
              "S3_oof_p_quantiles": np.nanpercentile(oof_b, [50, 99, 99.9, 100]).tolist(),
              "S3_decision": {"choice_pstar": l_choice, "grid": l_rows}}
    print(b, json.dumps({k: sel[b][k] for k in ("S2_choice", "S3_C", "S3_npos_D")}),
          json.dumps(sel[b]["S2_rho_D"]), flush=True)
(RAW / "s3_selection.json").write_text(json.dumps(sel, indent=1))
