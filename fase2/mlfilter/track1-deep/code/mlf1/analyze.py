"""Ranking-quality diagnostics of a CV run (out-of-fold predictions), for comparing models when PnL ~ 0.

  python -m mlf1.analyze runs/cv/<run> [runs/cv/<run2> ...]

For each run: Spearman(mu, gross), lift table (mean gross, P(net>0), mean net and offered-rule PnL in the top q of
mu and of p), calibration of mu by decile, PnL vs coverage curve. Writes <run>/diag.json and prints a summary.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr

from mlfcommon.cv import policy_pnl

from . import data as D

QS = (0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1)


def lift(df, score, q):
    thr = np.nanquantile(score, 1 - q)
    sel = score >= thr
    g = df["exec_gross_bp"].to_numpy()
    net = df["net_bp_vip9"].to_numpy()
    s = sel.astype(float)
    t = policy_pnl(df, s, fee="vip9")
    return {"q": q, "n": int(sel.sum()), "thr": float(thr), "gross_mean": float(np.nanmean(g[sel])),
            "net_mean": float(np.nanmean(net[sel])), "p_pos": float(np.nanmean(net[sel] > 0)),
            "pnl_per_window": float(t["pnl_vip9"].mean()), "acc_per_window": float(t["accepted"].mean())}


def calibration(mu, g, n_bins=10):
    ok = np.isfinite(mu) & np.isfinite(g)
    q = np.quantile(mu[ok], np.linspace(0, 1, n_bins + 1))
    rows = []
    for a, b in zip(q[:-1], q[1:]):
        m = ok & (mu >= a) & (mu <= b)
        if m.sum():
            rows.append({"mu_mean": float(mu[m].mean()), "gross_mean": float(g[m].mean()), "n": int(m.sum())})
    return rows


def run(path: Path):
    res = json.loads((path / "result.json").read_text())
    a = res["args"]
    df = D.load([a["base"]], a["periods"].split(","))
    z = np.load(path / "oof.npz")
    mu, p = z["mu"], z["p"]
    g = df["exec_gross_bp"].to_numpy()
    ok = np.isfinite(mu) & np.isfinite(g)
    rho_mu = float(spearmanr(mu[ok], g[ok]).statistic)
    rho_p = float(spearmanr(p[ok], g[ok]).statistic) if np.isfinite(p).any() else float("nan")
    sub = df[ok].reset_index(drop=True)
    rho_h = {}
    if "mu_h" in z.files and np.isfinite(z["mu_h"]).any():
        MH = z["mu_h"]
        for j, h in enumerate(D.H_S):
            yh = df[f"fwd_{h}s_bp"].to_numpy()
            m = np.isfinite(MH[:, j]) & np.isfinite(yh)
            rho_h[f"h{h}"] = {"spearman": float(spearmanr(MH[m, j], yh[m]).statistic),
                              "top1pct_mean": float(np.mean(yh[m][MH[m, j] >= np.quantile(MH[m, j], 0.99)])),
                              "top01pct_mean": float(np.mean(yh[m][MH[m, j] >= np.quantile(MH[m, j], 0.999)])),
                              "mean": float(yh[m].mean())}
    out = {"run": path.name, "base": a["base"], "model": a["model"], "ctx_s": a["ctx_s"], "n": int(ok.sum()),
           "spearman_mu_gross": rho_mu, "spearman_p_gross": rho_p, "horizons": rho_h,
           "lift_mu": [lift(sub, mu[ok], q) for q in QS], "lift_p": [lift(sub, p[ok], q) for q in QS],
           "calib_mu": calibration(mu[ok], g[ok]), "summary": res["summary"],
           "mu_quantiles": {str(q): float(np.quantile(mu[ok], q)) for q in (0.5, 0.9, 0.99, 0.999, 0.9999, 1.0)}}
    (path / "diag.json").write_text(json.dumps(out, indent=1))
    return out


def show(o):
    print(f"\n## {o['run']}  base={o['base']} model={o['model']} ctx={o['ctx_s']}  n={o['n']}")
    print(f"   Spearman(mu,gross)={o['spearman_mu_gross']:.4f}  Spearman(p,gross)={o['spearman_p_gross']:.4f}  "
          f"mu quantiles {{{', '.join(f'{k}:{v:.2f}' for k, v in o['mu_quantiles'].items())}}}")
    if o.get("horizons"):
        print("   term structure: " + " | ".join(f"{k}: rho {v['spearman']:.3f} top1% {v['top1pct_mean']:.2f} "
                                               f"top0.1% {v['top01pct_mean']:.2f} (mean {v['mean']:.2f})"
                                               for k, v in o["horizons"].items()))
    s = o["summary"]
    print(f"   OOF PnL mu_rule {s['mu_rule']['mean_bp']:.2f} [{s['mu_rule']['ci_lo']:.2f},{s['mu_rule']['ci_hi']:.2f}] "
          f"acc/win {s['mu_rule']['accepted_per_window']:.2f} | p_rule {s['p_rule']['mean_bp']:.2f} | "
          f"oracle {s['refs']['oracle']['mean_bp']:.2f} accept_all {s['refs']['accept_all']['mean_bp']:.0f}")
    print("   lift by mu:   q      n   gross   net   P(net>0)  pnl/win  acc/win")
    for r in o["lift_mu"]:
        print(f"              {r['q']:.4f} {r['n']:6d} {r['gross_mean']:6.2f} {r['net_mean']:6.2f}   {r['p_pos']:.3f}"
              f"   {r['pnl_per_window']:7.2f}  {r['acc_per_window']:6.1f}")
    print("   lift by p:    q      n   gross   net   P(net>0)  pnl/win")
    for r in o["lift_p"][:5]:
        print(f"              {r['q']:.4f} {r['n']:6d} {r['gross_mean']:6.2f} {r['net_mean']:6.2f}   {r['p_pos']:.3f}"
              f"   {r['pnl_per_window']:7.2f}")
    print("   calibration (mu_mean -> gross_mean): " + ", ".join(f"{c['mu_mean']:.2f}->{c['gross_mean']:.2f}"
                                                                   for c in o["calib_mu"]))


if __name__ == "__main__":
    for p in sys.argv[1:]:
        show(run(Path(p)))
