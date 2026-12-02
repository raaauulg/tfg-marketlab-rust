"""Real (R2) vs simulated (R3sh2) comparison on the same development windows: feature and label shift, and the
shift of a CV model's scores / acceptance if a run with OOF-style predictions is given.

  python scripts/shift_analysis.py [--run runs/cv/<name>]      (model scoring optional, needs a final artifact)

Writes runs/shadow/shift.json and prints a table per base.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import ks_2samp

import mlfcommon.data as MD
from mlfcommon.cv import policy_pnl

ROOT = Path(__file__).resolve().parents[1]
SH = ROOT / "runs" / "shadow"
FEATS = ["f_vpin", "f_ti5", "f_ti30", "f_imb1_abs", "f_imb5", "f_ofi_z1", "f_vol", "f_spread", "f_depth5_bid",
         "f_depth5_ask", "f_gap03", "f_gap1", "f_sig"]
LABELS = ["exec_gross_bp", "net_bp_vip9", "fwd_1s_bp", "fwd_5s_bp", "fwd_30s_bp", "fwd_60s_bp", "y_vip9"]


def load_pair():
    parts = sorted((SH / "events").glob("*.parquet"))
    sim = pd.concat([pd.read_parquet(p) for p in parts], ignore_index=True)
    toks = sorted(sim["window"].unique())
    real = MD.load_events()
    real = real[real["window"].isin(toks)].reset_index(drop=True)
    return real, sim, toks


def main(run: str | None):
    real, sim, toks = load_pair()
    out = {"windows": toks, "bases": {}}
    for b in ("T3", "T4", "T5"):
        r, s = real[real["base"] == b], sim[sim["base"] == b]
        row = {"n_real": int(len(r)), "n_sim": int(len(s)), "events_per_window_real": len(r) / len(toks),
               "events_per_window_sim": len(s) / len(toks), "features": {}, "labels": {}}
        for f in FEATS:
            a, c = r[f].dropna().to_numpy(), s[f].dropna().to_numpy()
            if len(a) and len(c):
                row["features"][f] = {"real_med": float(np.median(a)), "sim_med": float(np.median(c)),
                                      "real_mean": float(a.mean()), "sim_mean": float(c.mean()),
                                      "ks": float(ks_2samp(a, c).statistic)}
        for l in LABELS:
            a, c = r[l].dropna().to_numpy(), s[l].dropna().to_numpy()
            row["labels"][l] = {"real_mean": float(a.mean()), "sim_mean": float(c.mean()),
                                "real_sd": float(a.std()), "sim_sd": float(c.std())}
        orc_r = policy_pnl(r, (r["net_bp_vip9"] > 0).astype(float).to_numpy(), fee="vip9")["pnl_vip9"].mean()
        orc_s = policy_pnl(s, (s["net_bp_vip9"] > 0).astype(float).to_numpy(), fee="vip9")["pnl_vip9"].mean()
        aa_r = policy_pnl(r, np.ones(len(r)), fee="vip9")["pnl_vip9"].mean()
        aa_s = policy_pnl(s, np.ones(len(s)), fee="vip9")["pnl_vip9"].mean()
        row["oracle_real"], row["oracle_sim"], row["accept_all_real"], row["accept_all_sim"] = map(
            float, (orc_r, orc_s, aa_r, aa_s))
        # T4 pocket: does the perp->spot catch-up exist in the simulated market?
        if b == "T4":
            for thr in (2.0, 3.0, 5.0):
                for lab, d in (("real", r), ("sim", s)):
                    m = (d["f_gap1"] * d["side"]) > thr
                    row.setdefault("gap_pocket", {})[f"{lab}_gap1>{thr:g}"] = {
                        "n": int(m.sum()), "fwd5": float(d.loc[m, "fwd_5s_bp"].mean()) if m.any() else None,
                        "fwd30": float(d.loc[m, "fwd_30s_bp"].mean()) if m.any() else None,
                        "fwd60": float(d.loc[m, "fwd_60s_bp"].mean()) if m.any() else None}
            print("   T4 gap pocket (gap1*side > thr): n / fwd5 / fwd30 / fwd60")
            for k, v in row["gap_pocket"].items():
                print(f"     {k:16s} {v['n']:5d} {v['fwd5'] if v['fwd5'] is None else round(v['fwd5'], 2)!s:>7} "
                      f"{v['fwd30'] if v['fwd30'] is None else round(v['fwd30'], 2)!s:>7} "
                      f"{v['fwd60'] if v['fwd60'] is None else round(v['fwd60'], 2)!s:>7}")
        out["bases"][b] = row
        print(f"\n== {b}: events/window real {row['events_per_window_real']:.0f} sim {row['events_per_window_sim']:.0f}; "
              f"oracle real {orc_r:.2f} sim {orc_s:.2f}; accept_all real {aa_r:.0f} sim {aa_s:.0f}")
        print("   feature        real_med   sim_med   KS")
        for f, v in row["features"].items():
            print(f"   {f:14s} {v['real_med']:9.3f} {v['sim_med']:9.3f}  {v['ks']:.3f}")
        print("   label          real_mean  sim_mean")
        for l, v in row["labels"].items():
            print(f"   {l:14s} {v['real_mean']:9.3f} {v['sim_mean']:9.3f}")
    (SH / "shift.json").write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", default=None)
    main(ap.parse_args().run)
