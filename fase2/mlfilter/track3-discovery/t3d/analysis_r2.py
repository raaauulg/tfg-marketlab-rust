"""Auxiliary analysis of a search run: (a) horizon profile of the edge (mid markout at 0.5-60 s) over the whole base
and over the surviving mechanism groups; (b) PBO (CSCV) and deflated Sharpe ratio of the best rule of the "all" job.

    python -m t3d.analysis_r2 [RUN]        # RUN defaults to "r2"

Reads the development cache and `runs/RUN/<base>/all/`; writes `runs/RUN/analysis.json` and prints both tables.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

from .features import ALL
from .hypotheses import hypotheses
from .search import load_cache, RUNS
from .stats import cscv_pbo, deflated_sharpe, day_bootstrap

F = {f: i for i, f in enumerate(ALL)}
H = ("0.5", "1", "2", "5", "10", "30", "60")


def horizon_profile(out: dict):
    for base in ("T3", "T4", "T5"):
        X, es, z = load_cache(base)
        rows = {"all": np.ones(len(X), bool)}
        hy = hypotheses(base, X)
        for k in ("M1b_cola_fina_p20", "M3_cola_fina_flujo", "M4_libro_confirma", "M4_perp_confirma", "M5_novedad"):
            if k in hy:
                rows[k] = hy[k]
        rows["exec_gross"] = None
        prof = {}
        for name, m in rows.items():
            if m is None:
                continue
            prof[name] = {"n": int(m.sum()), **{f"fwd_{h}": float(np.nanmean(z[f"fwd_{h}"][m])) for h in H},
                          "exec_gross": float(np.nanmean(z["gross_bp"][m])),
                          "sd_fwd_5": float(np.nanstd(z["fwd_5"][m]))}
        out[base] = prof
        print(f"== {base}: mean mid markout (bp) per horizon; gross of the virtual trade")
        print("group | n | " + " | ".join(f"{h}s" for h in H) + " | exec")
        for name, p in prof.items():
            print(f"{name} | {p['n']} | " + " | ".join(f"{p[f'fwd_{h}']:+.3f}" for h in H) + f" | {p['exec_gross']:+.3f}")


def multiplicity(run: str, out: dict):
    for base in ("T3", "T4", "T5"):
        d = RUNS / run / base / "all"
        if not (d / "pnl.npy").exists():
            continue
        M = np.load(d / "pnl.npy").astype(np.float64)
        Cn = np.load(d / "cnt.npy").astype(np.float64)
        job = json.load(open(d / "job.json"))
        meta = [json.loads(l) for l in open(d / "meta.jsonl")]
        best = job["best"]
        i = next(m["i"] for m in meta if m["rule"] == best["rule"])
        x = M[i]
        X, es, z = load_cache(base)
        res = {"rule": best["rule"], "n_trials": int(M.shape[0]),
               "pbo_mean": cscv_pbo(M, S=16, criterion="mean"),
               "pbo_sharpe": cscv_pbo(M, S=16, criterion="sharpe"),
               "pbo_edge": cscv_pbo(M, S=16, criterion="edge", C=Cn, mu0=job["mu0"], k=100.0),
               "dsr": deflated_sharpe(x, M), "boot": day_bootstrap(x, es.days)}
        out[base] = res
        print(f"== {base} {run}/all: {res['n_trials']} trials; best: {best['rule']}")
        print(f"  PBO(mean) = {res['pbo_mean']['pbo']:.3f}; PBO(Sharpe) = {res['pbo_sharpe']['pbo']:.3f}; PBO(edge) = {res['pbo_edge']['pbo']:.3f} "
              f"(OOS edge of the best IS: {res['pbo_edge']['oos_best_mean']:+.2f} bp/trade, > mu0 in {res['pbo_edge']['frac_oos_best_pos']:.2f}); "
              f"mean/window {res['boot']['mean']:.1f} [{res['boot']['lo']:.1f}, {res['boot']['hi']:.1f}]")
        dsr = res["dsr"]
        print(f"  SR/window {dsr['sr']:.3f}; N_trials {dsr['N_all']} (N_pr {dsr['n_pr']:.0f}, N_clusters {dsr['n_clusters']:.0f}); "
              f"SR0 {dsr['sr0_all']:.3f}/{dsr['sr0_pr']:.3f}/{dsr['sr0_clusters']:.3f}; DSR {dsr['dsr_all']:.3f}/{dsr['dsr_pr']:.3f}/{dsr['dsr_clusters']:.3f}")


if __name__ == "__main__":
    run = sys.argv[1] if len(sys.argv) > 1 else "r2"
    out = {"horizon": {}, "multiplicity": {}}
    horizon_profile(out["horizon"])
    multiplicity(run, out["multiplicity"])
    (RUNS / run / "analysis.json").write_text(json.dumps(out, indent=1, default=float))
