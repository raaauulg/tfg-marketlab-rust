#!/usr/bin/env python3
"""Descriptive and exploratory results that complement tools/analyze.py (docs/fase2/PREREG.md §5-§10). Nothing here is a
confirmatory test. Reads runs/eval, writes runs/eval/extra.json and figures in runs/figures/. Run from the package root (fase2/xover):
python tools/analyze_extra.py

- bootstrap CIs (same day-block indices as the confirmatory: B = 10 000, seed 20261111) of Spearman and Kendall tau_b
  per environment pair and fee table, headline set;
- per-environment rankings (mean net bp, VIP9 and others), full 22-entry ranking (descriptive);
- Jaccard top-3, partial Spearman on log turnover, rankings within turnover terciles;
- execution ranking E1-E5 at 10 and 50 BTC (implementation shortfall);
- annex 1/10/50 ms (R3, 1 ms latency) vs R3 at 100 ms on the same 4 windows;
- R3-tiny (first 20 windows), PING/seed divergence, feat_diag (VPIN, |TI_5s|), M2fa, P sensitivity, P0 control."""
import gzip  # noqa: F401  (fills are not needed here)
import json
from pathlib import Path

import numpy as np
from scipy import stats

from xover.analysis import ranking as R
from xover.campaign import study as S

st = S.load()
B, SEED = 10000, st["bootstrap"]["seed"]
ROOT = Path("runs/eval")
FIG = Path("runs/figures")
FIG.mkdir(parents=True, exist_ok=True)
wins = [w["token"] for w in st["windows"]["evaluation"]]
W = len(wins)
HL = list(st["headline"])
ents = list(st["strategies"])
FEES = list(S.fees(st))
PRIM = st["fees"]["primary"]

# ---------------------------------------------------------------- load every row once
rows = []
for kind in ("real", "shadow"):
    for p in sorted((ROOT / kind).glob("*.jsonl")):
        rows += [json.loads(l) for l in p.read_text().splitlines()]
for p in sorted((ROOT / "r3").glob("*/*.json")):
    r = json.loads(p.read_text())
    r.pop("fills", None), r.pop("perp_fills", None)
    rows.append(r)
for p in sorted((ROOT / "annex").glob("*/*.json")):
    r = json.loads(p.read_text())
    r.pop("fills", None), r.pop("perp_fills", None)
    rows.append(r)
IDX = {(r["env"], r["entry"], r["window"]): r for r in rows}
print("rows", len(rows))


def mat(env, names, key, w=wins):
    X = np.full((len(names), len(w)), np.nan)
    for i, n in enumerate(names):
        for j, t in enumerate(w):
            r = IDX.get((env, n, t))
            if r is not None and key in r["metrics"]:
                X[i, j] = r["metrics"][key]
    return X


out = {}
blocks = R.day_blocks(wins)
idx = R.bootstrap_indices(blocks, B, SEED)

# ---------------------------------------------------------------- A. CIs of rho and tau_b, every fee
PAIRS = [("R1", "R3"), ("R2", "R3"), ("R3sh2", "R3"), ("R3sh1", "R3"), ("R1", "R2"), ("R2", "R3sh2"),
         ("R1", "R3sh1"), ("R3sh1", "R3sh2"), ("R2lo", "R3"), ("R2hi", "R3")]
ci = {}
for fee in FEES:
    M = {e: mat(e, HL, f"net_bp[{fee}]") for e in {x for p in PAIRS for x in p}}
    assert all(np.isfinite(v).all() for v in M.values()), fee
    ci[fee] = {}
    for a, b in PAIRS:
        ma, mb = M[a].mean(1), M[b].mean(1)
        rs, ks = [], []
        for I in idx:
            xa, xb = M[a][:, I].mean(1), M[b][:, I].mean(1)
            rs.append(R.spearman(xa, xb))
            ks.append(R.kendall(xa, xb))
        ci[fee][f"{a}~{b}"] = {"spearman": R.spearman(ma, mb), "spearman_ci95": np.nanpercentile(rs, [2.5, 97.5]).tolist(),
                               "kendall_b": R.kendall(ma, mb), "kendall_ci95": np.nanpercentile(ks, [2.5, 97.5]).tolist(),
                               "jaccard_top3": len(set(np.argsort(-ma)[:3]) & set(np.argsort(-mb)[:3])) / len(
                                   set(np.argsort(-ma)[:3]) | set(np.argsort(-mb)[:3]))}
