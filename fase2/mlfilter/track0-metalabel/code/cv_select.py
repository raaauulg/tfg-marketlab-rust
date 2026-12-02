"""track0: purged CV on the calibration period -> threshold selection; one pilot holdout look.

    python code/cv_select.py BASE VARIANT [--fee vip9] [--out runs/cv]
VARIANT: v1 (entry-only meta-labelling: action "base") | x (extended menu, code/actions.py).
Model: one LightGBM regressor per action on the expected net bp at the target fee (unfilled passive = 0);
policy: a* = argmax_a pred_a, act if pred_a* >= theta, else abstain. theta chosen by the mean per-window CV policy
PnL (sequential online gating), abstain-all (theta = inf, PnL 0) always in the grid.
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
from actions import labels, menu, net, policy_eval  # noqa: E402
from features import design  # noqa: E402

from mlfcommon.cv import day_bootstrap_ci, purged_day_folds  # noqa: E402
from mlfcommon.data import load_events  # noqa: E402

THETAS = (-1.0, -0.5, 0.0, 0.25, 0.5, 1.0, 2.0, float("inf"))
LGB = dict(n_estimators=300, learning_rate=0.05, num_leaves=31, min_child_samples=500, subsample=0.8,
           subsample_freq=1, colsample_bytree=0.8, objective="regression", num_threads=1, verbose=-1,
           random_state=20261115)
SUB = {"T3": 1, "T4": 1, "T5": 3}            # training-row subsampling (T5 has ~9 000 events per window)


def fit_predict(Xtr, Ytr, Xte, sub):
    """One LightGBM regressor per action column of Ytr (NaN rows dropped, rows subsampled 1:sub); predictions (n, A)."""
    P = np.full((len(Xte), Ytr.shape[1]), -np.inf)
    for j in range(Ytr.shape[1]):
        y = Ytr[:, j]
        ok = np.flatnonzero(~np.isnan(y))[::sub]
        m = lgb.LGBMRegressor(**LGB).fit(Xtr[ok], y[ok])
        P[:, j] = m.predict(Xte)
    return P


def choose(P, theta):
    """Best action per event (argmax of predicted net bp) or -1 (abstain) when the best prediction is < theta."""
    a = np.argmax(P, axis=1)
    best = P[np.arange(len(P)), a]
    return np.where(best >= theta, a, -1)


def evaluate(df, P, N, O, thetas=THETAS):
    """Per theta: mean per-window policy PnL (bp) with day-bootstrap CI, accepted/offered per window, action counts."""
    out = {}
    for th in thetas:
        ch = choose(P, th)
        pw = policy_eval(df, ch, N, O)
        m, lo, hi = day_bootstrap_ci(pw[["day", "pnl"]])
        acts = np.bincount(ch[ch >= 0], minlength=N.shape[1]).tolist()
        out[str(th)] = {"mean": m, "lo": lo, "hi": hi, "accepted": float(pw["accepted"].mean()),
                        "offered": float(pw["offered"].mean()), "actions": acts}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("base")
    ap.add_argument("variant", choices=["v1", "x"])
    ap.add_argument("--fee", default="vip9")
    ap.add_argument("--out", default="runs/cv")
    ap.add_argument("--events", default=None, help="events parquet (default: the harness dev dataset)")
    a = ap.parse_args()
    t0 = time.time()
    df = load_events(path=a.events, bases=[a.base])
    df = df[df["exec_gross_bp"].notna()].reset_index(drop=True)
    acts, G, O, F, XM = labels(df)
    if a.variant == "v1":
        keep = [0]
    else:
        keep = list(range(len(acts)))
    acts = [acts[j] for j in keep]
    G, O, F, XM = G[:, keep], O[:, keep], F[:, keep], XM[:, keep]
    N = net(acts, G, F, XM, a.fee)
    X = design(df)
    cal = (df["period"] == "calibration").to_numpy()
    dc = df[cal].reset_index(drop=True)
    Xc, Nc, Oc = X[cal], N[cal], O[cal]
    oof = np.full((len(dc), len(acts)), -np.inf)
    for tr, te in purged_day_folds(dc, n_folds=5, embargo_days=1, horizon_s=60):
        oof[te] = fit_predict(Xc[tr], Nc[tr], Xc[te], SUB[a.base])
    cv = evaluate(dc, oof, Nc, Oc)
    best = max(cv, key=lambda k: (round(cv[k]["mean"], 9), float(k)))   # ties -> larger theta (fewer trades)
    if cv[best]["mean"] <= 0:
        best = "inf"
    # one pilot look: fit on all calibration, apply the chosen theta (and report the grid for the record)
    pil = ~cal
    dp = df[pil].reset_index(drop=True)
    Pp = fit_predict(Xc, Nc, X[pil], SUB[a.base])
    pilot = evaluate(dp, Pp, N[pil], O[pil])
    # oracle / reference rows: always the same single action, per action
    ref = {}
    for j, an in enumerate(acts):
        ch = np.full(len(dc), j)
        pw = policy_eval(dc, ch, Nc, Oc)
        ref[an] = float(pw["pnl"].mean())
    res = {"base": a.base, "variant": a.variant, "fee": a.fee, "actions": acts, "cv": cv, "theta": best,
           "cv_best": cv[best], "pilot_at_theta": pilot[best], "pilot_grid": pilot, "always_action_cv": ref,
           "n_cal": int(cal.sum()), "n_pilot": int(pil.sum()), "lgb": LGB, "sub": SUB[a.base],
           "wall_s": time.time() - t0}
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{a.base}_{a.variant}_{a.fee}.json").write_text(json.dumps(res, indent=1))
    print(json.dumps({k: res[k] for k in ("base", "variant", "fee", "theta", "cv_best", "pilot_at_theta",
                                          "always_action_cv", "wall_s")}, indent=1))
    for th, r in cv.items():
        print(f"  theta={th:>5}: cv {r['mean']:8.2f} [{r['lo']:8.2f}; {r['hi']:8.2f}] acc/win {r['accepted']:7.1f}"
              f" | pilot {pilot[th]['mean']:8.2f} acc {pilot[th]['accepted']:7.1f}")


if __name__ == "__main__":
    main()
