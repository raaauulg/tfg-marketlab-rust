#!/usr/bin/env python3
"""Per-window calibration inputs: calib_window.py MODE OUTDIR TOKEN [TOKEN ...]
MODE = cal: impact events + feature extraction + HY terms (calibration period only)
MODE = events: impact events only (pilot, for the out-of-sample check of the impact fit)."""
import json
import sys
import time
from pathlib import Path

import numpy as np

from xover.calib import extract as ex
from xover.calib import impact as im
from xover.tape.tape import MarketTape

mode, out = sys.argv[1], Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
for tok in sys.argv[3:]:
    dst = out / f"{tok}.npz"
    if dst.exists():
        continue
    t0 = time.time()
    tp = MarketTape.load(Path("cache/tapes/real") / f"{tok}.npz")
    ev = im.window_events(tp)
    d = {f"ev_{k}": v for k, v in ev.items()}
    d.update({f"ag_{k}": v for k, v in im.aggression_events(tp).items()})
    if mode == "cal":
        e = ex.extract(tp, vpin_bucket_lots=2_000_000)
        d.update({"fx_t": e["t"], "fx_X": e["X"], "fx_aux": e["aux"]})
        for D in (0.3, 1.0):
            d[f"hy_{D}"] = np.array(ex.hy_beta_terms(tp, D))
    tmp = out / f"{tok}.tmp.npz"
    np.savez_compressed(tmp, **d)
    tmp.rename(dst)
    print(json.dumps({"window": tok, "mode": mode, "s": round(time.time() - t0, 1), "events": int(len(ev["x"]))}), flush=True)