out["rho_tau_ci"] = ci

# ---------------------------------------------------------------- B. rankings
ENVS = ("R1", "R2", "R2lo", "R2hi", "R3sh1", "R3sh2", "R3")
full = [e for e in ents]
rk = {}
for fee in FEES:
    rk[fee] = {}
    for e in ENVS:
        m = mat(e, full, f"net_bp[{fee}]").mean(1)
        mh = m[[full.index(h) for h in HL]]
        order = [HL[i] for i in np.argsort(-mh, kind="stable")]
        rk[fee][e] = {"mean_bp": dict(zip(full, m.tolist())), "headline_order": order,
                      "full_order": [full[i] for i in np.argsort(-m, kind="stable")]}
out["rankings"] = rk

# ---------------------------------------------------------------- C. turnover covariate (VIP9)
turn = {e: np.log(mat(e, HL, "traded_usdt").mean(1) + 1.0) for e in ("R2", "R3")}


def partial_spearman(a, b, z):
    ra, rb, rz = (stats.rankdata(v) for v in (a, b, z))
    res = lambda y: y - np.polyval(np.polyfit(rz, y, 1), rz)
    return float(np.corrcoef(res(ra), res(rb))[0, 1])


m2, m3 = mat("R2", HL, f"net_bp[{PRIM}]").mean(1), mat("R3", HL, f"net_bp[{PRIM}]").mean(1)
z = (turn["R2"] + turn["R3"]) / 2
terc = np.digitize(stats.rankdata(z), [len(HL) / 3 + 0.5, 2 * len(HL) / 3 + 0.5])
out["turnover"] = {"log_turnover_R3": dict(zip(HL, turn["R3"].tolist())),
                   "partial_spearman_R2R3_given_log_turnover": partial_spearman(m2, m3, z),
                   "spearman_turnover_vs_R3": R.spearman(z, m3),
                   "terciles": {int(t): {"members": [HL[i] for i in np.flatnonzero(terc == t)],
                                         "spearman_R2R3": R.spearman(m2[terc == t], m3[terc == t])} for t in range(3)}}

# ---------------------------------------------------------------- D. execution ranking
EX = [f"E{i}_{s}" for s in (10, 50) for i in range(1, 6)]
exr = {}
for fee in FEES:
    exr[fee] = {}
    for s in (10, 50):
        names = [f"E{i}_{s}" for i in range(1, 6)]
        M = {e: mat(e, names, f"is_bp[{fee}]") for e in ("R1", "R2", "R3sh1", "R3sh2", "R3")}
        means = {e: M[e].mean(1) for e in M}
        fill = {e: mat(e, names, "filled_frac").mean(1).tolist() for e in M}
        exr[fee][f"{s}BTC"] = {"is_bp_mean": {e: dict(zip(names, v.tolist())) for e, v in means.items()},
                                "filled_frac": {e: dict(zip(names, fill[e])) for e in M},
                                "order_best_first": {e: [names[i] for i in np.argsort(v)] for e, v in means.items()},
                                "spearman": {f"{a}~R3": R.spearman(-means[a], -means["R3"]) for a in ("R1", "R2", "R3sh2")},
                                "missing": {e: int(np.isnan(M[e]).sum()) for e in M}}
out["execution"] = exr

# ---------------------------------------------------------------- E. annex 1/10/50 ms
aw = sorted({r["window"] for r in rows if r["env"].startswith("R3@")})
an = {}
for n in sorted({r["entry"] for r in rows if r["env"].startswith("R3@")}):
    an[n] = {}
    for g, env in (("1", "R3@1ms"), ("10", "R3@10ms"), ("50", "R3@50ms"), ("100", "R3")):
        rr = [IDX[(env, n, t)] for t in aw if (env, n, t) in IDX]
        an[n][g + "ms"] = {"n": len(rr), "net_bp_vip9_mean": float(np.mean([r["metrics"][f"net_bp[{PRIM}]"] for r in rr])),
                           "gross_bp_mean": float(np.mean([r["metrics"]["gross_bp"] for r in rr])),
                           "n_fills_mean": float(np.mean([r["metrics"]["n_fills"] for r in rr])),
                           "wall_min_mean": float(np.mean([r.get("wall_s", np.nan) for r in rr])) / 60}
