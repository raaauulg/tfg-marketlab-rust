"""Consolidated development dataset for offline learning (dev windows only).

Rows = signal events (free-run cadence, see extract_events.py). Columns:
  X        (n, d) float32  features the strategy knows at the event. Directional features are multiplied by the
                           signal side ("in the direction of the signal"), so one model serves buys and sells.
  g        (n, A) float32  gross round-trip PnL (bp of ref) of every ARM (fixed horizons then reversal horizons)
  fee_unit (n, A) float32  (entry + exit price) / ref: the fee of a round trip is taker_bp * fee_unit
  kx       (n, A) int32    exit step of every arm
  meta: win (window index), day (yyyymmdd int), k, sig (0,1,2), side, strength, t_s

    python src/dataset.py        (needs runs/events from extract_events.py; writes runs/dataset/dev_events.npz)
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402
import labels as L  # noqa: E402

H = L.HORIZONS_S
ARMS = [(h, False) for h in H] + [(h, True) for h in H]        # 18 arms; arm -1 = skip
ARM_NAMES = [f"H{h}" for h in H] + [f"H{h}rev" for h in H]
VEC = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60", "ret300",
       "gap03", "gap1", "vol", "spread")
DIRECTIONAL = {"imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60",
               "ret300", "gap03", "gap1"}
FEATURES = [f"{v}_dir" if v in DIRECTIONAL else v for v in VEC] + ["strength_dir", "abs_strength", "t_frac",
                                                                     "is_T3", "is_T4", "is_T5"]
OUT = C.RUNS / "dataset" / "dev_events.npz"


def features(ev: dict) -> np.ndarray:
    X = ev["ev_X"].astype(np.float32)
    side = ev["ev_side"].astype(np.float32)[:, None]
    dirmask = np.array([v in DIRECTIONAL for v in VEC])
    Xd = X.copy()
    Xd[:, dirmask] *= side
    st = ev["ev_strength"].astype(np.float32)
    n = len(st)
    t_frac = (ev["ev_k"] / 216000.0).astype(np.float32)
    sig = ev["ev_sig"]
    extra = np.stack([st * side[:, 0], np.abs(st), t_frac, (sig == 0).astype(np.float32),
                      (sig == 1).astype(np.float32), (sig == 2).astype(np.float32)], axis=1)
    return np.concatenate([Xd, extra], axis=1)


def build(tokens=None, out: Path = OUT) -> dict:
    toks = tokens or sorted(p.stem for p in (C.RUNS / "events").glob("*.npz") if not p.stem.endswith(".tmp"))
    Xs, gs, fus, kxs, metas = [], [], [], [], []
    for wi, tok in enumerate(toks):
        ev = L.load_events(tok)
        n = len(ev["ev_k"])
        if n == 0:
            continue
        g = np.full((n, len(ARMS)), np.nan, dtype=np.float32)
        fu = np.full((n, len(ARMS)), np.nan, dtype=np.float32)
        kx = np.zeros((n, len(ARMS)), dtype=np.int32)
        k, side = ev["ev_k"], ev["ev_side"].astype(np.float64)
        pe = L.entry_px(ev, k, side)
        for a, (h, rev) in enumerate(ARMS):
            kxa = L.exit_steps(ev, h, rev)
            kx[:, a] = kxa
            g[:, a] = L.r_gross(ev, kxa)
            px = L.exit_px(ev, np.minimum(kxa, ev["last_k"]), side)
            fu[:, a] = (pe + px) / ev["ref_mid"]
        Xs.append(features(ev)); gs.append(g); fus.append(fu); kxs.append(kx)
        metas.append(np.stack([np.full(n, wi), np.full(n, int(C.day_of(tok))), k, ev["ev_sig"], ev["ev_side"],
                               ev["ev_strength"], k / 10.0], axis=1).astype(np.float64))
    X = np.concatenate(Xs); g = np.concatenate(gs); fu = np.concatenate(fus); kx = np.concatenate(kxs)
    meta = np.concatenate(metas)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez(out, X=X, g=g, fee_unit=fu, kx=kx, meta=meta,
             info=np.frombuffer(json.dumps({"features": FEATURES, "arms": ARM_NAMES, "tokens": toks,
                                            "meta_cols": ["win", "day", "k", "sig", "side", "strength", "t_s"]}).encode(), dtype=np.uint8))
    return {"n": int(len(X)), "windows": len(toks), "path": str(out)}


def load(path: Path = OUT) -> dict:
    z = np.load(path, allow_pickle=False)
    d = {k: z[k] for k in ("X", "g", "fee_unit", "kx", "meta")}
    d["info"] = json.loads(bytes(z["info"]).decode())
    return d


if __name__ == "__main__":
    print(json.dumps(build()))
