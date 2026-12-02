#!/usr/bin/env python3
"""Publication figures of the crossover study. Analysis only; run from the package root (fase2/xover).

Inputs: runs/eval (analysis.json from tools/analyze.py, extra.json from tools/analyze_extra.py, per-window outputs),
runs/pilot/report.json (tools/pilot_report.py) and the evaluation real tapes (only data before the seal date, used for
the square-root-law reference).
Outputs: runs/figures/fig*.png (dpi 200), fig*.pdf and tab_*.csv (the data behind each figure).
Usage: python tools/figures.py     (needs matplotlib and adjustText)"""
import csv
import json
import math
from pathlib import Path

import numpy as np
from scipy import stats

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.lines import Line2D  # noqa: E402
from matplotlib.patches import Patch  # noqa: E402
from matplotlib.ticker import FuncFormatter  # noqa: E402

from xover.analysis import ranking as R  # noqa: E402
from xover.campaign import study as S  # noqa: E402
from xover.tape.tape import MarketTape  # noqa: E402

st = S.load()
ROOT = Path("runs/eval")
OUT = Path("runs/figures")
OUT.mkdir(parents=True, exist_ok=True)
A = json.loads((ROOT / "analysis.json").read_text())
X = json.loads((ROOT / "extra.json").read_text())
PIL = json.loads(Path("runs/pilot/report.json").read_text())
wins = [w["token"] for w in st["windows"]["evaluation"]]
HL = list(st["headline"])
ENTS = list(st["strategies"])                      # 22-entry full ranking (headline + replicas + anchors)
FEES = ["retail", "vip9", "lp_rebate", "zero"]
FEE_LAB = {"retail": "retail (10/10 bp)", "vip9": "VIP9 (1.1/2.3 bp)", "lp_rebate": "LP with rebate (−0.8/2.3 bp)",
           "zero": "no fees"}
PRIM = "vip9"
B, SEED = 10000, st["bootstrap"]["seed"]

# ---------------------------------------------------------------- style (Okabe–Ito, colour-blind safe)
OI = {"black": "#000000", "orange": "#E69F00", "sky": "#56B4E9", "green": "#009E73", "yellow": "#F0E442",
      "blue": "#0072B2", "vermillion": "#D55E00", "purple": "#CC79A7", "grey": "#8C8C8C"}
FAM_COL = {"makers": OI["blue"], "takers": OI["vermillion"], "two-leg": OI["green"], "anchors": OI["grey"]}
ENV_COL = {"R1": OI["orange"], "R2": OI["sky"], "R2lo": OI["sky"], "R2hi": OI["sky"], "R3sh1": OI["yellow"],
           "R3sh2": OI["purple"], "R3": OI["black"]}
ENV_MK = {"R1": "s", "R2": "D", "R3sh1": "v", "R3sh2": "^", "R3": "o"}
TERM_COL = {"cost": OI["orange"], "fidelity": OI["sky"], "endogenous": OI["purple"]}
TERM_LAB = {"cost": "modelled costs (R2 − R1)", "fidelity": "market fidelity (R3sh2 − R2)",
            "endogenous": "environment response (R3 − R3sh2)"}
plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 9, "axes.titlesize": 10, "axes.labelsize": 9,
                     "legend.fontsize": 8, "xtick.labelsize": 8, "ytick.labelsize": 8, "axes.spines.top": False,
                     "axes.spines.right": False, "pdf.fonttype": 42, "axes.unicode_minus": True})


def family(n: str) -> str:
    if n.startswith("A"):
        return "anchors"
    if n.startswith(("P1", "P2")):
        return "two-leg"
    if n.startswith("M"):
        return "makers"
    return "takers"


def num(x, d=2) -> str:
    """Number format: point decimals, comma thousands, true minus sign."""
    if x is None or (isinstance(x, float) and not math.isfinite(x)):
        return "—"
    s = f"{x:,.{d}f}".replace(",", " ").replace(".", ",").replace(" ", " ")
    return s.replace("-", "−")


def _tick(x, pos=None):
    if x == 0:
        return "0"
    a = abs(x)
    if a >= 10 or float(x).is_integer():
        return num(x, 0)
    for d in (1, 2, 3):
        if abs(round(x, d) - x) < 1e-9:
            break
    return num(x, d)


TICK = FuncFormatter(_tick)
SUP = str.maketrans("0123456789", "⁰¹²³⁴⁵⁶⁷⁸⁹")


def _pow(x, pos=None):
    """Compact labels for symlog axes: 0, ±1, ±10, ±100, ±10³, ±10⁴ …"""
    if x == 0:
        return "0"
    k = round(math.log10(abs(x)))
    if abs(abs(x) - 10 ** k) > 1e-9 * 10 ** k:
        return ""
    sgn = "−" if x < 0 else ""
    return f"{sgn}{10 ** k}" if k <= 2 else f"{sgn}10{str(k).translate(SUP)}"


POW = FuncFormatter(_pow)


