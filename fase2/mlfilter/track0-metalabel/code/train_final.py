"""track0: final models for the entries whose CV choice is a finite theta (same menu, hyperparameters and labels as
code/cv_select.py), refitted on calibration + pilot. Writes artifacts/<base>_<variant>/model_<action>.txt and
artifacts/<base>_<variant>/manifest.json (sha256 of every file).

    python code/train_final.py BASE VARIANT
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
from actions import labels, net  # noqa: E402
from cv_select import LGB, SUB  # noqa: E402
from features import NAMES, design  # noqa: E402

from mlfcommon.data import load_events  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]


def main(base, variant, fee="vip9"):
    """Refit the per-action regressors on all development events using the actions chosen in runs/cv."""
    cv = json.loads((ROOT / "runs" / "cv" / f"{base}_{variant}_{fee}.json").read_text())
    df = load_events(bases=[base])
    df = df[df["exec_gross_bp"].notna()].reset_index(drop=True)
    acts, G, O, F, XM = labels(df)
    keep = [acts.index(a) for a in cv["actions"]]
    N = net([acts[j] for j in keep], G[:, keep], F[:, keep], XM[:, keep], fee)
    X = design(df)
    out = ROOT / "artifacts" / f"{base}_{variant}"
    out.mkdir(parents=True, exist_ok=True)
    man = {"base": base, "variant": variant, "fee": fee, "theta": cv["theta"], "actions": cv["actions"],
           "n_train": int(len(df)), "windows": int(df["window"].nunique()), "lgb": LGB, "sub": SUB[base],
           "features": NAMES, "files": {}}
    for j, a in enumerate(cv["actions"]):
        y = N[:, j]
        ok = np.flatnonzero(~np.isnan(y))[::SUB[base]]
        m = lgb.LGBMRegressor(**LGB).fit(X[ok], y[ok])
        p = out / f"model_{a}.txt"
        m.booster_.save_model(str(p))
        man["files"][f"model_{a}"] = {"path": str(p), "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}
        pr = m.predict(X)
        man.setdefault("in_sample_pred_ge_theta", {})[a] = int((pr >= float(cv["theta"])).sum())
    (out / "manifest.json").write_text(json.dumps(man, indent=1))
    print(json.dumps({k: man[k] for k in ("base", "variant", "theta", "n_train", "in_sample_pred_ge_theta")}))


if __name__ == "__main__":
    main(*sys.argv[1:3])
