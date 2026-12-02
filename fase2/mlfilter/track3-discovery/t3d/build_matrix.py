"""Build the full feature matrix (order `features.ALL`) of the development events of one base and save it to
`<MLFILTER_ROOT>/track3-discovery/cache/<base>.npz` together with the labels needed to evaluate policies.

    python -m t3d.build_matrix T5 [--parts DIR]

Input: the harness development event set (`mlfcommon.data.DEV`/`parts/*.parquet`, or the merged `events.parquet`) and
the 100 ms context bars of each window. Output: `<base>.npz` (features X, window/time/side ids, hold, gross and net PnL
per fee table, markouts, triple-barrier labels) and `<base>.meta.json` (event count, NaN rate per feature).
Derived features are computed event by event with `features.derived` on `mlfcommon.data.context` (the same function
and input as the online filter). Only development windows (<= 20261015) are read; anything later raises.
The cache is derived from market data and is not redistributed (git-ignored).
"""
from __future__ import annotations

import argparse
import glob
import json
import sys
import time
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

from mlfcommon import data as MD
from mlfcommon.events import FEATURES

from .features import ALL, CTX_S, DERIVED, SessionState, derived, full_vector
from .search import CACHE

DEV = MD.DEV
PARTS = DEV / "parts"
FEES = ("vip9", "retail", "lp_rebate", "zero")
FWD = ("0.5", "1", "2", "5", "10", "30", "60")


MERGED = DEV / "events.parquet"


def load_base(base: str, parts: Path = PARTS) -> dict:
    """Load all event columns of `base` as a dict of lists; refuses non-development windows."""
    files = sorted(glob.glob(str(parts / "*.parquet"))) if parts.exists() else [str(MERGED)]
    cols = {}
    for f in files:
        t = pq.read_table(f, filters=[("base", "==", base)])
        d = t.to_pydict()
        for k, v in d.items():
            cols.setdefault(k, []).extend(v)
    bad = sorted({w for w in cols["window"] if w[:8] > "20261015"})
    if bad:
        raise PermissionError(f"non-development windows in the event set: {bad[:3]}")
    return cols


def build(base: str, parts: Path = PARTS):
    """Compute the feature matrix and labels of `base` and write the cache files."""
    t0 = time.time()
    c = load_base(base, parts)
    n = len(c["eid"])
    windows = sorted(set(c["window"]))
    widx = {w: i for i, w in enumerate(windows)}
    win = np.array([widx[w] for w in c["window"]], np.int32)
    t_ns = np.array(c["t_ns"], np.int64)
    bar_k = np.array(c["bar_k"], np.int64)
    side = np.array(c["side"], np.int8)
    X31 = np.column_stack([np.array(c[f"f_{f}"], np.float64) for f in FEATURES])
    q_same = np.array(c["q_touch_same"], np.float64)
    q_opp = np.array(c["q_touch_opp"], np.float64)
    X = np.full((n, len(ALL)), np.nan, np.float32)
    # time order within each window to rebuild the session state (last event of the base)
    order = np.lexsort((t_ns, win))
    cur_w, st = -1, None
    for j, i in enumerate(order):
        if win[i] != cur_w:
            cur_w, st = win[i], SessionState()
        ls, ld = st.before(int(t_ns[i]), int(side[i]))
        st.after(int(t_ns[i]), int(side[i]))
        ctx = MD.context(windows[win[i]], int(bar_k[i]), CTX_S)
        der = derived(ctx, int(side[i]), X31[i], ls, ld, float(q_same[i]), float(q_opp[i]))
        X[i] = full_vector(X31[i], der, int(side[i]))
        if j % 100000 == 0 and j:
            print(f"{base}: {j}/{n} events, {time.time() - t0:.0f} s", flush=True)
    out = {"X": X, "win": win, "t_ns": t_ns, "bar_k": bar_k, "side": side, "eid": np.array(c["eid"], np.int32),
           "hold_s": np.array(c["exec_hold_s"], np.float64), "gross_bp": np.array(c["exec_gross_bp"], np.float64),
           "avail": np.array(c["avail_unfiltered"], np.int8),
           "exit_cond": np.array([e == "cond" for e in c["exec_exit"]], np.int8),
           "windows": np.array(windows), "days": np.array([w[:8] for w in windows]),
           "period": np.array([c["period"][c["window"].index(w)] for w in windows]),
           "features": np.array(ALL)}
    for fee in FEES:
        out[f"net_{fee}"] = np.array(c[f"net_bp_{fee}"], np.float64)
    for h in FWD:
        out[f"fwd_{h}"] = np.array(c[f"fwd_{h}s_bp"], np.float64)
    for k in c:
        if k.startswith("tb_"):
            out[k] = np.array(c[k])
    CACHE.mkdir(exist_ok=True)
    np.savez_compressed(CACHE / f"{base}.npz", **out)
    nan_rate = {f: float(np.isnan(X[:, i]).mean()) for i, f in enumerate(ALL)}
    meta = {"base": base, "n_events": int(n), "n_windows": len(windows), "wall_s": round(time.time() - t0, 1),
            "nan_rate": nan_rate}
    (CACHE / f"{base}.meta.json").write_text(json.dumps(meta, indent=1))
    print(json.dumps({k: v for k, v in meta.items() if k != "nan_rate"}))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Build the development feature matrix cache for one base (T3, T4 or T5).")
    ap.add_argument("base", help="signal base: T3, T4 or T5")
    ap.add_argument("--parts", default=str(PARTS), help="directory of event parquet parts (default: <DEV>/parts)")
    a = ap.parse_args()
    build(a.base, Path(a.parts))
