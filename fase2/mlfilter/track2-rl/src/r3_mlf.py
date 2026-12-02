"""Run one harness entry (MLF wrapper + filter spec, exactly as the official evaluation builds it) in R3 on a
development window, writing only under track2-rl/runs. Metrics as xover.campaign.jobs.r3_window.

    python src/r3_mlf.py --entries runs/dev/entries.json --name t2_T5 --token 20261006T12Z [--duration 21600]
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
import xover.env.bridge as XB  # noqa: E402
from mlfcommon import wrapper  # noqa: E402,F401
from mlfcommon.dataset import base_specs  # noqa: E402
from mlfcommon.devreplay import mlf_spec  # noqa: E402
from xover.analysis.metrics import run_metrics  # noqa: E402
from xover.env.bridge import BridgeEnv  # noqa: E402
from xover.features import FeaturePipeline  # noqa: E402
from xover.sdk import StrategyHost, make_strategy  # noqa: E402

XB.SCRATCH = C.RUNS / "r3_work"
START_NS = 600 * 10**9


def run(entry: dict, name: str, token: str, duration_s: int) -> dict:
    C.check_dev(token)
    seed = next(w["seed"] for w in C.dev_windows() if w["token"] == token)
    spec = mlf_spec(entry, base_specs())
    work = C.RUNS / "r3_work" / f"{token}_{name}"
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
    m = run_metrics(res.to_json(), mid, C.FEES_FULL, START_NS, float(L["mkt_volume"]), None)
    out = {"env": "R3", "entry": name, "window": token, "seed": seed, "duration_s": duration_s, "spec": spec,
           "counters": res.counters, "host": res.host,
           "market": {k_: v for k_, v in res.market.items() if k_ != "light"}, "metrics": m, "wall_s": wall,
           "summary": strat.summary, "fills": res.fills}
    shutil.rmtree(work, ignore_errors=True)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--entries", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--token", required=True)
    ap.add_argument("--duration", type=int, default=21600)
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    ent = json.loads(Path(a.entries).read_text())[a.name]
    r = run(ent, a.name, a.token, a.duration)
    out = Path(a.out) if a.out else C.RUNS / "r3_dev" / f"{a.token}_{a.name}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(r, default=float))
    r2 = {k: v for k, v in r.items() if k != "fills"}
    print(json.dumps(r2, default=float))


if __name__ == "__main__":
    main()
