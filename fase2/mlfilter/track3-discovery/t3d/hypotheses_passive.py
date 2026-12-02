"""Hypotheses M7-M10 on passive execution, with the v2 offline labels over the 97 development windows.

For each base and for the passive entry at the touch with TTL 5 s (cancel on expiry), within each group G:
  * P(fill) = P(pe_R2_full_s <= 5);
  * gross per filled trade (offline: mid return up to t_fill + H_base, entry half a tick better than the mid)
    versus the gross of the same signal executed at market (exec_gross_bp);
  * the difference "passive filled - market" per window (day-studentized statistic) and Romano-Wolf over the family.
Also reported are hypothesis M11 (queue imbalance q_opp/q_same, extreme d_imb1, and recent flow d_ti1 > 0.5) and, for
T4, the freshness of the perp lead (large |gap03| = recent lead).

    python -m t3d.hypotheses_passive [--out runs/hypotheses_passive]

Input: development cache and harness labels (see `actions_offline`). Output: `hypotheses_passive.json` / `.md`.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from .actions_offline import MENU, ActionLabels
from .features import ALL
from .hypotheses import per_window_means, romano_wolf, studentized_diff

ROOT = Path(__file__).resolve().parents[1]
F = {f: i for i, f in enumerate(ALL)}


def groups(base: str, X: np.ndarray) -> dict:
    """Boolean group masks M7-M11 (relative thresholds are quantiles of the base's own feature distribution)."""
    g = lambda f: X[:, F[f]]
    q = lambda f, p: float(np.nanquantile(g(f), p))
    with np.errstate(invalid="ignore"):
        H = {
            "M7_cola_propia_fina": g("q_same_lots") < q("q_same_lots", 0.2),
            "M7c_cola_propia_gruesa": g("q_same_lots") > q("q_same_lots", 0.8),
            "M8_spread_gt1": g("spread") > 1,
            "M9_senal_fresca": g("imb_streak") <= 1,
            "M9c_senal_vieja": g("imb_streak") >= 5,
            "M10_vol_baja": g("vol_ratio") < q("vol_ratio", 0.2),
            "M10c_vol_alta": g("vol_ratio") > q("vol_ratio", 0.8),
            "M11_desequilibrio_extremo": g("d_imb1") > q("d_imb1", 0.8),
            "M11b_flujo_reciente": g("d_ti1") > 0.5,
            "M11c_flujo_contrario": g("d_ti1") < -0.5,
        }
        if base == "T4":
            H["M9p_adelanto_grande"] = np.abs(g("gap03")) > q("d_gap03", 0.8)
    return H


def main(out: Path):
    out.mkdir(parents=True, exist_ok=True)
    rows, stats, diffs, days_l = [], [], [], []
    act = MENU["A2_pas5c"]
    for base in ("T3", "T4", "T5"):
        L = ActionLabels(base)
        X, es = L.X, L.es
        days = np.array(es.days)[L.win]
        gross_p, hold, mi, mo = L.trade(act)
        filled = np.isfinite(gross_p)
        gm = L.gross_base                               # market gross of the same signal (virtual trade)
        ok = np.isfinite(gm)
        allm = np.ones(len(X), bool)
        for name, m in [("todos", allm)] + list(groups(base, X).items()):
            m = m & ok
            r = {"base": base, "grupo": name, "n": int(m.sum()), "frac": float(m.mean()),
                 "p_fill": float(filled[m].mean()) if m.any() else np.nan,
                 "gross_mkt": float(np.nanmean(gm[m])) if m.any() else np.nan,
                 "gross_pass_filled": float(np.nanmean(gross_p[m & filled])) if (m & filled).any() else np.nan,
                 "gross_mkt_of_filled": float(np.nanmean(gm[m & filled])) if (m & filled).any() else np.nan,
                 "gross_mkt_of_unfilled": float(np.nanmean(gm[m & ~filled])) if (m & ~filled).any() else np.nan}
            # per-window difference: passive filled - market (same window, same group)
            wp, _ = per_window_means(gross_p, m & filled, L.win, es.n_win)
            wm, _ = per_window_means(gm, m, L.win, es.n_win)
            d_m, d_se, d_t, d, dd = studentized_diff(wp, wm, np.array(es.days))
            r.update({"diff_pass_minus_mkt": d_m, "se": d_se, "t": d_t})
            if name != "todos":
                stats.append(d_t if np.isfinite(d_t) else 0.0)
                diffs.append(d)
                days_l.append(dd)
                r["rw_idx"] = len(stats) - 1
            rows.append(r)
    p = romano_wolf(stats, diffs, days_l)
    for r in rows:
        if "rw_idx" in r:
            r["p_rw"] = p[r.pop("rw_idx")]
    (out / "hypotheses_passive.json").write_text(json.dumps(rows, indent=1, default=float))
    L2 = ["| base | group | n | %G | P(fill) | gross market | gross passive (filled) | gross market of the filled | gross market of the UNfilled | passive - market (t) | p RW |",
          "|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        L2.append(f"| {r['base']} | {r['grupo']} | {r['n']} | {100 * r['frac']:.0f} | {r['p_fill']:.3f} | {r['gross_mkt']:+.3f} | "
                  f"{r['gross_pass_filled']:+.3f} | {r['gross_mkt_of_filled']:+.3f} | {r['gross_mkt_of_unfilled']:+.3f} | "
                  f"{r['diff_pass_minus_mkt']:+.3f} ({r['t']:+.1f}) | {r.get('p_rw', float('nan')):.3f} |")
    (out / "hypotheses_passive.md").write_text("\n".join(L2) + "\n")
    print("\n".join(L2))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Test the passive-execution hypotheses M7-M11 on the development set.")
    ap.add_argument("--out", help="output directory", default=str(ROOT / "runs" / "hypotheses_passive"))
    main(Path(ap.parse_args().out))
