"""Aggregate CV runs (local runs/cv and downloaded GPU-job outputs runs-gpu/*/cv) into one table per base and model, over seeds.

  python -m mlf1.sweep_report [--glob 'runs-gpu/*/cv/*'] [--glob 'runs/cv/*']

Per run: Spearman(mu, gross) and per-horizon Spearman from diag.json (computed here if missing), OOF PnL of the
base-rule (mu_rule) and of the term-structure rule (ts_vip9 / ts_zero / ts_lp_rebate) with acceptances per window.
Writes runs/sweep_report.csv and prints mean +- sd over seeds.
"""
from __future__ import annotations

import argparse
import glob
import json
from pathlib import Path

import numpy as np
import pandas as pd

from . import analyze as A

ROOT = Path(__file__).resolve().parents[2]


def collect(patterns):
    rows = []
    for pat in patterns:
        for d in sorted(glob.glob(str(ROOT / pat))):
            d = Path(d)
            rj = d / "result.json"
            if not rj.exists():
                continue
            res = json.loads(rj.read_text())
            dj = d / "diag.json"
            try:
                diag = json.loads(dj.read_text()) if dj.exists() else A.run(d)
            except Exception as e:  # noqa: BLE001
                print(f"diag failed for {d}: {e}")
                diag = {}
            a = res["args"]
            s = res["summary"]
            row = {"run": d.name, "job": d.parent.parent.name, "base": a["base"], "model": a["model"],
                   "ctx_s": a["ctx_s"] if a["model"] in ("tcn", "gru", "tfm") else 0, "seed": a["seed"],
                   "name": a["name"], "n": res["n_events"],
                   "rho_mu": diag.get("spearman_mu_gross"), "mu_pnl": s["mu_rule"]["mean_bp"],
                   "mu_acc": s["mu_rule"]["accepted_per_window"]}
            for h, v in (diag.get("horizons") or {}).items():
                row[f"rho_{h}"] = v["spearman"]
                row[f"top1_{h}"] = v["top1pct_mean"]
            for fee in ("vip9", "zero", "lp_rebate"):
                k = f"ts_{fee}"
                if k in s:
                    row[f"ts_{fee}"] = s[k]["mean_bp"]
                    row[f"ts_{fee}_lo"], row[f"ts_{fee}_hi"] = s[k]["ci_lo"], s[k]["ci_hi"]
                    row[f"ts_acc"] = s[k]["accepted_per_window"]
                    row[f"ts_gross"] = s[k]["gross_per_window"]
            if res["folds"] and "ts_margin" in res["folds"][0]:
                row["ts_margins"] = [f.get("ts_margin") for f in res["folds"]]
            row["oracle"] = s["refs"]["oracle"]["mean_bp"]
            row["ts_oracle"] = s["refs"].get("ts_oracle_vip9", {}).get("mean_bp")
            rows.append(row)
    return pd.DataFrame(rows)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--glob", action="append", default=None)
    a = ap.parse_args()
    pats = a.glob or ["runs/cv/*", "runs-gpu/*/cv/*"]
    df = collect(pats)
    if df.empty:
        print("no runs")
        return
    df.to_csv(ROOT / "runs" / "sweep_report.csv", index=False)
    pd.set_option("display.width", 250)
    keys = ["base", "name"]
    num = [c for c in df.columns if c.startswith(("rho_", "ts_vip9", "ts_zero", "ts_lp", "mu_pnl", "mu_acc", "ts_acc", "ts_gross", "top1_h1", "top1_h60"))
           and not c.endswith(("_lo", "_hi"))]
    g = df.groupby(keys)[num]
    out = g.mean().round(3).astype(str) + " ±" + g.std().round(3).fillna(0).astype(str)
    out["seeds"] = g.size()
    print(out.to_string())
    print("\nreferences (per base): oracle base-rule / ts oracle:",
          df.groupby("base")[["oracle", "ts_oracle"]].first().round(1).to_dict("index"))


if __name__ == "__main__":
    main()
