#!/usr/bin/env python3
"""Annex cost (docs/fase2/PREREG.md §10): R3 stepping cost at decision grids 1/10/50/100 ms with a 1 ms constant latency.
Runs MINUTES of a pilot window per grid (A0 = every step is an IPC round trip; 'sleepy' = event-driven, sleeps
100 ms unless trades / L1 change) and extrapolates linearly to a 6 h window. annex_cost.py TOKEN MINUTES"""
import json
import sys
import time

from xover.campaign import study as S
from xover.env.bridge import BridgeEnv
from xover.features import FeaturePipeline
from xover.sdk import WAKE_L1, WAKE_TRADES, Strategy, StrategyHost, make_strategy


class Sleepy(Strategy):
    name = "sleepy"
    defaults = {}

    def on_step(self, obs):
        self.sleep_ns, self.wake_mask = 100_000_000, WAKE_TRADES | WAKE_L1
        return []


tok, minutes = sys.argv[1], int(sys.argv[2])
st = S.load()
seed = {w["token"]: w["seed"] for w in st["windows"]["pilot"]}[tok]
out = []
for grid in (100, 50, 10, 1):
    for kind in ("A0", "sleepy"):
        strat = make_strategy({"name": "A0", "params": {}}) if kind == "A0" else Sleepy()
        be = BridgeEnv(tok, seed, duration_s=minutes * 60, grid_ms=grid, latency_ms=1.0, use_cpu_wrapper=False)  # lock-step: only one of the two processes is active at a time, so one CPU budget suffices
        h = StrategyHost(strat, pipeline=FeaturePipeline())
        t0 = time.time()
        r = be.run(h)
        wall = time.time() - t0
        row = {"grid_ms": grid, "kind": kind, "minutes": minutes, "wall_s": wall, "ipc_frames": r.host["ipc_frames"],
               "python_s": r.host["python_s"], "log_hash": r.market["log_hash"],
               "est_6h_wall_min": wall * 360 / minutes / 60}
        print(json.dumps(row), flush=True)
        out.append(row)
json.dump(out, open(f"runs/annex_cost_{tok}.json", "w"), indent=1)