out["annex"] = {"windows": aw, "label": "exploratory; describes the model only", "by_strategy": an}

# ---------------------------------------------------------------- F. R3-tiny, divergence, PING
tw = wins[:20]
tiny = {}
for h in HL:
    t3, ts = mat("R3", [h + "@tiny"], f"net_bp[{PRIM}]", tw)[0], mat("R3sh2", [h + "@tiny"], f"net_bp[{PRIM}]", tw)[0]
    n3, ns = mat("R3", [h], f"net_bp[{PRIM}]", tw)[0], mat("R3sh2", [h], f"net_bp[{PRIM}]", tw)[0]
    tiny[h] = {"Dend_tiny_bp": float(np.mean(t3 - ts)), "Dend_normal_bp": float(np.mean(n3 - ns)),
               "endogenous_est_bp": float(np.mean((n3 - ns) - (t3 - ts))), "n": int(np.isfinite(t3 - ts).sum())}
out["r3_tiny"] = tiny
div = {}
for n in HL + ["PING", "A1", "A2"]:
    ds = [IDX[("R3", n, t)].get("divergence") for t in wins if ("R3", n, t) in IDX]
    ds = [d for d in ds if d]
    if ds:
        div[n] = {"n": len(ds), "frac_diverged": float(np.mean([d.get("first_mid_diff_step", -1) >= 0 for d in ds])),
                  "mean_abs_mid_diff_bp_all_median": float(np.median([d.get("mean_abs_mid_diff_bp_all", 0.0) for d in ds]))}
        for k in ds[0]:
            if k.startswith("mean_abs_mid_diff_bp_") and k != "mean_abs_mid_diff_bp_all":
                v = [d[k] for d in ds if d.get(k) is not None]
                div[n][k + "_median"] = float(np.median(v)) if v else None
out["divergence"] = div

# ---------------------------------------------------------------- G. feat_diag, T2/T6 activity
fd = {}
for e in ("R1", "R3sh1", "R3"):
    v = [IDX[(e, "T2", t)].get("feat_diag", {}) for t in wins if (e, "T2", t) in IDX]
    fd[e] = {k: float(np.nanmedian([x[k] for x in v if x.get(k) is not None])) for k in
             ("vpin_frac_defined", "vpin_q50", "vpin_q99", "abs_ti5_q50", "abs_ti5_q95")}
    for n in ("T2", "T6"):
        fd[e][f"{n}_frac_windows_active"] = float(np.mean([IDX[(e, n, t)]["metrics"]["n_fills"] > 0 for t in wins]))
vol = [(IDX[("R3sh1", "A0", t)]["shadow"]["mkt_volume_lots"]) for t in wins]
out["feat_diag"] = {"median_by_env": fd, "shadow_volume_lots_median": float(np.median(vol))}

# ---------------------------------------------------------------- H. M2fa, P sensitivity, P0
fa = {}
for f in FEES:
    n = f"M2fa[{f}]"
    fa[n] = {e: float(mat(e, [n], f"net_bp[{f}]").mean()) for e in ("R1", "R2", "R3sh2", "R3")}
    fa[n]["M2_same_fee"] = {e: float(mat(e, ["M2"], f"net_bp[{f}]").mean()) for e in ("R1", "R2", "R3sh2", "R3")}
out["m2fa"] = fa
sens = sorted({r["entry"] for r in rows if "~" in r["entry"]})
out["p_sensitivity"] = {n: {e: float(mat(e, [n], f"net_bp[{PRIM}]").mean()) for e in ("R1", "R2", "R3sh2")} for n in sens}
p0 = {e: mat(e, ["P0"], "perp_gross_usdt")[0] for e in ("R1", "R2", "R2lo", "R2hi", "R3sh1", "R3sh2", "R3")}
out["p0"] = {"identical_all_windows": bool(all(np.array_equal(p0["R1"], p0[e]) for e in p0)),
             "mean_perp_gross_usdt": float(p0["R1"].mean())}

