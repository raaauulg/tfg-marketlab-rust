#!/usr/bin/env python3
"""Split-half reliability of the R1 / R2 rankings on the pilot (headline set and full set), sigma_w / sigma_b, and
the implied number of windows for reliability 0.8. Writes runs/pilot/report.json."""
import json
import math
from pathlib import Path

import numpy as np

from xover.analysis import ranking as R
from xover.campaign import study as S

st = S.load()
prim = st["fees"]["primary"]
rows = [json.loads(x) for p in sorted(Path("runs/pilot").glob("2026*.jsonl")) for x in p.read_text().splitlines()]
wins = sorted({r["window"] for r in rows})
ents = list(S.frozen_specs(st))
out = {"windows": len(wins), "days": len({w[:8] for w in wins})}
for fee in S.fees(st):
    out[fee] = {}
    for env in ("R1", "R2"):
        X = np.full((len(ents), len(wins)), np.nan)
        for r in rows:
            if r["env"] == env and r["entry"] in ents:
                X[ents.index(r["entry"]), wins.index(r["window"])] = r["metrics"][f"net_bp[{fee}]"]
        hl = [ents.index(s) for s in st["headline"]]
        sh_h, sh_f = R.split_half(X[hl], wins), R.split_half(X, wins)
        r_ = sh_h["sigma_w_over_sigma_b"]
        out[fee][env] = {"headline": sh_h, "full": sh_f, "W_for_rel_0.8_headline": 4 * r_ ** 2 if math.isfinite(r_) else None,
                         "means": dict(zip(ents, np.nanmean(X, 1).tolist()))}
    m1 = np.array([out[fee]["R1"]["means"][s] for s in st["headline"]])
    m2 = np.array([out[fee]["R2"]["means"][s] for s in st["headline"]])
    out[fee]["rho_R1_R2_headline"] = R.spearman(m1, m2)
p0 = {}
for r in rows:
    if r["entry"] == "P0":
        p0.setdefault(r["window"], {})[r["env"]] = r["metrics"].get("perp_gross_usdt")
out["P0_identical_all_windows"] = all(len(set(v.values())) == 1 for v in p0.values())
Path("runs/pilot/report.json").write_text(json.dumps(out, indent=1))
print(json.dumps({f: {e: {"sb": out[f][e]["headline"]["spearman_brown"], "W08": out[f][e]["W_for_rel_0.8_headline"]}
                      for e in ("R1", "R2")} for f in S.fees(st)}, indent=1))
print("rho R1-R2 (vip9):", out[prim]["rho_R1_R2_headline"], " P0 identical:", out["P0_identical_all_windows"])
