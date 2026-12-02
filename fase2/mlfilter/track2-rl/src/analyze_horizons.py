"""Edge map of the base signals on the development windows (full-information counterfactuals, R2 pricing).

For each signal: mean gross round-trip PnL (bp of ref) at fixed horizons and with the base reversal exit, overall
and by decile of |strength|; day-block bootstrap CIs; the same-horizon oracle ceiling; and a validation of the
counterfactual pricing against the pilot campaign (runs/pilot, R2, 39 windows): emulated Taker cadence vs recorded.
Writes runs/analysis/horizons.json and prints a summary. Dev windows only.

    python src/analyze_horizons.py
"""
from __future__ import annotations

import glob
import gzip
import json
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402
import labels as L  # noqa: E402

C.one_thread()
OUT = C.RUNS / "analysis"
H = L.HORIZONS_S
BASE = {"T3": (5.0, False), "T4": (1.0, True), "T5": (1.0, True)}     # frozen H_s and whether the base exits on reversal


def block_boot_mean(vals: np.ndarray, days: np.ndarray, B: int = 2000, seed: int = 20261115):
    """Mean and 95% CI of the per-event values, resampling DAYS (clusters) with replacement."""
    rng = np.random.default_rng(seed)
    ud = np.unique(days)
    sums = {d: (np.nansum(vals[days == d]), np.sum(np.isfinite(vals[days == d]))) for d in ud}
    s = np.array([sums[d][0] for d in ud])
    n = np.array([sums[d][1] for d in ud])
    m = s.sum() / max(1, n.sum())
    reps = []
    for _ in range(B):
        i = rng.integers(0, len(ud), len(ud))
        reps.append(s[i].sum() / max(1, n[i].sum()))
    lo, hi = np.percentile(reps, [2.5, 97.5])
    return float(m), float(lo), float(hi)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    toks = sorted(p.stem for p in (C.RUNS / "events").glob("*.npz"))
    toks = [t for t in toks if not t.endswith(".tmp")]
    print(f"windows with events: {len(toks)}")
    per_sig = {s: defaultdict(list) for s in C.SIGNALS}
    val_rows = []
    pilot = {}
    for f in glob.glob(str(C.XOVER / "runs/pilot/*.jsonl")):
        for line in open(f):
            r = json.loads(line)
            if r["env"] == "R2" and r["entry"] in C.SIGNALS:
                pilot[(r["window"], r["entry"])] = r["metrics"]
    for tok in toks:
        ev = L.load_events(tok)
        day = C.day_of(tok)
        tab = L.horizon_table(ev, H, reversal=False)
        tab_rev = L.horizon_table(ev, H, reversal=True)
        for i, s in enumerate(C.SIGNALS):
            m = ev["ev_sig"] == i
            d = per_sig[s]
            d["g"].append(tab[m])
            d["g_rev"].append(tab_rev[m])
            d["strength"].append(np.abs(ev["ev_strength"][m]))
            d["X"].append(ev["ev_X"][m])
            d["day"].append(np.full(m.sum(), int(day)))
            d["window"].append(np.full(m.sum(), toks.index(tok)))
            Hs, rev = BASE[s]
            em = L.emulate_taker(ev, i, Hs, rev)
            p = pilot.get((tok, s))
            val_rows.append({"window": tok, "signal": s, "emul_n_rt": em["n_rt"], "emul_gross_bp": em["gross_bp"],
                             "emul_net_vip9": em["net_bp_vip9"],
                             "pilot_gross_bp": p["gross_bp"] if p else None,
                             "pilot_net_vip9": p["net_bp[vip9]"] if p else None,
                             "pilot_turnover_clips": p["traded_usdt"] / p["ref_usdt"] if p else None})
    res = {"horizons_s": list(H), "signals": {}, "validation": val_rows}
    for s in C.SIGNALS:
        d = per_sig[s]
        g = np.concatenate(d["g"]); gr = np.concatenate(d["g_rev"]); st = np.concatenate(d["strength"])
        day = np.concatenate(d["day"])
        n = len(g)
        out = {"n_events": int(n), "n_windows": len(toks), "events_per_window": n / len(toks), "fixed": {}, "reversal": {}}
        for j, h in enumerate(H):
            m, lo, hi = block_boot_mean(g[:, j], day)
            out["fixed"][h] = {"mean": m, "ci": [lo, hi], "sd": float(np.nanstd(g[:, j])),
                               "frac_gt_fee": float(np.nanmean(g[:, j] > C.RT_FEE_BP["vip9"]))}
            m2, lo2, hi2 = block_boot_mean(gr[:, j], day)
            out["reversal"][h] = {"mean": m2, "ci": [lo2, hi2], "sd": float(np.nanstd(gr[:, j]))}
        # by decile of |strength| (fixed horizons)
        q = np.nanquantile(st, np.linspace(0, 1, 11))
        dec = np.clip(np.searchsorted(q, st, side="right") - 1, 0, 9)
        out["by_strength_decile"] = {int(k): {"strength_range": [float(q[k]), float(q[k + 1])],
                                             "mean_by_h": [float(np.nanmean(g[dec == k, j])) for j in range(len(H))],
                                             "n": int((dec == k).sum())} for k in range(10)}
        # same-horizon oracle ceiling (base rule), per window: sum over events of max(0, g - fee)
        Hs, rev = BASE[s]
        jb = H.index(int(Hs)) if int(Hs) in H else None
        gb = (gr if rev else g)[:, jb]
        win = np.concatenate(d["window"])
        per_w = [np.nansum(np.maximum(0, gb[win == w] - C.RT_FEE_BP["vip9"])) for w in np.unique(win)]
        out["oracle_same_horizon_net_bp_per_window"] = float(np.mean(per_w))
        out["base_rule_mean_gross_bp_per_rt"] = float(np.nanmean(gb))
        # best fixed-horizon oracle per window (choose per event the best h, net of fee, or skip)
        best = np.nanmax(np.concatenate([g, gr], axis=1), axis=1)
        per_w2 = [np.nansum(np.maximum(0, best[win == w] - C.RT_FEE_BP["vip9"])) for w in np.unique(win)]
        out["oracle_best_horizon_net_bp_per_window"] = float(np.mean(per_w2))
        res["signals"][s] = out
        print(f"\n== {s}: {n} events ({n/len(toks):.0f}/window); base rule gross/rt = {out['base_rule_mean_gross_bp_per_rt']:.3f} bp; "
              f"oracle same-horizon = {out['oracle_same_horizon_net_bp_per_window']:.1f} bp/window; "
              f"oracle best-horizon = {out['oracle_best_horizon_net_bp_per_window']:.1f} bp/window")
        print("  h(s)   fixed mean [CI]            sd    P(g>4.6) | reversal mean [CI]")
        for h in H:
            f, r = out["fixed"][h], out["reversal"][h]
            print(f"  {h:4d}  {f['mean']:+.3f} [{f['ci'][0]:+.3f},{f['ci'][1]:+.3f}]  {f['sd']:5.2f}  {f['frac_gt_fee']:.3f}   | {r['mean']:+.3f} [{r['ci'][0]:+.3f},{r['ci'][1]:+.3f}]")
        print("  top |strength| decile mean by h:", np.round(out["by_strength_decile"][9]["mean_by_h"], 3))
        print("  bottom decile mean by h:        ", np.round(out["by_strength_decile"][0]["mean_by_h"], 3))
    # validation summary
    vr = [r for r in val_rows if r["pilot_gross_bp"] is not None]
    if vr:
        for s in C.SIGNALS:
            rs = [r for r in vr if r["signal"] == s]
            eg = np.mean([r["emul_gross_bp"] for r in rs]); pg = np.mean([r["pilot_gross_bp"] for r in rs])
            en = np.mean([r["emul_net_vip9"] for r in rs]); pn = np.mean([r["pilot_net_vip9"] for r in rs])
            ert = np.mean([r["emul_n_rt"] for r in rs]); prt = np.mean([r["pilot_turnover_clips"] / 2 for r in rs])
            corr = np.corrcoef([r["emul_gross_bp"] for r in rs], [r["pilot_gross_bp"] for r in rs])[0, 1]
            print(f"validation {s} ({len(rs)} pilot windows): gross emul {eg:+.1f} vs pilot {pg:+.1f} bp; net emul {en:+.1f} vs pilot {pn:+.1f}; "
                  f"round trips {ert:.0f} vs {prt:.0f}; corr(gross by window) = {corr:.3f}")
    (OUT / "horizons.json").write_text(json.dumps(res, indent=1, default=float))


if __name__ == "__main__":
    main()
