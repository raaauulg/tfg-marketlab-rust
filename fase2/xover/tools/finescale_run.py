#!/usr/bin/env python3
"""Fine-scale check real vs sim (annex): finescale_run.py TOKEN [TOKEN ...] (pilot or calibration windows).
For each window: stats of the real tape and of the R3-shadow tape (same window and seed). Output only derived
statistics: runs/finescale/<token>.json. Run from the package root, optionally under tools/cpu_wrapper.sh."""
import json
import shutil
import sys
from pathlib import Path

from xover.analysis.finescale import window_stats
from xover.campaign import study as S
from xover.env.bridge import BridgeEnv
from xover.tape.sim import read_full
from xover.tape.tape import MarketTape

st = S.load(frozen=None)
seeds = {w["token"]: w["seed"] for p in ("calibration", "pilot") for w in st["windows"][p]}
out = Path("runs/finescale")
out.mkdir(parents=True, exist_ok=True)
for tok in sys.argv[1:]:
    dst = out / f"{tok}.json"
    if dst.exists():
        continue
    real = window_stats(MarketTape.load(S.TAPES / f"{tok}.npz"))
    work = S.ROOT / "scratch" / "finescale" / tok
    be = BridgeEnv(tok, seeds[tok], work=work, use_cpu_wrapper=False)
    rd = be.run_shadow()
    sim = window_stats(read_full(rd, tok, seeds[tok], 21600 * 10**9))
    shutil.rmtree(work, ignore_errors=True)
    dst.write_text(json.dumps({"window": tok, "real": real, "sim": sim}, indent=1))
    print(json.dumps({"window": tok, "real_peak_ms": real["hy"]["peak_theta_ms"], "sim_peak_ms": sim["hy"]["peak_theta_ms"],
                      "real_P10ms": real["spot"]["P_gap_lt_10ms"], "sim_P10ms": sim["spot"]["P_gap_lt_10ms"]}), flush=True)
