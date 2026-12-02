"""Summaries of the development checks (PREREG section 4 / DISENO section 4): R3 dev sessions (runs/r3_dev/*.json) and the
pilot devreplay (runs/dev/pilot10/summary.csv).

    python src/summarize_dev_checks.py

Prints markdown tables; writes runs/analysis/dev_checks.json."""
from __future__ import annotations

import glob
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402


def r3_table():
    rows = []
    for f in sorted(glob.glob(str(C.RUNS / "r3_dev" / "*.json"))):
        r = json.load(open(f))
        m, s = r["metrics"], r["summary"]
        rows.append({"window": r["window"], "entry": r["entry"], "wall_min": r["wall_s"] / 60, "events": s["events"],
                     "accepted": s["accepted"], "managed": s["managed"], "passive_entries": s["passive_entries"],
                     "passive_fill": s["passive_entry_fill"], "fills": m["n_fills"], "gross_bp": m["gross_bp"],
                     "net_vip9": m["net_bp[vip9]"], "net_zero": m["net_bp[zero]"], "net_lp": m["net_bp[lp_rebate]"],
                     "maker_share": m["maker_share"]})
    if not rows:
        print("no R3 dev sessions yet")
        return rows
    print("| window | entry | min | events | accepted | passive entries | passive fill | fills | gross | net VIP9 | zero fee | lp_rebate | maker |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for x in rows:
        pf = f"{x['passive_fill']:.2f}" if x["passive_fill"] == x["passive_fill"] else "—"
        ms = f"{x['maker_share']:.2f}" if x["maker_share"] == x["maker_share"] else "—"
        print(f"| {x['window']} | {x['entry']} | {x['wall_min']:.0f} | {x['events']} | {x['accepted']} | {x['passive_entries']} | {pf} | "
              f"{x['fills']} | {x['gross_bp']:+.1f} | {x['net_vip9']:+.1f} | {x['net_zero']:+.1f} | {x['net_lp']:+.1f} | {ms} |")
    # per entry means
    print("\nMeans per entry (R3):")
    for e in sorted({x["entry"] for x in rows}):
        xs = [x for x in rows if x["entry"] == e]
        pf = [x["passive_fill"] for x in xs if x["passive_fill"] == x["passive_fill"]]
        print(f"  {e}: n={len(xs)} net VIP9 {np.mean([x['net_vip9'] for x in xs]):+.1f}, zero fee {np.mean([x['net_zero'] for x in xs]):+.1f}, "
              f"accepted/window {np.mean([x['accepted'] for x in xs]):.1f}, passive fill {np.mean(pf) if pf else float('nan'):.2f}")
    return rows


def devreplay_table():
    p = C.RUNS / "dev" / "pilot10" / "summary.csv"
    if not p.exists():
        print("no devreplay summary yet")
        return None
    import pandas as pd
    df = pd.read_csv(p)
    sub = df[df["fee"].isin(["vip9", "zero", "lp_rebate"])]
    piv = sub.pivot_table(index="entry", columns=["env", "fee"], values="mean_net_bp")
    print("\nDevreplay (10 pilot windows), mean net bp/window:")
    print(piv.round(1).to_string())
    acc = df[df["fee"] == "vip9"].pivot_table(index="entry", columns="env", values=["accept_rate", "passive_fill", "mean_fills"])
    print(acc.round(3).to_string())
    return json.loads(df.to_json(orient="records"))


if __name__ == "__main__":
    out = {"r3": r3_table(), "devreplay": devreplay_table()}
    (C.RUNS / "analysis" / "dev_checks.json").write_text(json.dumps(out, default=float))