Path(ROOT / "extra.json").write_text(json.dumps(out, indent=1, default=float))

# ---------------------------------------------------------------- figures
import matplotlib  # noqa: E402

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

means = {e: mat(e, HL, f"net_bp[{PRIM}]").mean(1) for e in ("R1", "R2", "R3sh2", "R3")}
fig, ax = plt.subplots(1, 3, figsize=(13, 4.3))
for k, a in enumerate(("R1", "R2", "R3sh2")):
    ra, rb = stats.rankdata(-means[a]), stats.rankdata(-means["R3"])
    ax[k].plot([1, len(HL)], [1, len(HL)], color="#bbb", lw=1)
    ax[k].scatter(ra, rb, s=18, color="#2b6cb0")
    for i, h in enumerate(HL):
        ax[k].annotate(h, (ra[i], rb[i]), fontsize=7, xytext=(3, 2), textcoords="offset points")
    c = ci[PRIM][f"{a}~R3"]
    ax[k].set_title(f"{a} vs R3: ρ = {c['spearman']:.2f} [{c['spearman_ci95'][0]:.2f}, {c['spearman_ci95'][1]:.2f}]",
                    fontsize=9)
    ax[k].set_xlabel(f"rango en {a} (1 = mejor)")
    ax[k].set_ylabel("rango en R3")
    ax[k].invert_xaxis(), ax[k].invert_yaxis()
fig.tight_layout()
fig.savefig(FIG / "fig1_rangos.png", dpi=130)

A = json.loads((ROOT / "analysis.json").read_text())[PRIM]["decomposition"]
fig, ax = plt.subplots(figsize=(11, 4.3))
x = np.arange(len(HL))
cols = {"cost": ("#c05621", "modelled costs R2−R1"), "fidelity": ("#2b6cb0", "market fidelity R3sh2−R2"),
        "endogenous": ("#2f855a", "environment response R3−R3sh2")}
wd = 0.27
for k, (key, (c, lab)) in enumerate(cols.items()):
    v = np.array([A[key][h] for h in HL])
    ax.bar(x + (k - 1) * wd, np.sign(v) * np.log10(1 + np.abs(v)), wd, color=c, label=lab)
ax.axhline(0, color="#444", lw=0.8)
ax.set_xticks(x, HL, rotation=45, fontsize=8)
ax.set_ylabel("sign · log10(1 + |bp|)")
ax.set_title("R3 − R1 decomposition by strategy (VIP9, mean of 83 windows)", fontsize=10)
ax.legend(fontsize=8)
fig.tight_layout()
fig.savefig(FIG / "fig2_descomposicion.png", dpi=130)

fig, ax = plt.subplots(figsize=(6.5, 3.6))
for a, c in (("R1", "#c05621"), ("R2", "#2b6cb0"), ("R3sh2", "#2f855a")):
    rs = [R.spearman(mat(a, HL, f"net_bp[{PRIM}]")[:, I].mean(1), mat("R3", HL, f"net_bp[{PRIM}]")[:, I].mean(1))
          for I in idx[:2000]]
    ax.hist(rs, bins=40, alpha=0.6, color=c, label=f"{a} vs R3")
ax.axvline(0.5, color="#444", ls="--", lw=0.8)
ax.axvline(0.9, color="#444", ls=":", lw=0.8)
ax.set_xlabel("Spearman ρ (day-block bootstrap replicates; 2,000 of the 10,000)")
ax.legend(fontsize=8)
fig.tight_layout()
fig.savefig(FIG / "fig3_bootstrap_rho.png", dpi=130)
print(json.dumps({"ci_vip9": {k: (round(v["spearman"], 3), [round(x, 3) for x in v["spearman_ci95"]],
                                  round(v["kendall_b"], 3), [round(x, 3) for x in v["kendall_ci95"]])
                              for k, v in ci[PRIM].items()}}, indent=1))
