"""R3-shadow tapes and R3sh2 event datasets for a subset of DEVELOPMENT windows (<= 15 Oct), to measure the
sim/real shift of the filter before freezing. Never run on evaluation windows (guarded by mlfcommon.dataset.guard).

  python scripts/make_shadows.py TOKEN [TOKEN ...]

Per window: BridgeEnv.run_shadow (observe mode, full tape) -> runs/shadow/tapes/<token>.npz, then the harness's own
record+label pass with R2 rules on that tape (= R3sh2) -> runs/shadow/events/<token>.parquet and bars/<token>.npz.
All scratch lives under track1-deep/scratch (nothing is written into the xover tree). Needs the xover SDK on
PYTHONPATH, the R3 bridge binary (XOVER_R3_BIN) and the development tapes (XOVER_DATA); none is redistributed.
"""
from __future__ import annotations

import json
import shutil
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
import xover.env.bridge as XB  # noqa: E402

XB.SCRATCH = ROOT / "scratch" / "bridge"
from xover.env.bridge import BridgeEnv  # noqa: E402
from xover.tape.sim import read_full  # noqa: E402
from xover.tape.tape import MarketTape  # noqa: E402

from mlfcommon import dataset as DS  # noqa: E402
from mlfcommon.events import BASES  # noqa: E402

OUT = ROOT / "runs" / "shadow"
DUR = 21600


def shadow_tape(tok: str, seed: int) -> MarketTape:
    dst = OUT / "tapes" / f"{tok}.npz"
    if dst.exists():
        return MarketTape.load(dst)
    work = ROOT / "scratch" / f"shadow_{tok}"
    shutil.rmtree(work, ignore_errors=True)
    be = BridgeEnv(tok, seed, work=work, use_cpu_semaphore=False)
    t0 = time.time()
    rd = be.run_shadow()
    man = json.loads((rd / "manifest.json").read_text())
    tp = read_full(rd, tok, seed, DUR * 10**9)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tp.save(dst)
    (OUT / "tapes" / f"{tok}.json").write_text(json.dumps({"window": tok, "seed": seed, "log_hash": man.get("log_hash"),
                                                           "wall_s": round(time.time() - t0, 1)}))
    shutil.rmtree(work, ignore_errors=True)
    return tp


def events(tok: str, seed: int, period: str, tp: MarketTape):
    import pyarrow as pa
    import pyarrow.parquet as pq
    dst = OUT / "events" / f"{tok}.parquet"
    if dst.exists():
        return
    recs, bars, _ = DS.run_record(tp, seed)
    tabs = []
    for b in BASES:
        if not recs[b]:
            continue
        c = DS.label(recs[b], bars, b)
        n = len(c["eid"])
        c = {"window": np.array([tok] * n), "day": np.array([tok[:8]] * n), "period": np.array([period] * n),
             "seed": np.full(n, seed, np.int32), "base": np.array([b] * n), "env": np.array(["R3sh2"] * n), **c}
        tabs.append(pa.table(c))
    dst.parent.mkdir(parents=True, exist_ok=True)
    (OUT / "bars").mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.concat_tables(tabs), dst, compression="zstd")
    np.savez_compressed(OUT / "bars" / f"{tok}.npz", **bars)
    print(json.dumps({"window": tok, "events": {b: len(recs[b]) for b in BASES}}), flush=True)


def main(tokens):
    wins = {w["token"]: w for w in DS.dev_windows()}
    for tok in tokens:
        DS.guard(tok)
        w = wins[tok]
        t0 = time.time()
        tp = shadow_tape(tok, w["seed"])
        events(tok, w["seed"], w["period"], tp)
        print(json.dumps({"window": tok, "done_s": round(time.time() - t0, 1)}), flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