def symlog_axis(ax, axis="x", linthresh=10):
    from matplotlib.ticker import SymmetricalLogLocator
    loc = SymmetricalLogLocator(base=10, linthresh=linthresh)
    a = ax.xaxis if axis == "x" else ax.yaxis
    a.set_major_locator(loc)
    a.set_major_formatter(POW)


def label_points(ax, xs, ys, names, fs=6.5):
    from adjustText import adjust_text
    texts = [ax.text(x, y, n, fontsize=fs) for x, y, n in zip(xs, ys, names)]
    adjust_text(texts, ax=ax, x=list(xs), y=list(ys), expand=(1.3, 1.5),
                arrowprops=dict(arrowstyle="-", color="#999999", lw=0.5))


def comma_axes(ax, x=True, y=True):
    if x:
        ax.xaxis.set_major_formatter(TICK)
    if y:
        ax.yaxis.set_major_formatter(TICK)


def save(fig, name):
    fig.savefig(OUT / f"{name}.png", dpi=200, bbox_inches="tight")
    fig.savefig(OUT / f"{name}.pdf", bbox_inches="tight")
    plt.close(fig)
    print("wrote", name)


def write_csv(name, header, rows):
    with open(OUT / f"{name}.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        for r in rows:
            w.writerow([f"{v:.6g}" if isinstance(v, float) else v for v in r])
    print("wrote", name + ".csv")


# ---------------------------------------------------------------- per-window data
rows = []
for kind in ("real", "shadow"):
    for p in sorted((ROOT / kind).glob("*.jsonl")):
        rows += [json.loads(l) for l in p.read_text().splitlines()]
for p in sorted((ROOT / "r3").glob("*/*.json")):
    r = json.loads(p.read_text())
    r.pop("fills", None), r.pop("perp_fills", None)
    rows.append(r)
IDX = {(r["env"], r["entry"], r["window"]): r for r in rows}


def mat(env, names, key):
    M = np.full((len(names), len(wins)), np.nan)
    for i, n in enumerate(names):
        for j, t in enumerate(wins):
            r = IDX.get((env, n, t))
            if r is not None and key in r["metrics"]:
                M[i, j] = r["metrics"][key]
    return M


# day-block bootstrap (same indices as the confirmatory analysis) as a count matrix: mean* = X @ C.T / n
blocks = R.day_blocks(wins)
idx = R.bootstrap_indices(blocks, B, SEED)
C = np.zeros((B, len(wins)))
for b, I in enumerate(idx):
    np.add.at(C[b], I, 1.0)
C /= C.sum(1, keepdims=True)


def boot_ci(M):
    """M: (n, W) -> point means, 2.5 %, 97.5 % of the day-block bootstrap of the mean."""
    bs = M @ C.T                      # (n, B)
    return M.mean(1), np.percentile(bs, 2.5, axis=1), np.percentile(bs, 97.5, axis=1)


ENV7 = ["R1", "R2", "R2lo", "R2hi", "R3sh1", "R3sh2", "R3"]
PNL = {}
full_rows = []
for fee in FEES:
    for e in ENV7:
        M = mat(e, ENTS, f"net_bp[{fee}]")
        assert np.isfinite(M).all(), (fee, e)
        m, lo, hi = boot_ci(M)
        PNL[(fee, e)] = (m, lo, hi)
        for i, n in enumerate(ENTS):
            full_rows.append([n, family(n), e, fee, float(m[i]), float(lo[i]), float(hi[i]), len(wins)])
write_csv("tab_pnl_completa", ["strategy", "family", "environment", "fee", "mean_net_pnl_bp", "ci95_lo",
                               "ci95_hi", "windows"], full_rows)

# ---------------------------------------------------------------- fig1: ranks R1/R2/R3sh2 vs R3
means = {e: PNL[(PRIM, e)][0][[ENTS.index(h) for h in HL]] for e in ("R1", "R2", "R3sh2", "R3")}
ci = X["rho_tau_ci"]
fig, axs = plt.subplots(1, 3, figsize=(10.5, 3.7), sharey=True)
t1 = []
for k, a in enumerate(("R1", "R2", "R3sh2")):
    ax = axs[k]
    ra, rb = stats.rankdata(-means[a]), stats.rankdata(-means["R3"])
    ax.plot([1, 17], [1, 17], color="#bbbbbb", lw=0.8, zorder=0)
    for i, h in enumerate(HL):
        ax.scatter(ra[i], rb[i], s=22, color=FAM_COL[family(h)], zorder=2)
        if k == 0:
            t1.append([h, family(h)] + [float(stats.rankdata(-means[e])[i]) for e in ("R1", "R2", "R3sh2", "R3")])
    ax.set_xlim(17.8, 0.2), ax.set_ylim(17.8, 0.2)
    label_points(ax, ra, rb, HL)
    c = ci[PRIM][f"{a}~R3"]
    ax.set_title(f"{a} frente a R3\nρ = {num(c['spearman'], 3)} [{num(c['spearman_ci95'][0], 3)}; "
                 f"{num(c['spearman_ci95'][1], 3)}]")
    ax.set_xlabel(f"rango en {a} (1 = mejor)")
    ax.set_xlim(17.8, 0.2), ax.set_ylim(17.8, 0.2)
    ax.set_xticks([1, 5, 9, 13, 17]), ax.set_yticks([1, 5, 9, 13, 17])
axs[0].set_ylabel("rango en R3 (1 = mejor)")
axs[2].legend(handles=[Line2D([], [], marker="o", ls="", color=c, label=f) for f, c in FAM_COL.items() if f != "anchors"],
              loc="lower right", frameon=False)
fig.suptitle("Ranks of the headline set (S = 17), VIP9 fees, 83 windows", y=1.03)
save(fig, "fig1_rangos")
write_csv("tab_fig1_rangos", ["strategy", "family", "rank_R1", "rank_R2", "rank_R3sh2", "rank_R3"], t1)

# ---------------------------------------------------------------- fig2: decomposition (VIP9, symlog bars)
dec = {fee: A[fee]["decomposition"] for fee in FEES}
fig, ax = plt.subplots(figsize=(10.5, 3.8))
x = np.arange(len(HL))
wd = 0.26
for k, term in enumerate(("cost", "fidelity", "endogenous")):
    ax.bar(x + (k - 1) * wd, [dec[PRIM][term][h] for h in HL], wd, color=TERM_COL[term], label=TERM_LAB[term])
ax.scatter(x, [dec[PRIM]["total"][h] for h in HL], marker="_", s=160, color="black", zorder=3, label="total R3 − R1")
ax.set_yscale("symlog", linthresh=10)
symlog_axis(ax, "y")
ax.axhline(0, color="black", lw=0.7)
ax.set_xticks(x, HL, rotation=0)
for lab in ax.get_xticklabels():
    lab.set_color(FAM_COL[family(lab.get_text())])
ax.set_ylabel("bp of clip notional (symlog scale)")
ax.set_title("R3 − R1 decomposition by strategy (VIP9, mean of 83 windows)")
ax.legend(ncol=4, loc="upper center", bbox_to_anchor=(0.5, -0.1), frameon=False)
save(fig, "fig2_descomposicion")
write_csv("tab_fig2_descomposicion", ["strategy", "family", "costs_R2_R1", "fidelity_R3sh2_R2",
                                      "response_R3_R3sh2", "total_R3_R1"],
          [[h, family(h)] + [float(dec[PRIM][t][h]) for t in ("cost", "fidelity", "endogenous", "total")] for h in HL])

# ---------------------------------------------------------------- fig3: bootstrap distribution of rho
M_h = {e: mat(e, HL, f"net_bp[{PRIM}]") for e in ("R1", "R2", "R3sh2", "R3")}
bs_rho = {}
for a in ("R1", "R2", "R3sh2"):
    bs_rho[a] = np.array([R.spearman(M_h[a][:, I].mean(1), M_h["R3"][:, I].mean(1)) for I in idx])
fig, ax = plt.subplots(figsize=(6.5, 3.4))
bins = np.linspace(0.75, 1.0, 51)
for a in ("R1", "R2", "R3sh2"):
    ax.hist(bs_rho[a], bins=bins, color=ENV_COL[a], alpha=0.75, label=f"{a} frente a R3", edgecolor="white", lw=0.3)
ax.axvline(0.5, color="black", ls="--", lw=0.8)
ax.axvline(0.9, color="black", ls=":", lw=0.9)
ax.text(0.9, ax.get_ylim()[1] * 0.95, " umbral H3 (0,9)", fontsize=7, va="top")
ax.set_xlim(0.75, 1.0)
ax.set_xlabel("Spearman ρ (10,000 day-block bootstrap replicates)")
ax.set_ylabel("replicates")
comma_axes(ax)
ax.legend(frameon=False, loc="upper left")
ax.set_title("Bootstrap distribution of ρ with R3 (VIP9; H1 threshold 0.5 outside the axis)")
save(fig, "fig3_bootstrap_rho")
q = lambda v, p: float(np.percentile(v, p))
write_csv("tab_fig3_bootstrap_rho", ["pair", "rho_point", "p2_5", "p25", "p50", "p75", "p97_5", "frac_le_0_5",
                                     "frac_ge_0_9"],
          [[f"{a}~R3", ci[PRIM][f"{a}~R3"]["spearman"]] + [q(bs_rho[a], p) for p in (2.5, 25, 50, 75, 97.5)] +
           [float(np.mean(bs_rho[a] <= 0.5)), float(np.mean(bs_rho[a] >= 0.9))] for a in bs_rho])

# ---------------------------------------------------------------- fig4: mean PnL per strategy, 4 fee panels
ENV4 = ["R1", "R2", "R3sh2", "R3"]
order = sorted(ENTS, key=lambda n: (["makers", "takers", "two-leg", "anchors"].index(family(n)), n))
fig, axs = plt.subplots(1, 4, figsize=(13, 7.2), sharey=True)
yy = np.arange(len(order))[::-1]
off = {"R1": 0.27, "R2": 0.09, "R3sh2": -0.09, "R3": -0.27}
t4 = []
for k, fee in enumerate(FEES):
    ax = axs[k]
    for e in ENV4:
        m, lo, hi = PNL[(fee, e)]
        ii = [ENTS.index(n) for n in order]
        ax.errorbar(m[ii], yy + off[e], xerr=[m[ii] - lo[ii], hi[ii] - m[ii]], fmt=ENV_MK[e], ms=3.4,
                    color=ENV_COL[e], ecolor=ENV_COL[e], elinewidth=0.9, capsize=0, label=e,
                    mfc=ENV_COL[e] if e != "R3sh2" else "white")
    ax.axvline(0, color="black", lw=0.8)
    ax.set_xscale("symlog", linthresh=10)
    symlog_axis(ax, "x")
    lo_, hi_ = ax.get_xlim()
    ax.set_xlim(lo_ * 1.6 if lo_ < -10 else lo_, hi_ * 1.6 if hi_ > 10 else hi_)
    ax.set_title(FEE_LAB[fee])
    ax.set_xlabel("Net PnL per 6 h window (bp, symlog)")
    ax.grid(axis="x", color="#eeeeee", lw=0.6)
    for b in yy[::2]:
        ax.axhspan(b - 0.5, b + 0.5, color="#f6f6f6", zorder=0)
axs[0].set_yticks(yy, order)
for lab in axs[0].get_yticklabels():
    lab.set_color(FAM_COL[family(lab.get_text())])
axs[0].set_ylim(-0.7, len(order) - 0.3)
fam_h = [Patch(color=c, label=f) for f, c in FAM_COL.items()]
env_h = [Line2D([], [], marker=ENV_MK[e], ls="", color=ENV_COL[e], mfc=ENV_COL[e] if e != "R3sh2" else "white",
                label=e) for e in ENV4]
fig.legend(handles=env_h + fam_h, ncol=8, loc="lower center", bbox_to_anchor=(0.5, -0.03), frameon=False)
fig.suptitle("Mean net PnL by strategy and environment (83 windows; bars: 95% day-block bootstrap CI)", y=0.995)
fig.tight_layout(rect=(0, 0.03, 1, 0.98))
save(fig, "fig4_pnl_por_estrategia")
write_csv("tab_fig4_pnl_por_estrategia", ["strategy", "family", "environment", "fee", "mean_bp", "ci95_lo",
                                          "ci95_hi"],
          [r[:7] for r in full_rows if r[2] in ENV4])

# ---------------------------------------------------------------- fig5: turnover vs R3 PnL; partial rho
turn = {e: np.log10(mat(e, HL, "traded_usdt").mean(1) + 1.0) for e in ("R2", "R3")}
m2, m3 = M_h["R2"].mean(1), M_h["R3"].mean(1)
z = (np.log(10 ** turn["R2"]) + np.log(10 ** turn["R3"])) / 2       # same covariate as extra.json (natural log)
rz = stats.rankdata(z)
res = lambda y: stats.rankdata(y) - np.polyval(np.polyfit(rz, stats.rankdata(y), 1), rz)
e2, e3 = res(m2), res(m3)
rho_t = R.spearman(turn["R3"], m3)
rho_p = float(np.corrcoef(e2, e3)[0, 1])
assert abs(rho_p - X["turnover"]["partial_spearman_R2R3_given_log_turnover"]) < 1e-9
fig, axs = plt.subplots(1, 2, figsize=(10.5, 4.0))
ax = axs[0]
for i, h in enumerate(HL):
    ax.scatter(turn["R3"][i], m3[i], s=26, color=FAM_COL[family(h)], zorder=2)
ax.set_yscale("symlog", linthresh=10)
symlog_axis(ax, "y")
label_points(ax, turn["R3"], m3, HL)
ax.axhline(0, color="black", lw=0.7)
ax.set_xlabel("log₁₀ of mean traded notional per window in R3 (USDT)")
ax.set_ylabel("Mean net PnL in R3 (bp, symlog)")
ax.set_title(f"(a) Turnover vs PnL in R3 (VIP9)\nSpearman ρ = {num(rho_t, 3)} "
             f"(with the mean R2/R3 covariate: {num(R.spearman(z, m3), 3)})")
ax.text(0.02, 0.03, "T2 does not trade in R3: notional 0 → log₁₀(1) = 0", transform=ax.transAxes, fontsize=7, color="#555")
comma_axes(ax, y=False)
ax = axs[1]
for i, h in enumerate(HL):
    ax.scatter(e2[i], e3[i], s=26, color=FAM_COL[family(h)], zorder=2)
label_points(ax, e2, e3, HL)
ax.axhline(0, color="#bbbbbb", lw=0.7), ax.axvline(0, color="#bbbbbb", lw=0.7)
ax.set_xlabel("rank in R2, residual after turnover")
ax.set_ylabel("rank in R3, residual after turnover")
ax.set_title(f"(b) R2–R3 agreement net of turnover\npartial ρ = {num(rho_p, 3)} "
             f"(ρ bruto = {num(R.spearman(m2, m3), 3)})")
comma_axes(ax)
axs[1].legend(handles=[Line2D([], [], marker="o", ls="", color=c, label=f) for f, c in FAM_COL.items() if f != "anchors"],
              frameon=False, loc="lower right")
fig.tight_layout()
save(fig, "fig5_rotacion_vs_pnl")
write_csv("tab_fig5_rotacion_vs_pnl", ["strategy", "family", "log10_notional_R3", "log10_notional_R2",
                                       "pnl_R2_bp", "pnl_R3_bp", "rank_residual_R2", "rank_residual_R3"],
          [[h, family(h), float(turn["R3"][i]), float(turn["R2"][i]), float(m2[i]), float(m3[i]), float(e2[i]),
            float(e3[i])] for i, h in enumerate(HL)])

# ---------------------------------------------------------------- fig6: rho by fee table
PAIRS6 = ["R1~R3", "R2~R3", "R3sh2~R3", "R3sh1~R3"]
P_COL = {"R1~R3": ENV_COL["R1"], "R2~R3": ENV_COL["R2"], "R3sh2~R3": ENV_COL["R3sh2"], "R3sh1~R3": OI["green"]}
P_MK = {"R1~R3": "s", "R2~R3": "D", "R3sh2~R3": "^", "R3sh1~R3": "v"}
fig, axs = plt.subplots(1, 2, figsize=(10.5, 3.6), sharey=False)
t6 = []
for j, (key, cikey, lab) in enumerate((("spearman", "spearman_ci95", "Spearman ρ"),
                                        ("kendall_b", "kendall_ci95", "Kendall τ_b"))):
    ax = axs[j]
    for k, p in enumerate(PAIRS6):
        xs = np.arange(len(FEES)) + (k - 1.5) * 0.17
        v = [ci[f][p][key] for f in FEES]
        lo = [ci[f][p][cikey][0] for f in FEES]
        hi = [ci[f][p][cikey][1] for f in FEES]
        ax.errorbar(xs, v, yerr=[np.array(v) - lo, np.array(hi) - v], fmt=P_MK[p], color=P_COL[p], ms=4.5,
                    capsize=2, lw=1, label=p.replace("~", " frente a "))
        if j == 0:
            for f, a, b_, c_ in zip(FEES, v, lo, hi):
                t6.append([f, p, a, b_, c_, ci[f][p]["kendall_b"], *ci[f][p]["kendall_ci95"], ci[f][p]["jaccard_top3"]])
    if j == 0:
        ax.axhline(0.9, color="black", ls=":", lw=0.8)
        ax.text(3.45, 0.902, "0,9 (H3)", fontsize=7, ha="right", va="bottom")
    ax.set_xticks(np.arange(len(FEES)), [FEE_LAB[f].split(" (")[0] for f in FEES])
    ax.set_ylabel(lab)
    comma_axes(ax, x=False)
    ax.set_title(f"({'ab'[j]}) {lab} with R3 by fee schedule")
h_, l_ = axs[0].get_legend_handles_labels()
fig.legend(h_, l_, ncol=4, loc="lower center", bbox_to_anchor=(0.5, -0.04), frameon=False)
fig.tight_layout(rect=(0, 0.05, 1, 1))
save(fig, "fig6_rho_por_comision")
write_csv("tab_fig6_rho_por_comision", ["fee", "pair", "spearman", "spearman_ci95_lo", "spearman_ci95_hi",
                                        "kendall_b", "kendall_ci95_lo", "kendall_ci95_hi", "jaccard_top3"], t6)

# ---------------------------------------------------------------- fig7: execution IS + square-root law
Y = json.loads(Path("runs/calib/frozen.json").read_text())
Yv = None
for k in ("impact", "impact_params_main", "impact_params"):
    if isinstance(Y.get(k), dict) and "Y" in Y[k]:
        Yv = float(Y[k]["Y"])
if Yv is None:
    Yv = float(json.loads(Path("runs/calib/cal.json").read_text())["impact_params_main"]["Y"])
T_S = 1800
sig, vol = [], []
for t in wins:                                  # evaluation real tapes (≤ 2026-11-07): sigma and volume over 30 min
    tp = MarketTape.load(S.TAPES / f"{t}.npz")
    mid = tp.mid()
    mid = mid[np.isfinite(mid)][::10]                         # 1 s
    r = np.diff(np.log(mid))
    sig.append(math.sqrt(np.sum(r ** 2) * T_S / (len(r) or 1)))
    vol.append(float(tp.tr_q.sum()) * T_S / 21600 / 1e5)      # BTC per 30 min (1 lot = 1e-5 BTC)
sig_T, V_T = float(np.median(sig)), float(np.median(vol))
fee_t = float(S.fees(st)[PRIM]["taker_bp"])
Qs = np.geomspace(1, 80, 100)
sq = 1e4 * Yv * sig_T * np.sqrt(Qs / V_T)
ex = X["execution"][PRIM]
fig, axs = plt.subplots(1, 3, figsize=(10.5, 3.7), sharey=True)
E_COL = [OI["blue"], OI["vermillion"], OI["green"], OI["purple"], OI["orange"]]
t7 = []
for k, e in enumerate(("R1", "R2", "R3")):
    ax = axs[k]
    ax.plot(Qs, sq, color="#555555", lw=1.0, ls="--", label=f"square-root law (Y = {num(Yv, 3)})")
    ax.plot(Qs, sq + fee_t, color="#555555", lw=1.0, ls=":", label=f"square root + taker fee ({num(fee_t, 1)} bp)")
    for i in range(1, 6):
        ys = [ex[f"{s}BTC"]["is_bp_mean"][e][f"E{i}_{s}"] for s in (10, 50)]
        ax.plot([10, 50], ys, marker="o", ms=4, color=E_COL[i - 1], lw=1.2, label=f"E{i}")
        for s, yv in zip((10, 50), ys):
            t7.append([e, f"E{i}", s, yv, ex[f"{s}BTC"]["filled_frac"][e][f"E{i}_{s}"]])
    ax.set_xscale("log")
    ax.set_xticks([1, 10, 50], ["1", "10", "50"])
    ax.set_xlabel("parent order size (BTC), 30 min")
    ax.set_title(e)
    comma_axes(ax, x=False)
axs[0].set_ylabel("implementation shortfall (bp, VIP9)")
axs[2].legend(frameon=False, fontsize=6.8, loc="upper left")
fig.suptitle(f"Execution E1–E5 (mean of 83 windows). Reference: σ₃₀ₘᵢₙ = {num(1e4 * sig_T, 1)} bp, "
             f"V₃₀ₘᵢₙ = {num(V_T, 0)} BTC (real evaluation-window medians)", y=1.02)
save(fig, "fig7_ejecucion")
write_csv("tab_fig7_ejecucion", ["environment", "entry", "btc", "is_bp_vip9", "fraction_executed"], t7)
write_csv("tab_fig7_referencia_raiz", ["Q_btc", "sqrt_impact_bp", "sqrt_impact_plus_fee_bp", "Y", "sigma_30min",
                                       "V_30min_btc"], [[float(a), float(b), float(b + fee_t), Yv, sig_T, V_T]
                                                        for a, b in zip(Qs[::9], sq[::9])])

# ---------------------------------------------------------------- fig8: annex
an = X["annex"]["by_strategy"]
G = ["1ms", "10ms", "50ms", "100ms"]
gx = [1, 10, 50, 100]
fig, axs = plt.subplots(1, 2, figsize=(10.5, 3.7))
t8 = []
for n, d in an.items():
    c = FAM_COL[family(n)]
    ls = {"M1": "-", "M3a": "--", "T4": "-", "T5": "--", "P1b": "-"}[n]
    mk = {"M1": "o", "M3a": "s", "T4": "^", "T5": "v", "P1b": "D"}[n]
    axs[0].plot(gx, [d[g]["net_bp_vip9_mean"] for g in G], marker=mk, ms=4, color=c, ls=ls, label=n)
    axs[1].plot(gx, [d[g]["n_fills_mean"] for g in G], marker=mk, ms=4, color=c, ls=ls, label=n)
    for g in G:
        t8.append([n, family(n), g, d[g]["net_bp_vip9_mean"], d[g]["gross_bp_mean"], d[g]["n_fills_mean"],
                   d[g]["wall_min_mean"], d[g]["n"]])
for ax in axs:
    ax.set_xscale("log")
    ax.set_xticks(gx, ["1", "10", "50", "100*"])
    ax.set_xlabel("decision grid (ms)")
    ax.axvspan(70, 140, color="#f1f1f1", zorder=0)
axs[0].set_yscale("symlog", linthresh=100)
symlog_axis(axs[0], "y", linthresh=100)
axs[0].set_ylabel("PnL neta media (bp, VIP9, symlog)")
axs[1].set_yscale("log")
axs[1].set_ylabel("fills per 6 h window")
axs[1].yaxis.set_major_formatter(FuncFormatter(lambda v, p: num(v, 0)))
axs[0].set_title("(a) PnL neta")
axs[1].set_title("(b) Number of fills")
axs[1].legend(frameon=False, fontsize=7.5, loc="center left", bbox_to_anchor=(1.01, 0.5))
fig.suptitle("EXPLORATORY annex below 100 ms (R3 only; describes the model only). 4 windows, 1 ms latency;\n"
             "*100 ms = main run with 2 ms latency", y=1.05, fontsize=9.5)
save(fig, "fig8_anexo_latencia")
write_csv("tab_fig8_anexo_latencia", ["strategy", "family", "grid", "net_pnl_vip9_bp", "gross_pnl_bp",
                                      "fills", "min_wall", "windows"], t8)

# ---------------------------------------------------------------- fig9: fidelity of order flow
fd_env = {"real (R1)": "R1", "simulated (R3)": "R3"}
Q = {}
for lab, e in fd_env.items():
    v = [IDX[(e, "T2", t)].get("feat_diag", {}) for t in wins]
    Q[lab] = {k: np.array([x.get(k) if x.get(k) is not None else np.nan for x in v], dtype=float)
              for k in ("vpin_q50", "vpin_q80", "vpin_q95", "vpin_q99", "abs_ti5_q50", "abs_ti5_q80", "abs_ti5_q95",
                        "abs_ti5_q99", "vpin_frac_defined")}
fig, axs = plt.subplots(1, 3, figsize=(11, 3.7), gridspec_kw={"width_ratios": [1.25, 1.25, 1]})
FC = {"real (R1)": OI["orange"], "simulated (R3)": OI["black"]}
for j, (pre, lab, thr, thl) in enumerate((("vpin", "VPIN (50 buckets × 20 BTC)", 0.428, "T2 threshold: calibration p80 = 0.428"),
                                          ("abs_ti5", "|TI₅ₛ|", 0.7, "T2 threshold: 0.7"))):
    ax = axs[j]
    qs = ["q50", "q80", "q95", "q99"]
    for k, (lb, d) in enumerate(Q.items()):
        data = [d[f"{pre}_{qq}"][np.isfinite(d[f"{pre}_{qq}"])] for qq in qs]
        pos = np.arange(len(qs)) + (k - 0.5) * 0.36
        bp = ax.boxplot(data, positions=pos, widths=0.3, patch_artist=True, showfliers=False, medianprops=dict(color="white"))
        for b in bp["boxes"]:
            b.set(facecolor=FC[lb], alpha=0.85, edgecolor=FC[lb])
        for w in bp["whiskers"] + bp["caps"]:
            w.set(color=FC[lb])
    ax.axhline(thr, color=OI["vermillion"], ls="--", lw=0.9)
    ax.text(len(qs) - 0.5, thr, thl, fontsize=6.5, ha="right", va="bottom", color=OI["vermillion"])
    ax.set_xticks(np.arange(len(qs)), ["p50", "p80", "p95", "p99"])
    ax.set_xlabel("quantile within the window (sampled every 1 s)")
    ax.set_ylabel("quantile value (one box = 83 windows)")
    comma_axes(ax, x=False)
    ax.set_title(f"({'ab'[j]}) {lab}")
axs[0].legend(handles=[Patch(color=c, label=l) for l, c in FC.items()], frameon=False, loc="upper left")
ax = axs[2]
envs9 = ["R1", "R2", "R3sh1", "R3sh2", "R3"]
act = {n: [float(np.mean([IDX[(e, n, t)]["metrics"]["n_fills"] > 0 for t in wins])) for e in envs9] for n in ("T2", "T6")}
xx = np.arange(len(envs9))
ax.bar(xx - 0.18, act["T2"], 0.34, color=OI["vermillion"], label="T2 (VPIN y TI)")
ax.bar(xx + 0.18, act["T6"], 0.34, color=OI["sky"], label="T6 (GBDT, q999)")
ax.set_xticks(xx, envs9)
ax.set_ylim(0, 1)
ax.set_ylabel("fraction of windows with at least one fill")
comma_axes(ax, x=False)
ax.legend(frameon=False, fontsize=7)
ax.set_title("(c) Active windows of T2 and T6")
fig.suptitle("Order-flow fidelity: real vs simulated market (83 evaluation windows)", y=1.02)
fig.tight_layout()
save(fig, "fig9_fidelidad")
t9 = []
for lb, d in Q.items():
    for k, v in d.items():
        f = v[np.isfinite(v)]
        t9.append([lb, k, float(np.median(f)) if len(f) else float("nan"), float(np.percentile(f, 10)) if len(f) else float("nan"),
                   float(np.percentile(f, 90)) if len(f) else float("nan"), int(len(f))])
for n in act:
    for e, v in zip(envs9, act[n]):
        t9.append([e, f"{n}_fraction_active_windows", v, "", "", len(wins)])
write_csv("tab_fig9_fidelidad", ["source", "variable", "median_across_windows", "p10", "p90", "windows"], t9)

# ---------------------------------------------------------------- fig10: stacked decomposition by family
FAMS = ["makers", "takers", "two-leg"]
fig, axs = plt.subplots(2, 3, figsize=(11, 6.2), gridspec_kw={"width_ratios": [6, 8, 3]})
t10 = []
for r_, fee in enumerate(("vip9", "zero")):
    for c_, fam in enumerate(FAMS):
        ax = axs[r_, c_]
        names = [h for h in HL if family(h) == fam]
        xs = np.arange(len(names))
        pos = np.zeros(len(names))
        neg = np.zeros(len(names))
        for term in ("cost", "fidelity", "endogenous"):
            v = np.array([dec[fee][term][h] for h in names])
            base = np.where(v >= 0, pos, neg)
            ax.bar(xs, v, 0.62, bottom=base, color=TERM_COL[term], label=TERM_LAB[term], edgecolor="white", lw=0.4)
            pos += np.where(v >= 0, v, 0)
            neg += np.where(v < 0, v, 0)
        ax.scatter(xs, [dec[fee]["total"][h] for h in names], marker="D", s=16, color="black", zorder=3,
                   label="total R3 − R1")
        ax.axhline(0, color="black", lw=0.7)
        ax.set_xticks(xs, names)
        for lab in ax.get_xticklabels():
            lab.set_color(FAM_COL[fam])
        comma_axes(ax, x=False)
        ax.set_title(f"{fam} · {FEE_LAB[fee]}")
        if c_ == 0:
            ax.set_ylabel("bp of clip notional")
        for h in names:
            t10.append([fee, fam, h] + [float(dec[fee][t][h]) for t in ("cost", "fidelity", "endogenous", "total")])
h_, l_ = axs[0, 0].get_legend_handles_labels()
fig.legend(h_, l_, ncol=4, loc="lower center", bbox_to_anchor=(0.5, -0.02), frameon=False)
fig.suptitle("Stacked decomposition R3 − R1 = (R2 − R1) + (R3sh2 − R2) + (R3 − R3sh2), by family\n"
             "(mean of 83 windows; each panel has its own linear scale)", y=1.0)
fig.tight_layout(rect=(0, 0.04, 1, 0.97))
save(fig, "fig10_descomposicion_por_familia")
write_csv("tab_fig10_descomposicion_por_familia", ["fee", "family", "strategy", "costs_R2_R1",
                                                   "fidelity_R3sh2_R2", "response_R3_R3sh2", "total_R3_R1"], t10)

# ---------------------------------------------------------------- fig11: reliability and noise ceiling
fig, axs = plt.subplots(1, 2, figsize=(10.5, 3.7))
ax = axs[0]
t11 = []
groups = [("pilot", e) for e in ("R1", "R2")] + [("evaluation", e) for e in ("R1", "R2", "R3sh2", "R3")]
xs = np.arange(len(groups))
FMK = {"retail": "s", "vip9": "o", "lp_rebate": "^", "zero": "D"}
FCC = {"retail": OI["orange"], "vip9": OI["black"], "lp_rebate": OI["green"], "zero": OI["sky"]}
for k, fee in enumerate(FEES):
    v = []
    for per, e in groups:
        rel = PIL[fee][e]["headline"]["spearman_brown"] if per == "pilot" else A[fee]["reliability"][e]["spearman_brown"]
        v.append(rel)
        t11.append(["fiabilidad", per, e, "", fee, rel])
    ax.scatter(xs + (k - 1.5) * 0.12, v, marker=FMK[fee], color=FCC[fee], s=22, label=FEE_LAB[fee].split(" (")[0])
ax.axvline(1.5, color="#cccccc", lw=0.8)
ax.set_xticks(xs, [f"{e}\n{p}" for p, e in groups])
ax.set_ylim(0.97, 1.002)
ax.set_ylabel("split-half reliability (Spearman–Brown)")
ax.set_title(f"(a) Reliability of the headline ranking\npilot: {PIL['windows']} windows, {PIL['days']} days; "
             f"evaluation: 83 windows, 22 days")
comma_axes(ax, x=False)
ax.legend(frameon=False, fontsize=7, loc="lower left")
ax = axs[1]
PP = [("R1", "R3"), ("R2", "R3"), ("R3sh2", "R3")]
for k, fee in enumerate(FEES):
    rel = {e: A[fee]["reliability"][e]["spearman_brown"] for e in ("R1", "R2", "R3sh2", "R3")}
    for j, (a, b) in enumerate(PP):
        ceil = math.sqrt(rel[a] * rel[b])
        rho = ci[fee][f"{a}~{b}"]["spearman"]
        x0 = j + (k - 1.5) * 0.17
        ax.plot([x0, x0], [rho, ceil], color=FCC[fee], lw=1)
        ax.scatter([x0], [ceil], marker="_", s=80, color=FCC[fee])
        ax.scatter([x0], [rho], marker=FMK[fee], s=22, color=FCC[fee], label=FEE_LAB[fee].split(" (")[0] if j == 0 else None)
        t11.append(["ceiling", "evaluation", f"{a}~{b}", rho, fee, ceil])
ax.set_xticks(range(len(PP)), [f"{a} vs {b}" for a, b in PP])
ax.set_ylabel("observed ρ (marker) and noise ceiling √(rel·rel) (bar)")
ax.set_title("(b) Observed ρ vs noise ceiling (informativeness threshold: 0.7)")
ax.set_ylim(0.75, 1.01)
comma_axes(ax, x=False)
ax.legend(frameon=False, fontsize=7, loc="lower right")
fig.tight_layout()
save(fig, "fig11_fiabilidad")
write_csv("tab_fig11_fiabilidad", ["kind", "period", "env_or_pair", "observed_rho", "fee", "value"], t11)
print(json.dumps({"Y": Yv, "sigma_30min": sig_T, "V_30min_btc": V_T, "fee_taker": fee_t}))
