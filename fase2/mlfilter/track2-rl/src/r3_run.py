"""Run one strategy spec in R3 (MarketLab agent-based simulation through xover's BridgeEnv) on a DEVELOPMENT window,
writing only under track2-rl/runs. Returns the xover metrics (all fee schedules) computed exactly as in
xover.campaign.jobs.r3_window (mid from the run's own light L1), plus the filter's decision statistics.

    python src/r3_run.py --token 20261006T12Z --spec '{"name":"RLF","params":{"base_only":"T5"}}' --duration 600

Needs the xover R3 bridge binary (XOVER_R3_BIN) and the real tapes (XOVER_DATA). The simulator process may be
throttled with XOVER_CPU_WRAPPER (e.g. `nice -n 19`); the Python side is light (lock-step relay). Run at most two
sessions at a time on a small machine.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

C.one_thread()
import policy  # noqa: E402,F401  (registers RLF)
from xover.analysis.metrics import run_metrics  # noqa: E402
from xover.env.bridge import BridgeEnv  # noqa: E402
from xover.features import FeaturePipeline  # noqa: E402
from xover.sdk import StrategyHost, make_strategy  # noqa: E402

START_NS = 600 * 10**9
WORK = C.RUNS / "r3_work"


def run_r3(token: str, spec: dict, duration_s: int = 21600, tag: str = "", keep_light: bool = False) -> dict:
    C.check_dev(token)
    seed = next(w["seed"] for w in C.dev_windows() if w["token"] == token)
    work = WORK / f"{token}_{tag or make_strategy(spec).spec_hash[:8]}"
    shutil.rmtree(work, ignore_errors=True)
    be = BridgeEnv(token, seed, duration_s=duration_s, grid_ms=100, work=work)
    strat = make_strategy(spec)
    host = StrategyHost(strat, pipeline=FeaturePipeline(), liquidate=True)
    t0 = time.time()
    res = be.run(host)
    wall = time.time() - t0
    L = np.load(res.market["light"])
    l1 = L["l1"]
    mid = np.full(duration_s * 10 + 1, np.nan)
    ok = (l1[:, 1] >= 0) & (l1[:, 3] >= 0)
    k = l1[ok, 0]
    mid[k[k < len(mid)]] = ((l1[ok, 1] + l1[ok, 3]) / 2.0)[k < len(mid)]
    pl = None
    m = run_metrics(res.to_json(), mid, C.FEES_FULL, START_NS, float(L["mkt_volume"]), pl)
    out = {"env": "R3", "window": token, "seed": seed, "spec": res.strategy, "duration_s": duration_s,
           "counters": res.counters, "host": res.host, "market": {k: v for k, v in res.market.items() if k != "light"},
           "metrics": m, "wall_s": wall, "fills": res.fills,
           "filter": strat.stats() if hasattr(strat, "stats") else None}
    if not keep_light:
        shutil.rmtree(work, ignore_errors=True)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--token", required=True)
    ap.add_argument("--spec", required=True)
    ap.add_argument("--duration", type=int, default=21600)
    ap.add_argument("--out", default="")
    ap.add_argument("--tag", default="")
    a = ap.parse_args()
    r = run_r3(a.token, json.loads(a.spec), a.duration, a.tag)
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(r, default=float))
    r2 = dict(r)
    r2.pop("fills")
    print(json.dumps(r2, default=float))


if __name__ == "__main__":
    main()
