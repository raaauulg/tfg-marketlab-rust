#!/usr/bin/env python3
"""Reliability pilot (docs/fase2/PREREG.md §9): frozen entries (+ P0) in R1 and R2 on pilot windows.
pilot_replay.py TOKEN [TOKEN ...] -> runs/pilot/<token>.jsonl. Changes no parameter."""
import json
import sys
from pathlib import Path

from xover.campaign import jobs, study as S

st = S.load()
entries = dict(S.frozen_specs(st))
entries["P0"] = {"name": "P0", "params": st["exploratory"]["P0"]["params"]}
seeds = {w["token"]: w["seed"] for w in st["windows"]["pilot"]}
for tok in sys.argv[1:]:
    assert tok in seeds, f"{tok} is not a pilot window"
    n = jobs.replay_window(st, tok, seeds[tok], ["R1", "R2"], entries, Path("runs/pilot") / f"{tok}.jsonl")
    print(json.dumps({"window": tok, "rows": n}), flush=True)
