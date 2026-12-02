#!/usr/bin/env python3
"""Confirmatory analysis (docs/fase2/PREREG.md §6-7) from runs/eval, or from a synthetic study (--synthetic) to exercise
the exact same code before any R3 result exists. Writes runs/eval/analysis.json (or runs/synthetic_analysis.json)."""
import argparse
import json
from pathlib import Path

import numpy as np

from xover.analysis import ranking as R
from xover.campaign import study as S

ap = argparse.ArgumentParser()
ap.add_argument("--synthetic", action="store_true")
ap.add_argument("--B", type=int, default=10000)
a = ap.parse_args()
st = S.load()
prim = st["fees"]["primary"]
ENVS = ("R1", "R2", "R2lo", "R2hi", "R3", "R3sh1", "R3sh2")
ents = [k for k in st["strategies"]]
wins = [w["token"] for w in st["windows"]["evaluation"]]


def load_eval(fee):
    X = {e: np.full((len(ents), len(wins)), np.nan) for e in ENVS}
    root = Path("runs/eval")
    for kind in ("real", "shadow"):
        for p in (root / kind).glob("*.jsonl"):
            for line in p.read_text().splitlines():
                r = json.loads(line)
                if r["entry"] in ents and r["env"] in X:
                    X[r["env"]][ents.index(r["entry"]), wins.index(r["window"])] = r["metrics"][f"net_bp[{fee}]"]
    for p in (root / "r3").glob("*/*.json"):
        r = json.loads(p.read_text())
        if r["entry"] in ents:
            X["R3"][ents.index(r["entry"]), wins.index(r["window"])] = r["metrics"][f"net_bp[{fee}]"]
    return X


def synthetic(seed=0):
    rng = np.random.default_rng(seed)
    true = rng.normal(0, 1, len(ents))
    return {e: true[:, None] + rng.normal(0, 4, (len(ents), len(wins))) for e in ENVS}


out = {}
fees = [prim] + [f for f in S.fees(st) if f != prim]
for fee in fees:
    X = synthetic() if a.synthetic else load_eval(fee)
    missing = {e: int(np.isnan(v).sum()) for e, v in X.items()}
    if not a.synthetic and any(missing[e] for e in ("R1", "R2", "R3", "R3sh2")):
        out[fee] = {"error": "missing results", "missing": missing}
        continue
    study = R.Study(X, ents, wins, st["headline"])
    res = {"point": R.point_stats(study, [("R1", "R3"), ("R2", "R3"), ("R3sh2", "R3"), ("R1", "R2"), ("R2", "R3sh2"),
                                          ("R3sh1", "R3sh2"), ("R1", "R3sh1"), ("R2lo", "R3"), ("R2hi", "R3")]),
           "decomposition": R.decomposition(study), "missing": missing,
           "reliability": {e: R.split_half(study.sub(e), wins) for e in ("R1", "R2", "R3", "R3sh2")}}
    if fee == prim:
        res["confirmatory"] = R.confirmatory(study, B=a.B, seed=st["bootstrap"]["seed"], alpha=st["alpha"])
        res["twoleg"] = R.twoleg_predictions(study, B=a.B, seed=st["bootstrap"]["seed"], alpha=st["alpha"])
        # declared exploratory sensitivity (PREREG §9): headline without the gated-inactive takers T2 and T6
        hs = [h for h in st["headline"] if h not in ("T2", "T6")]
        res["sens_no_T2_T6"] = R.confirmatory(R.Study(X, ents, wins, hs), B=a.B, seed=st["bootstrap"]["seed"],
                                              alpha=st["alpha"])
    out[fee] = res
dst = Path("runs/synthetic_analysis.json" if a.synthetic else "runs/eval/analysis.json")
dst.parent.mkdir(parents=True, exist_ok=True)
dst.write_text(json.dumps(out, indent=1, default=float))
c = out[prim].get("confirmatory", {})
print(json.dumps({"p_holm": c.get("p_holm"), "reject": c.get("reject"), "point": c.get("point"),
                  "twoleg": out[prim].get("twoleg", {}).get("p_holm")}, indent=1))
