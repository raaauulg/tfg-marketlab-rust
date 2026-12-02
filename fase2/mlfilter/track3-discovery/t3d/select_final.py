"""Final candidates per base: gathers the elites of the "all" jobs (input run r3 = exact A0 action, and ra1 per
action), ranks them by the search fitness (VIP9 mean net PnL per executed trade, shrunk, minus 0.25 * C) and
computes for each the net PnL per window (VIP9, zero, lp_rebate) with a day-bootstrap CI, accepted and executed
events per window, gross per trade and fill rate.

    python -m t3d.select_final [--runs ra1] [--top 12] [--min-exec 1.0] [--bases T3,T4,T5]

Output: table on stdout and `runs/final/candidates_<runs>.json`. Development data only.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from .actions_offline import MENU, ActionLabels
from .rules import evaluate, from_json
from .search import RUNS
from .search_actions import action_eventset
from .stats import day_bootstrap


def candidates(base: str, runs: list, top: int, min_exec: float) -> list:
    """Top `top` distinct (action, rule) candidates of `base` with at least `min_exec` executed trades per window."""
    L = ActionLabels(base)
    X = L.X
    cands = []
    for run in runs:
        for d in sorted((RUNS / run / base).glob("*/all/job.json")):
            aname = d.parent.parent.name
            if aname not in MENU:
                continue
            j = json.loads(d.read_text())
            for e in j["elites"]:
                cands.append((aname, e))
    # also the corrected input run (r4 = action A0 with exact labels)
    j4 = RUNS / "r4" / base / "all" / "job.json"
    if j4.exists():
        for e in json.loads(j4.read_text())["elites"]:
            cands.append(("A0_mkt", e))
    seen = set()
    rows = []
    for aname, e in cands:
        key = (aname, e["rule"])
        if key in seen:
            continue
        seen.add(key)
        rows.append((aname, e))
    # fitness recomputed with the corrected labels (comparable across runs and actions): VIP9 mean net PnL per
    # executed trade shrunk towards the action mean (k = 100), minus 0.25 * C
    cache = {}
    scored = []
    for aname, e in rows:
        if (aname, "vip9") not in cache:
            cache[(aname, "vip9")] = action_eventset(L, MENU[aname], "vip9")
        es, traded, net, gross, mi, mo = cache[(aname, "vip9")]
        mu0 = float(net[traded].mean())
        mask = evaluate(from_json(e["json"]), X)
        pnl, cnt = es.pnl(mask)
        fit = (pnl.sum() + 100.0 * mu0) / (cnt.sum() + 100.0) - 0.25 * e["C"]
        scored.append((fit, aname, e, mask))
    scored.sort(key=lambda r: -r[0])
    out = []
    for fit, aname, e, mask in scored:
        if len(out) >= top:
            break
        res = {"base": base, "action": aname, "rule": e["rule"], "json": e["json"], "C": e["C"], "fitness": float(fit),
               "fitness_search": e["fitness"]}
        skip = False
        for fee in ("vip9", "zero", "lp_rebate"):
            if (aname, fee) not in cache:
                cache[(aname, fee)] = action_eventset(L, MENU[aname], fee)
            es, traded, net, gross, mi, mo = cache[(aname, fee)]
            pnl, cnt = es.pnl(mask)
            if fee == "vip9" and cnt.mean() < min_exec:
                skip = True
                break
            b = day_bootstrap(pnl, es.days, B=4000)
            acc = mask & traded
            res[fee] = {"mean": b["mean"], "lo": b["lo"], "hi": b["hi"], "lcb1": float(pnl.mean() - pnl.std(ddof=1) / np.sqrt(len(pnl))),
                        "exec_per_win": float(cnt.mean()), "acc_per_win": float(mask.sum() / es.n_win),
                        "p_fill": float(acc.sum() / max(1, mask.sum())),
                        "gross_per_trade": float(np.nanmean(gross[acc])) if acc.any() else float("nan"),
                        "net_per_trade": float(np.nanmean(net[acc])) if acc.any() else float("nan")}
        if not skip:
            out.append(res)
    return out


def main():
    ap = argparse.ArgumentParser(description="Rank final (rule, action) candidates per base (see module docstring).")
    ap.add_argument("--runs", default="ra1", help="comma-separated action-search runs to gather elites from")
    ap.add_argument("--top", type=int, default=12, help="candidates kept per base")
    ap.add_argument("--min-exec", type=float, default=1.0, help="minimum executed trades per window (VIP9)")
    ap.add_argument("--bases", default="T3,T4,T5", help="comma-separated bases")
    a = ap.parse_args()
    allres = {}
    for base in a.bases.split(","):
        res = candidates(base, a.runs.split(","), a.top, a.min_exec)
        allres[base] = res
        print(f"== {base}: candidates by fitness (>= {a.min_exec} executed/window)")
        print("fitness | action | C | exec/w (acc/w, fill) | gross/trade | VIP9 mean [CI] (LCB1) | zero mean | lp mean | rule")
        for r in res:
            v, z, lp = r["vip9"], r["zero"], r["lp_rebate"]
            print(f"{r['fitness']:+.2f} | {r['action']:16s} | {r['C']} | {v['exec_per_win']:5.1f} ({v['acc_per_win']:5.1f}, {v['p_fill']:.2f}) | "
                  f"{v['gross_per_trade']:+.2f} | {v['mean']:+7.1f} [{v['lo']:+.1f}, {v['hi']:+.1f}] ({v['lcb1']:+.1f}) | {z['mean']:+7.1f} | {lp['mean']:+7.1f} | {r['rule'][:80]}")
    (RUNS / "final").mkdir(exist_ok=True)
    (RUNS / "final" / f"candidates_{a.runs.replace(',', '_')}.json").write_text(json.dumps(allres, indent=1, default=float))


if __name__ == "__main__":
    main()
