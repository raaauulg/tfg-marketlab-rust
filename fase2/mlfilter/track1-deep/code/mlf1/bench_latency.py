"""Latency of DeepFilter.decide() per call on one CPU thread, on real events of one development window.

  python -m mlf1.bench_latency artifacts/<name> [WINDOW] [N]

Builds SignalEvent objects exactly as the wrapper does (features from the dataset, context from the bars through a
ContextRecorder-equivalent window) and times decide(). Reports p50/p95/p99 and the acceptance rate.
"""
from __future__ import annotations

import hashlib
import json
import random
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

import mlfcommon.data as MD
from mlfcommon.events import FEATURES, SignalEvent
from mlfcommon.filter import load_filter

ROOT = Path(__file__).resolve().parents[2]


class _Ctx:
    """Offline stand-in for ContextRecorder.window: serves mlfcommon.data.context for a fixed (window, bar_k)."""

    def __init__(self, window, bar_k):
        self.w, self.k = window, bar_k

    def window(self, n_bars, upto=None):
        return MD.context(self.w, self.k, n_bars / 10.0)


def spec_for(art_dir: Path) -> dict:
    mod = ROOT / "code" / "mlf1" / "filter_deep.py"
    sha = lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
    return {"module": str(mod), "sha256": sha(mod), "class": "DeepFilter", "params": {},
            "artifacts": {"model": {"path": str(art_dir / "model.pt"), "sha256": sha(art_dir / "model.pt")},
                          "meta": {"path": str(art_dir / "meta.json"), "sha256": sha(art_dir / "meta.json")}}}


def main(art_dir: str, window: str | None = None, n: int = 3000):
    art = Path(art_dir).resolve()
    meta = json.loads((art / "meta.json").read_text())
    df = pd.read_parquet(MD.DEV / "events.parquet")
    df = df[df["base"] == meta["base"]]
    window = window or sorted(df["window"].unique())[0]
    g = df[df["window"] == window].sort_values("t_ns").head(n)
    flt = load_filter(spec_for(art), random.Random(0))
    flt.reset({"seed": 0, "duration_s": 21600, "base": meta["base"], "fees": {}, "clip_lots": 10000})
    X = g[[f"f_{f}" for f in FEATURES]].to_numpy(np.float64)
    sizes = []
    for i, (t, k, side, sig) in enumerate(zip(g["t_ns"], g["bar_k"], g["side"], g["f_sig"])):
        ev = SignalEvent(meta["base"], int(t), int(side), X[i], float(sig), 10000, None, _Ctx(window, int(k)), i)
        d = flt.decide(ev)
        sizes.append(float(getattr(d, "size", d)) if not isinstance(d, float) or d else d)
    lat = flt.latency_summary()
    out = {"artifact": str(art), "window": window, "n": len(sizes), "accept_rate": float(np.mean(np.array(sizes) > 0)),
           "mean_size": float(np.mean(sizes)), **lat, "n_params": meta.get("n_params"), "ctx_bars": meta.get("ctx_bars")}
    print(json.dumps(out, indent=1))
    (art / "latency.json").write_text(json.dumps(out, indent=1))
    return out


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None, int(sys.argv[3]) if len(sys.argv) > 3 else 3000)
