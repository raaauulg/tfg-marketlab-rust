"""Edge map of the v2 arms (execution type per leg x hold) on the development windows.

Per base and arm: offered events, fill rate (entry), mean gross per offered event and per filled trade, mean net per
offered event at VIP9 / zero / lp_rebate / retail with day-block bootstrap CIs, and the same-arm oracle ceiling
(sum over events of max(0, net) per window, VIP9). Reads runs/dataset/dev_v2.npz; writes runs/analysis/v2_edge.json.

    python src/analyze_v2.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402
import dataset_v2 as D2  # noqa: E402

OUT = C.RUNS / "analysis" / "v2_edge.json"


def day_ci(vals, days, B=2000, seed=1):
    ud = np.unique(days)
    s = np.array([np.nansum(vals[days == d]) for d in ud])
    n = np.array([np.isfinite(vals[days == d]).sum() for d in ud])
    rng = np.random.default_rng(seed)
    reps = []
    for _ in range(B):
        i = rng.integers(0, len(ud), len(ud))
        reps.append(s[i].sum() / max(1, n[i].sum()))
    return float(s.sum() / max(1, n.sum())), float(np.percentile(reps, 2.5)), float(np.percentile(reps, 97.5))


def main():
    d = D2.load()
    arms = d["info"]["arms"]
    g, mk, tk, fl, meta = d["g"], d["u_mk"], d["u_tk"], d["filled"], d["meta"]
    nets = {name: g - (fs["maker_bp"] * mk + fs["taker_bp"] * tk) for name, fs in C.FEES.items()}
    days = meta[:, 1].astype(int)
    win = meta[:, 0].astype(int)
    res = {"arms": arms, "bases": {}}
    for s, base in enumerate(C.SIGNALS):
        m = meta[:, 3].astype(int) == s
        nw = len(np.unique(win[m]))
        rows = {}
        print(f"\n== {base}: {m.sum()} events, {nw} windows   (mean per OFFERED event, bp of clip notional)")
        print(f"  {'arm':10s} {'fill':>5s} {'gross/ev':>9s} {'gross|fill':>10s} {'net vip9 [CI]':>24s} {'net zero':>9s} {'net lp_reb':>10s} {'oracle vip9/w':>13s}")
        for a, name in enumerate(arms):
            ga = g[m, a]
            ok = np.isfinite(ga)
            filled = fl[m, a] > 0
            fill_rate = float(filled[ok].mean()) if ok.any() else float("nan")
            g_ev = float(np.nanmean(ga))
            g_fill = float(np.nanmean(ga[filled])) if filled.any() else float("nan")
            nv, lo, hi = day_ci(nets["vip9"][m, a], days[m])
            nz = float(np.nanmean(nets["zero"][m, a]))
            nl = float(np.nanmean(nets["lp_rebate"][m, a]))
            nr = float(np.nanmean(nets["retail"][m, a]))
            orc = float(np.sum(np.maximum(0, np.nan_to_num(nets["vip9"][m, a]))) / nw)
            rows[name] = {"fill_rate": fill_rate, "gross_per_event": g_ev, "gross_per_filled": g_fill,
                          "net_vip9": nv, "net_vip9_ci": [lo, hi], "net_zero": nz, "net_lp_rebate": nl, "net_retail": nr,
                          "oracle_vip9_per_window": orc, "n_ok": int(ok.sum())}
            print(f"  {name:10s} {fill_rate:5.2f} {g_ev:+9.3f} {g_fill:+10.3f} {nv:+8.3f} [{lo:+.3f},{hi:+.3f}] {nz:+9.3f} {nl:+10.3f} {orc:+13.1f}")
        res["bases"][base] = rows
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
