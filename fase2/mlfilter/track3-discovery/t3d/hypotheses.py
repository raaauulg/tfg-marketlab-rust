"""Mechanism hypotheses M1-M6 (design doc section 6), fixed before looking at the search and tested as explicit rules.

For each (hypothesis, base): group G = events satisfying the condition; the conditional gross edge per event (mid
markout at 5 s in the signal direction, `fwd_5`, and the gross PnL of the virtual trade) is compared between G and its
complement, using the studentized difference of per-window means (blocks = days) and Romano-Wolf step-down
(day bootstrap, B = 2000) within the family of all (hypothesis, base) pairs. The VIP9 net PnL per window of the
"execute only G" policy (sequential evaluator) is also reported.

    python -m t3d.hypotheses [--out runs/hypotheses]

Input: development cache (`build_matrix`). Output: `hypotheses.json` and `hypotheses.md` in the output directory.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from .evaluate import EventSet
from .features import ALL
from .search import load_cache

ROOT = Path(__file__).resolve().parents[1]
F = {f: i for i, f in enumerate(ALL)}


def q(X, f, p):
    """Quantile p of feature f over the finite values of the cache."""
    c = X[:, F[f]]
    return float(np.nanquantile(c, p))


def hypotheses(base: str, X: np.ndarray) -> dict:
    """Boolean conditions (masks) per hypothesis; relative thresholds use quantiles of the set itself."""
    g = lambda f: X[:, F[f]]
    H = {}
    with np.errstate(invalid="ignore"):
        if base == "T3":
            H["M1_spread1_cola_fina"] = (g("spread") == 1) & (g("q_cons_rel") < 1.0)
            H["M1b_cola_fina_p20"] = g("q_cons_rel") < q(X, "q_cons_rel", 0.2)
        if base == "T4":
            H["M2_rafaga_vol"] = (g("vol_ratio") > q(X, "vol_ratio", 0.8)) & (np.abs(g("gap03")) > q(X, "d_gap03", 0.5))
            H["M2b_rafaga_vol_sola"] = g("vol_ratio") > q(X, "vol_ratio", 0.8)
        if base == "T5":
            H["M3_cola_fina_flujo"] = (g("q_cons_rel") < q(X, "q_cons_rel", 0.2)) & (g("d_ti1") > 0)
            H["M3b_cola_fina_sola"] = g("q_cons_rel") < q(X, "q_cons_rel", 0.2)
        if base in ("T3", "T5"):
            H["M4_perp_confirma"] = g("d_gap03") > 0
        else:
            H["M4_libro_confirma"] = (g("d_ofi_z1") > 0) | (g("d_imb1") > 0)
        H["M5_novedad"] = ~(g("last_dir_s") < 1.5)          # no same-direction signal in the last 1.5 s (or the first one)
        H["M5b_rancia"] = g("last_dir_s") < 1.5
        H["M6_volumen_alto"] = g("lots30") > q(X, "lots30", 0.8)
        H["M2x_vol_ratio_alto"] = g("vol_ratio") > q(X, "vol_ratio", 0.8)   # volatility burst, for all bases
    return H


def per_window_means(v: np.ndarray, mask: np.ndarray, win: np.ndarray, n_win: int):
    """Per-window mean of v over the events in mask (NaN if the window has none) and the counts."""
    s = np.bincount(win[mask], weights=np.nan_to_num(v[mask]), minlength=n_win)
    c = np.bincount(win[mask & np.isfinite(v)], minlength=n_win)
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(c > 0, s / np.maximum(c, 1), np.nan), c


def studentized_diff(vg: np.ndarray, vc: np.ndarray, days: np.ndarray):
    """Difference of per-window means (G - complement), windows weighted equally, with day-block standard error.
