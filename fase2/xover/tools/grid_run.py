#!/usr/bin/env python3
"""Calibration-period parameter selection: every grid variant of configs/study.yaml (+ A1 candidates) in R2 (and R1,
for the record only) on one calibration window. grid_run.py TOKEN [TOKEN ...]  -> runs/calib/grid/<token>.jsonl"""
import json
import sys
from pathlib import Path

from xover.campaign import jobs, study as S

st = S.load(frozen=None)
cal = json.loads(Path("runs/calib/cal.json").read_text())
st["frozen"] = {"impact": cal["impact_params_main"]}
cv = {"M3a": {"kI_bp": cal["kI_bp"]}, "M3b": {"kI_bp": cal["kI_bp"]}, "T2": {"vpin_min": cal["vpin_quantiles"]["p80"]},
      "T4": {"beta": cal["hy"]["0.3"]["beta"]},
      "T6": {"model": str(Path(cal["t6"]["path"]).resolve()), "model_sha256": cal["t6"]["sha256"]}}
entries = {}
for name, spec in S.grid_specs(st, cv):
    key = name + "|" + json.dumps({k: spec["params"][k] for k in sorted(st["strategies"][name]["grid"])}, sort_keys=True)
    entries[key] = spec
for p in (1e-4, 3e-4, 1e-3, 3e-3):                         # A1 rotation candidates (matched to the takers afterwards)
    entries[f"A1|{p}"] = {"name": "A1", "params": {"p_entry": p, "H_s": 30.0}}
entries["A0"] = {"name": "A0", "params": {}}
entries["A2"] = {"name": "A2", "params": {}}
seeds = {w["token"]: w["seed"] for w in st["windows"]["calibration"]}
for tok in sys.argv[1:]:
    assert tok in seeds, f"{tok} is not a calibration window"
    n = jobs.replay_window(st, tok, seeds[tok], ["R2", "R1"], entries, Path("runs/calib/grid") / f"{tok}.jsonl")
    print(json.dumps({"window": tok, "rows": n}), flush=True)
