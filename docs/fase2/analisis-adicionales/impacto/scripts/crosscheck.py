"""Independent second path for the main figures (PROTOCOLO.md, verificación cruzada).
- Own executions taken from the market tape (trades.i64 rows flagged own = 1), NOT from the bridge fill list.
- Arrival and post-trade mids looked up by step number k in the raw L1 rows (no forward fill, no dense index).
Compares IS and the paired impact at the end and at +60 s / +300 s with tablas/observaciones.csv; writes
tablas/verificacion_cruzada.csv and prints 5 cases in full for the hand review.
Usage: uv run -q --with numpy --with pandas python -I scripts/crosscheck.py"""
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

HERE = Path(__file__).resolve().parents[1]
RAW = HERE / "_raw" / "runs"


def mid_at(l1, k):
    r = l1[l1[:, 0] == k]
    if len(r) == 0 or r[0, 1] < 0 or r[0, 3] < 0:
        # walk back to the last two-sided row (same convention as the main path, written independently)
        rr = l1[(l1[:, 0] <= k) & (l1[:, 1] >= 0) & (l1[:, 3] >= 0)]
        return (rr[-1, 1] + rr[-1, 3]) / 2.0
    return (r[0, 1] + r[0, 3]) / 2.0


def main():
    obs = pd.read_csv(HERE / "tablas" / "observaciones.csv")
    out = []
    ctl_cache = {}
    for _, o in obs.iterrows():
        ud = RAW / o.unit
        if o.unit not in ctl_cache:
            ctl_cache[o.unit] = np.load(ud / "ctl.npz")["l1"]
        cl1 = ctl_cache[o.unit]
        z = np.load(ud / f"{o.run}.npz")
        l1, tr = z["l1"], z["trades"]
        own = tr[tr[:, 4] == 1]
        side = int(o.side)
        q = own[:, 2].astype(float)
        # own trades on the tape carry the aggressor side of the order
        assert np.all(own[:, 3] == side), o.run
        k0 = int(round(o.t_ins_s * 10))
        arr = mid_at(cl1, k0)
        vwap = (own[:, 1] * q).sum() / q.sum()
        is2 = 1e4 * side * (vwap - arr) / arr
        kend = int(np.ceil(own[:, 0].max() / 1e8))
        res = {"run": o.run, "unit": o.unit, "is_bp": o.is_bp, "is_bp_2": is2, "Q_btc": o.Q_exec_btc,
               "Q_btc_2": q.sum() * 1e-5}
        for lab, h in (("I_fin_bp", 0), ("I_60s_bp", 60), ("I_300s_bp", 300)):
            k = kend + 10 * h
            if k <= l1[-1, 0] and k <= cl1[-1, 0]:
                res[lab] = o[lab]
                res[lab + "_2"] = 1e4 * side * (mid_at(l1, k) - mid_at(cl1, k)) / arr
        out.append(res)
    d = pd.DataFrame(out)
    d.to_csv(HERE / "tablas" / "verificacion_cruzada.csv", index=False)
    rep = {}
    for c in ("is_bp", "Q_btc", "I_fin_bp", "I_60s_bp", "I_300s_bp"):
        diff = (d[c] - d[c + "_2"]).abs()
        rep[c] = {"n": int(diff.notna().sum()), "max_abs_dif": float(diff.max()), "n_dif_gt_1e-6": int((diff > 1e-6).sum())}
    print(json.dumps(rep, indent=1))
    # 5 cases for the hand review: fixed choice (first unit, t=1080, I 1 BTC buy; I 30 BTC sell; T 3 BTC buy; T 30 BTC
    # sell; I 0.001 BTC buy)
    u0 = obs.unit.iloc[0]
    for name in ("t1080_I_100000_b", "t1080_I_3000000_s", "t1080_T_300000_b", "t1080_T_3000000_s", "t1080_I_100_b"):
        r = obs[(obs.unit == u0) & (obs.run == name)]
        if len(r):
            print("CASO", u0, name, r[["is_bp", "I_pico_bp", "I_fin_bp", "I_1s_bp", "I_10s_bp", "I_60s_bp", "I_300s_bp",
                                       "Q_exec_btc", "n_children", "dur_exec_s", "prof20_btc"]].round(4).to_dict("records")[0])


if __name__ == "__main__":
    main()
