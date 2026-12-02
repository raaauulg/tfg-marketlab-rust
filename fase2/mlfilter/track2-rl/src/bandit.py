"""Full-information contextual "bandit" learners on the development datasets, purged day-blocked CV.

Every learner maps an event to an arm (index into the dataset's arm list) or -1 (skip). Evaluation is the sequential
one-position emulation of the strategy on each test window (an accepted arm blocks the base until it is free again;
a skip costs the 1 s lockout), under every fee schedule; the headline is the mean net bp per window at the training
fee (VIP9) with a day-block bootstrap CI, next to "never" (0) and "base" (unfiltered).

Datasets: v1 (runs/dataset/dev_events.npz: 22 features, 18 market arms) and v2 (runs/dataset/dev_v2.npz: 37 harness
features, 45 arms with market / passive legs; fee = maker_bp * u_mk + taker_bp * u_tk).

Learners
  never, base, fixed (--arm NAME: always that arm), thr (|sig| quantile threshold on the base arm),
  ridge / gbdt (direct method: per-arm regression of the NET reward at the training fee; decision
  arm* = argmax_a pred_a, execute if pred_a* > margin m), with optional pessimism `--pess q`: the prediction is
  shrunk by q * (residual sd of the arm) / sqrt(n_eff) ... (simple lower confidence bound, see DISENO.md).

    python src/bandit.py --dataset v2 --learner ridge --signals T5 --margins 0,0.5,1 --out runs/analysis/v2_ridge_T5.json
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

C.one_thread()

LOCK_STEPS = 10
GBDT_ARMS_V1 = ["H1", "H5", "H30", "H120", "H600", "H1rev", "H5rev", "H30rev"]
GBDT_ARMS_V2 = ["M-M5", "M-M30", "M-Mrev1", "M-P5", "P1-M5", "P5-M5", "P5-M30", "P5-P5", "P5-P30", "P10-M30", "P10-P30"]
BASE_ARM_NAME = {"v1": {0: "H5", 1: "H1rev", 2: "H1rev"}, "v2": {0: "M-M5", 1: "M-Mrev1", 2: "M-Mrev1"}}


def load_dataset(kind: str, path: str | None = None) -> dict:
    if kind == "v1":
        import dataset as D
        d = D.load()
        d["arms"] = D.ARM_NAMES
        fu = np.nan_to_num(d["fee_unit"], nan=2.0)
        d["fee_cost"] = {name: fs["taker_bp"] * fu for name, fs in C.FEES.items()}
    else:
        import dataset_v2 as D2
        d = D2.load(Path(path)) if path else D2.load()
        d["arms"] = d["info"]["arms"]
        d["fee_cost"] = {name: fs["maker_bp"] * d["u_mk"] + fs["taker_bp"] * d["u_tk"] for name, fs in C.FEES.items()}
    d["net"] = {name: d["g"] - cost for name, cost in d["fee_cost"].items()}
    return d


# ---- CV folds ------------------------------------------------------------------------------------------------
def day_folds(days: np.ndarray, n_folds: int = 5, embargo_days: int = 1):
    ud = np.sort(np.unique(days))
    for test_days in np.array_split(ud, min(n_folds, len(ud))):
        if len(test_days) == 0:
            continue
        lo, hi = test_days.min(), test_days.max()
        tr_days = [d for d in ud if d < lo - embargo_days or d > hi + embargo_days]
        yield np.isin(days, tr_days), np.isin(days, test_days)


# ---- sequential emulation ------------------------------------------------------------------------------------
def emulate(meta, arm, net, g, kx):
    win = meta[:, 0].astype(int)
    k = meta[:, 2].astype(int)
    out = {}
    order = np.lexsort((k, win))
    free_k, cur_w = -1, -1
    for i in order:
        w = win[i]
        if w != cur_w:
            cur_w, free_k = w, -1
            out[w] = {"net": 0.0, "gross": 0.0, "n": 0, "events": 0, "skipped_busy": 0}
        o = out[w]
        o["events"] += 1
        if k[i] < free_k:
            o["skipped_busy"] += 1
            continue
        a = arm[i]
        if a < 0 or not np.isfinite(net[i, a]):
            free_k = k[i] + LOCK_STEPS
            continue
        o["gross"] += float(g[i, a])
        o["net"] += float(net[i, a])
        o["n"] += int(g[i, a] != 0.0 or net[i, a] != 0.0)
        free_k = int(kx[i, a]) + 1 + LOCK_STEPS
    return out


def boot_ci(per_window: dict, days_of_window: dict, B: int = 4000, seed: int = 20261115):
    ws = sorted(per_window)
    v = np.array([per_window[w]["net"] for w in ws])
    d = np.array([days_of_window[w] for w in ws])
    ud = np.unique(d)
    rng = np.random.default_rng(seed)
    reps = []
    for _ in range(B):
        pick = rng.choice(ud, len(ud), replace=True)
        reps.append(np.concatenate([v[d == x] for x in pick]).mean())
    return float(v.mean()), float(np.percentile(reps, 2.5)), float(np.percentile(reps, 97.5)), float(np.median(v))


# ---- learners -------------------------------------------------------------------------------------------------
class Ridge:
    def __init__(self, lam=10.0):
        self.lam = lam

    def fit(self, X, y):
        ok = np.isfinite(y) & np.all(np.isfinite(X), axis=1)
        X, y = X[ok], y[ok]
        self.mu, self.sd = X.mean(0), X.std(0) + 1e-9
        Z = np.c_[(X - self.mu) / self.sd, np.ones(len(X))]
        A = Z.T @ Z + self.lam * np.eye(Z.shape[1])
        A[-1, -1] -= self.lam
        self.w = np.linalg.solve(A, Z.T @ y)
        r = y - Z @ self.w
        self.resid_sd = float(r.std())
        self.n = len(y)
        return self

    def predict(self, X):
        Xf = np.where(np.isfinite(X), X, self.mu)          # missing features -> training mean (standardised 0)
        Z = np.c_[(Xf - self.mu) / self.sd, np.ones(len(X))]
        return Z @ self.w


class GBDT:
    def __init__(self, seed=0):
        from sklearn.ensemble import HistGradientBoostingRegressor
        self.m = HistGradientBoostingRegressor(max_iter=150, learning_rate=0.05, max_leaf_nodes=31, min_samples_leaf=500,
                                               l2_regularization=1.0, random_state=seed, early_stopping=False)

    def fit(self, X, y):
        ok = np.isfinite(y)
        self.m.fit(X[ok], y[ok])
        self.resid_sd = float((y[ok] - self.m.predict(X[ok])).std())
        self.n = int(ok.sum())
        return self

    def predict(self, X):
        return self.m.predict(X)


def fit_direct(Xtr, ytr, arms, kind, seed=0):
    models = {}
    if len(Xtr) < 1000:
        return models
    for a in arms:
        y = ytr[:, a]
        if np.isfinite(y).sum() < 1000:
            continue
        models[a] = (Ridge() if kind == "ridge" else GBDT(seed)).fit(Xtr, y)
    return models


def predict_direct(models, X, n_arms, pess=0.0):
    P = np.full((len(X), n_arms), -np.inf)
    for a, m in models.items():
        p = m.predict(X)
        if pess:
            p = p - pess * m.resid_sd / np.sqrt(max(1, m.n)) * np.sqrt(len(X))   # crude: LCB scaled to the test size
        P[:, a] = p
    return P


def choose(P, margin):
    a = np.argmax(P, axis=1)
    best = P[np.arange(len(a)), a]
    return np.where(best > margin, a, -1)


def run(dataset: str, learner: str, signals, margins, seed=0, subsample=1, folds=5, arm_name=None, pess=0.0,
        train_fee="vip9", feature_subset=None, path=None, eval_path=None, exclude_arms=None):
    d = load_dataset(dataset, path)
    X, g, kx, meta, arms = d["X"], d["g"], d["kx"], d["meta"], d["arms"]
    ev_sets = {"train_labels": (d["net"], g, kx)}
    if eval_path:                                   # same events, other fill rules (e.g. R1 labels): cross-evaluation
        de = load_dataset(dataset, eval_path)
        assert de["meta"].shape == meta.shape and np.allclose(de["meta"][:, 2], meta[:, 2])
        ev_sets["eval_labels"] = (de["net"], de["g"], de["kx"])
    if feature_subset:
        cols = [d["info"]["features"].index(f) for f in feature_subset]
        X = X[:, cols]
    nets = d["net"]
    sig_ids = [C.SIGNALS.index(s) for s in signals]
    sel = np.isin(meta[:, 3].astype(int), sig_ids)
    if subsample > 1:
        sel &= (np.arange(len(meta)) % subsample == 0)
    idx = np.flatnonzero(sel)
    X, g, kx, meta = X[idx], g[idx], kx[idx], meta[idx]
    nets = {k: v[idx] for k, v in nets.items()}
    ev_sets = {name: ({k: v[idx] for k, v in n_.items()}, g_[idx], kx_[idx]) for name, (n_, g_, kx_) in ev_sets.items()}
    ytr_all = nets[train_fee]
    days = meta[:, 1].astype(int)
    days_of_window = {int(w): int(dd) for w, dd in zip(meta[:, 0], days)}
    base_arm = {s: arms.index(BASE_ARM_NAME[dataset][s]) for s in sig_ids}
    arm_out = {m: np.full(len(X), -1, dtype=int) for m in margins}
    extra = {}
    t0 = time.time()
    gb_arms = GBDT_ARMS_V1 if dataset == "v1" else GBDT_ARMS_V2
    for fi, (tr, te) in enumerate(day_folds(days, folds)):
        for s in sig_ids:
            trs, tes = tr & (meta[:, 3] == s), te & (meta[:, 3] == s)
            if learner == "never":
                continue
            if learner == "base":
                for m in margins:
                    arm_out[m][tes] = base_arm[s]
            elif learner == "fixed":
                for m in margins:
                    arm_out[m][tes] = arms.index(arm_name)
            elif learner == "thr":
                st = np.abs(meta[:, 5])
                b = base_arm[s]
                net_tr = ytr_all[trs, b]
                best_q, best_v = None, -np.inf
                for q in (0.0, 0.5, 0.7, 0.8, 0.9, 0.95, 0.98, 0.99, 0.995):
                    thr = np.nanquantile(st[trs], q)
                    v = np.nansum(np.where(st[trs] >= thr, net_tr, 0.0))
                    if v > best_v:
                        best_q, best_v = thr, v
                for m in margins:
                    arm_out[m][tes] = np.where(st[tes] >= best_q, b, -1)
                extra.setdefault("thr_chosen", []).append({"fold": fi, "sig": C.SIGNALS[s], "thr": float(best_q)})
            else:
                cand = list(range(len(arms))) if learner == "ridge" else [arms.index(a) for a in gb_arms]
                if s == 0:
                    cand = [a for a in cand if "rev" not in arms[a]]
                if exclude_arms:
                    import re as _re
                    cand = [a for a in cand if not _re.search(exclude_arms, arms[a])]
                models = fit_direct(X[trs], ytr_all[trs], cand, learner, seed)
                P = predict_direct(models, X[tes], len(arms), pess)
                for m in margins:
                    arm_out[m][tes] = choose(P, m)
                if learner == "ridge" and fi == 0:
                    extra.setdefault("ridge_w", {})[C.SIGNALS[s]] = {arms[a]: models[a].w.round(4).tolist() for a in models}
        print(f"fold {fi} done ({time.time() - t0:.0f} s)", flush=True)
    summary = {}
    for m in margins:
        summary[str(m)] = {}
        for ev_name, (nets_e, g_e, kx_e) in ev_sets.items():
            pw = emulate(meta, arm_out[m], nets_e[train_fee], g_e, kx_e)
            mean, lo, hi, med = boot_ci(pw, days_of_window)
            row = {f"net_{train_fee}_mean": mean, "ci95": [lo, hi], "median": med,
                   "gross_mean": float(np.mean([v["gross"] for v in pw.values()])),
                   "trades_per_window": float(np.mean([v["n"] for v in pw.values()])),
                   "exec_rate": float(np.mean(arm_out[m] >= 0)),
                   "arms": {arms[a]: int((arm_out[m] == a).sum()) for a in range(len(arms)) if (arm_out[m] == a).any()}}
            for fee in C.FEES:
                if fee == train_fee:
                    continue
                pwf = emulate(meta, arm_out[m], nets_e[fee], g_e, kx_e)
                mf, lof, hif, _ = boot_ci(pwf, days_of_window, B=1000)
                row[f"net_{fee}_mean"] = mf
                row[f"net_{fee}_ci95"] = [lof, hif]
            row["per_window"] = {int(w): v for w, v in pw.items()}
            summary[str(m)][ev_name] = row
            print(f"[{dataset} {learner}{'/' + arm_name if arm_name else ''} {','.join(signals)} m={m} pess={pess} | {ev_name}] "
                  f"net {train_fee} {mean:+.1f} [{lo:+.1f}, {hi:+.1f}] med {med:+.1f} | zero {row['net_zero_mean']:+.1f} "
                  f"lp_rebate {row['net_lp_rebate_mean']:+.1f} retail {row['net_retail_mean']:+.1f} | gross {row['gross_mean']:+.1f} "
                  f"trades/w {row['trades_per_window']:.1f} exec {row['exec_rate']:.3f} arms {row['arms']}", flush=True)
    return {"dataset": dataset, "learner": learner, "arm": arm_name, "signals": list(signals), "seed": seed,
            "subsample": subsample, "pess": pess, "exclude_arms": exclude_arms, "path": path, "eval_path": eval_path,
            "n_events": int(len(X)), "summary": summary, "extra": extra,
            "features": d["info"]["features"] if not feature_subset else feature_subset}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dataset", default="v1", choices=["v1", "v2"])
    ap.add_argument("--learner", required=True, choices=["never", "base", "fixed", "thr", "ridge", "gbdt"])
    ap.add_argument("--arm", default=None)
    ap.add_argument("--signals", default="T3,T4,T5")
    ap.add_argument("--margins", default="0")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--subsample", type=int, default=1)
    ap.add_argument("--pess", type=float, default=0.0)
    ap.add_argument("--path", default=None, help="dataset npz (v2) to train/evaluate on")
    ap.add_argument("--eval-path", default=None, help="second v2 dataset (same events, other fill rules) for cross-evaluation")
    ap.add_argument("--exclude-arms", default=None, help="regex of arm names to exclude (e.g. non-deployable holds)")
    ap.add_argument("--out", default="")
    a = ap.parse_args()
    res = run(a.dataset, a.learner, a.signals.split(","), [float(m) for m in a.margins.split(",")], a.seed, a.subsample,
              arm_name=a.arm, pess=a.pess, path=a.path, eval_path=a.eval_path, exclude_arms=a.exclude_arms)
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(res, default=float))


if __name__ == "__main__":
    main()
