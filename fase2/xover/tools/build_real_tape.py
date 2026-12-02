#!/usr/bin/env python3
"""Build real-data tapes (npz MarketTape) of 6 h windows from the Binance capture; existing outputs are skipped.

Usage: python tools/build_real_tape.py OUTDIR TOKEN [TOKEN ...]      (TOKEN = window start, e.g. 20261015T06Z)
Output: OUTDIR/<token>.npz, one JSON progress line per tape. Needs the capture (see xover/tape/real.py: XOVER_SPOT_VIEW,
XOVER_PERP_DIRS); the capture is not redistributed. Never reads data at or after the seal date."""
import json, sys, time
from pathlib import Path
from xover.tape.real import build_window, load_snapshots

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
snaps = load_snapshots()
for tok in sys.argv[2:]:
    dst = out / f"{tok}.npz"
    if dst.exists():
        continue
    t0 = time.time()
    tp = build_window(tok, snaps)
    tp.meta["hash"] = tp.content_hash()
    tp.save(dst)
    v = float(tp.valid.mean())
    print(json.dumps({"window": tok, "s": round(time.time() - t0, 1), "steps": tp.n_steps, "book_rows": int(len(tp.bk_k)),
                      "trades": int(len(tp.tr_t)), "perp": int(len(tp.pp_t)), "valid": round(v, 4),
                      "gaps": len(tp.meta["provenance"]["gaps"])}), flush=True)