Returns (mean, se, t, per-window differences, their days)."""
    d = vg - vc
    ok = np.isfinite(d)
    d, dd = d[ok], days[ok]
    ud = np.unique(dd)
    dm = np.array([d[dd == u].mean() for u in ud])
    m = float(d.mean())
    se = float(dm.std(ddof=1) / np.sqrt(len(ud))) if len(ud) > 1 else np.nan
    return m, se, (m / se if se and se > 0 else np.nan), d, dd


def romano_wolf(stats: list, diffs: list, days_list: list, B: int = 2000, seed: int = 20261111) -> list:
    """Romano-Wolf step-down (one-sided, H1: difference > 0) with a day bootstrap of the studentized maxima.
    stats: observed t; diffs/days_list: per-window differences and their day, per hypothesis. Returns adjusted p-values."""
    rng = np.random.default_rng(seed)
    K = len(stats)
    ud = [np.unique(dd) for dd in days_list]
    # bootstrap: resample days (with replacement) with the same day draw for all hypotheses to preserve dependence
    all_days = np.unique(np.concatenate(days_list))
    tb = np.empty((B, K))
    for b in range(B):
        pick = rng.integers(0, len(all_days), len(all_days))
        chosen = all_days[pick]
        for k in range(K):
            d, dd = diffs[k], days_list[k]
            parts = [d[dd == u] for u in chosen if (dd == u).any()]
            if len(parts) < 2:
                tb[b, k] = 0.0
                continue
            x = np.concatenate(parts)
            dm = np.array([p.mean() for p in parts])
            se = dm.std(ddof=1) / np.sqrt(len(parts))
            tb[b, k] = (x.mean() - d.mean()) / se if se > 0 else 0.0
    order = np.argsort(-np.asarray(stats))
    p = np.full(K, np.nan)
    prev = 0.0
    for r, k in enumerate(order):
        rest = order[r:]
        mx = tb[:, rest].max(1)
        pk = float((mx >= stats[k]).mean())
        pk = max(pk, prev)
        p[k] = pk
        prev = pk
    return p.tolist()


def main(out: Path):
    out.mkdir(parents=True, exist_ok=True)
    rows = []
    stats_f5, diffs_f5, days_f5 = [], [], []
    for base in ("T3", "T4", "T5"):
        X, es, z = load_cache(base)
        win = z["win"].astype(int)
        days = np.array(es.days)[win]
        fwd5 = z["fwd_5"].astype(float)
        gross = z["gross_bp"].astype(float)
        net = z["net_vip9"].astype(float)
        for name, m in hypotheses(base, X).items():
            m = m & np.isfinite(fwd5)
            comp = ~m & np.isfinite(fwd5)
            res = {"base": base, "hyp": name, "n_G": int(m.sum()), "frac_G": float(m.mean()),
                   "mean_fwd5_G": float(np.nanmean(fwd5[m])) if m.any() else np.nan,
                   "mean_fwd5_C": float(np.nanmean(fwd5[comp])) if comp.any() else np.nan,
                   "mean_gross_G": float(np.nanmean(gross[m])) if m.any() else np.nan,
                   "mean_gross_C": float(np.nanmean(gross[comp])) if comp.any() else np.nan,
                   "mean_net_vip9_G": float(np.nanmean(net[m])) if m.any() else np.nan}
            wg, _ = per_window_means(fwd5, m, win, es.n_win)
            wc, _ = per_window_means(fwd5, comp, win, es.n_win)
            d_m, d_se, d_t, d, dd = studentized_diff(wg, wc, np.array(es.days))
            res.update({"diff_fwd5": d_m, "se_fwd5": d_se, "t_fwd5": d_t})
            wg2, _ = per_window_means(gross, m, win, es.n_win)
            wc2, _ = per_window_means(gross, comp, win, es.n_win)
            g_m, g_se, g_t, _, _ = studentized_diff(wg2, wc2, np.array(es.days))
            res.update({"diff_gross": g_m, "se_gross": g_se, "t_gross": g_t})
            pnl, cnt = es.pnl(m)
            res.update({"policy_net_vip9_mean": float(pnl.mean()), "policy_net_vip9_se": float(pnl.std(ddof=1) / np.sqrt(es.n_win)),
                        "policy_acc_per_win": float(cnt.mean())})
            stats_f5.append(d_t if np.isfinite(d_t) else 0.0)
            diffs_f5.append(d)
            days_f5.append(dd)
            rows.append(res)
    p_rw = romano_wolf(stats_f5, diffs_f5, days_f5)
    for r, p in zip(rows, p_rw):
        r["p_rw_fwd5"] = p
    (out / "hypotheses.json").write_text(json.dumps(rows, indent=1))
    lines = ["| base | hypothesis | n_G | %G | fwd5 G | fwd5 C | diff fwd5 (t) | p RW | gross G | gross C | net VIP9 policy/window (acc/w) |",
             "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        lines.append(f"| {r['base']} | {r['hyp']} | {r['n_G']} | {100 * r['frac_G']:.1f} | {r['mean_fwd5_G']:.3f} | {r['mean_fwd5_C']:.3f} | "
                     f"{r['diff_fwd5']:+.3f} ({r['t_fwd5']:+.2f}) | {r['p_rw_fwd5']:.3f} | {r['mean_gross_G']:.3f} | {r['mean_gross_C']:.3f} | "
                     f"{r['policy_net_vip9_mean']:+.0f} ± {r['policy_net_vip9_se']:.0f} ({r['policy_acc_per_win']:.0f}) |")
    (out / "hypotheses.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Test the preregistered mechanism hypotheses M1-M6 on the development set.")
    ap.add_argument("--out", help="output directory", default=str(ROOT / "runs" / "hypotheses"))
    main(Path(ap.parse_args().out))
