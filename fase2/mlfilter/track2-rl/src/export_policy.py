"""Fit the deployable direct-method (ridge) policy on ALL development windows and write the artifact for filter.py.

    python src/export_policy.py --path runs/dataset/dev_v2.npz --tag R2 --margin 0.0 --pess 0.0
    python src/export_policy.py --mode never --tag never

Deployable arms: holds in mlfcommon.actions.HOLD_SET only (<= 60 s). Training target: net reward at VIP9.
Writes artifacts/policy_<tag>.npz and prints its sha256 plus in-sample diagnostics (the CV numbers come from
src/bandit.py; this fit is only for deployment).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402
import bandit as B  # noqa: E402

from mlfcommon.actions import HOLD_SET  # noqa: E402


def deployable(arms):
    out = []
    for a in arms:
        h = float(re.sub(r"[^0-9.]", "", a.split("-")[1].replace("rev", "")))
        out.append(h in HOLD_SET)
    return np.array(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--path", default=str(C.RUNS / "dataset" / "dev_v2.npz"))
    ap.add_argument("--tag", required=True)
    ap.add_argument("--mode", default="policy", help="policy | never | fixed:<arm>")
    ap.add_argument("--margin", type=float, default=0.0)
    ap.add_argument("--pess", type=float, default=0.0, help="additive shrink = pess * resid_sd / sqrt(n) per arm")
    ap.add_argument("--train-fee", default="vip9")
    a = ap.parse_args()
    out = C.ARTIFACTS / f"policy_{a.tag}.npz"
    d = B.load_dataset("v2", a.path)
    arms = d["arms"]
    dep = deployable(arms)
    payload = {"arms": np.array(arms), "mode": np.array(a.mode), "margin": np.array(a.margin),
               "features": np.array(d["info"]["features"])}
    diag = {"tag": a.tag, "mode": a.mode, "margin": a.margin, "pess": a.pess, "train": a.path, "bases": {}}
    if a.mode == "policy":
        X, meta = d["X"], d["meta"]
        y_all = d["net"][a.train_fee]
        shrink = np.zeros(len(arms))
        for s, b in enumerate(C.SIGNALS):
            m = meta[:, 3].astype(int) == s
            W = np.zeros((len(arms), X.shape[1] + 1))
            ok = np.zeros(len(arms), dtype=bool)
            mu = sd = None
            insample = {}
            for ai, name in enumerate(arms):
                if not dep[ai] or (s == 0 and "rev" in name):
                    continue
                y = y_all[m, ai]
                if np.isfinite(y).sum() < 1000:
                    continue
                r = B.Ridge().fit(X[m], y)
                W[ai] = r.w
                ok[ai] = True
                mu, sd = r.mu, r.sd
                if a.pess:
                    shrink[ai] = max(shrink[ai], a.pess * r.resid_sd / np.sqrt(r.n))
                insample[name] = {"mean_pred": float(np.nanmean(r.predict(X[m]))), "resid_sd": r.resid_sd, "n": r.n}
            payload[f"W_{b}"] = W
            payload[f"mu_{b}"] = mu if mu is not None else np.zeros(X.shape[1])
            payload[f"sd_{b}"] = sd if sd is not None else np.ones(X.shape[1])
            payload[f"ok_{b}"] = ok
            # in-sample decision statistics (diagnostic only)
            P = np.full((m.sum(), len(arms)), -np.inf)
            for ai in np.flatnonzero(ok):
                P[:, ai] = np.c_[(X[m] - mu) / sd, np.ones(m.sum())] @ W[ai] - shrink[ai]
            best = P.max(1)
            diag["bases"][b] = {"n_events": int(m.sum()), "exec_rate_insample": float(np.mean(best > a.margin)),
                                "arms_chosen": {arms[k]: int(v) for k, v in zip(*np.unique(P.argmax(1)[best > a.margin], return_counts=True))},
                                "insample": insample}
        payload["shrink"] = shrink
    C.ARTIFACTS.mkdir(parents=True, exist_ok=True)
    np.savez(out, **payload)
    h = hashlib.sha256(out.read_bytes()).hexdigest()
    diag["artifact"] = str(out)
    diag["sha256"] = h
    (C.ARTIFACTS / f"policy_{a.tag}.json").write_text(json.dumps(diag, indent=1))
    print(json.dumps({"artifact": str(out), "sha256": h, "bases": {b: {k: v for k, v in r.items() if k != "insample"} for b, r in diag["bases"].items()}}))


if __name__ == "__main__":
    main()
