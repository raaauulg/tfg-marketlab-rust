"""Analysis of a rule x action campaign (output of `t3d.replay_actions`).

    python -m t3d.analysis_actions RUN_DIR

Reads `<window>.jsonl`, `<window>.events.npz` and `features_keep.json` from RUN_DIR and writes `ANALYSIS.md` there
(also printed). Sections:
(a) Per-entry table: mean net PnL per window (VIP9, lp_rebate, zero fees) with a 95 % day-bootstrap CI, accepted
    events, passive-entry fill rate, maker share.
(b) Adverse selection of passive execution: for each (base, rule), compares the market action A0 with the passive
    ones: gross per trade conditional on fill, fill rate and the "gross that is lost" (unfilled trades), using the
    recorded accepted events.
(c) Hypotheses M7-M10: within passive entries, fill rate and conditional gross by group (thin own queue
    `q_same_rel`, spread > 1, streak `imb_streak`/`ofi_streak`, `vol_ratio`).
"""
from __future__ import annotations

import argparse
import glob
import json
from pathlib import Path

import numpy as np

from .stats import day_bootstrap

LAB = ("filled", "gross", "net_vip9", "net_lp", "net_zero", "maker_in", "maker_out", "hold_s")


def load(run: Path):
    """Load per-entry rows (jsonl), the kept feature names and per-entry accepted-event arrays (X, meta, lab, win)."""
    rows = []
    for f in sorted(glob.glob(str(run / "*.jsonl"))):
        rows += [json.loads(l) for l in open(f)]
    keep = json.loads((run / "features_keep.json").read_text())
    ev = {}
    for f in sorted(glob.glob(str(run / "*.events.npz"))):
        tok = Path(f).name[:13]
        z = np.load(f)
        names = sorted({k.rsplit("|", 1)[0] for k in z.files})
        for n in names:
            d = ev.setdefault(n, {"X": [], "meta": [], "lab": [], "win": [], "n_events": 0})
            X, meta, lab = z[n + "|X"], z[n + "|meta"], z[n + "|lab"]
            d["X"].append(X)
            d["meta"].append(meta)
            d["lab"].append(lab)
            d["win"].append(np.array([tok] * len(X)))
            d["n_events"] += int(z[n + "|n_events"][0])
    for n, d in ev.items():
        for k in ("X", "meta", "lab", "win"):
            d[k] = np.concatenate(d[k]) if d[k] else np.zeros((0,))
    return rows, keep, ev


def table(rows: list) -> list:
    """Aggregate rows by entry: mean net PnL per window (three fee tables) with day-bootstrap CIs, fills, maker share."""
    out = []
    by = {}
    for r in rows:
        by.setdefault(r["entry"], []).append(r)
    for e, rs in sorted(by.items()):
        days = [r["window"][:8] for r in rs]
        res = {"entry": e, "windows": len(rs)}
        for fee in ("vip9", "lp_rebate", "zero"):
            x = np.array([r["metrics"][f"net_bp[{fee}]"] for r in rs], float)
            b = day_bootstrap(x, days, B=2000)
            res[fee] = (b["mean"], b["lo"], b["hi"])
        res["fills"] = float(np.mean([r["metrics"]["n_fills"] for r in rs]))
        res["maker"] = float(np.nanmean([r["metrics"]["maker_share"] for r in rs]))
        fs = [r["filter"] for r in rs]
        res["events"] = float(np.mean([f["events"] for f in fs]))
        res["accepted"] = float(np.mean([f["accepted"] for f in fs]))
        res["pfill"] = float(np.nanmean([f.get("passive_entry_fill", np.nan) for f in fs]))
        out.append(res)
    return out


def fmt_table(tab: list) -> str:
    """Markdown rendering of `table`."""
    L = ["| entry | windows | events/w | accepted/w | passive fill | fills/w | maker | net VIP9 [CI] | net lp_rebate [CI] | net zero [CI] |",
         "|---|---|---|---|---|---|---|---|---|---|"]
    for r in tab:
        c = lambda k: f"{r[k][0]:+.0f} [{r[k][1]:+.0f}, {r[k][2]:+.0f}]"
        L.append(f"| {r['entry']} | {r['windows']} | {r['events']:.0f} | {r['accepted']:.1f} | {r['pfill']:.2f} | {r['fills']:.0f} | "
                 f"{r['maker']:.2f} | {c('vip9')} | {c('lp_rebate')} | {c('zero')} |")
    return "\n".join(L)


def adverse(ev: dict, keep: list) -> str:
    """Per (base, rule): market action vs passive actions, conditional on fill."""
    L = ["| base|rule | action | accepted | filled | P(fill) | gross/trade market | gross/trade passive (filled) | gross unfilled (market) | net VIP9/trade (filled) | net lp/trade (filled) | maker in/out |",
         "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    groups = {}
    for n, d in ev.items():
        base, rule, act = n.split("|")
        groups.setdefault((base, rule), {})[act] = d
    for (base, rule), acts in sorted(groups.items()):
        a0 = acts.get("A0_mkt")
        for act, d in sorted(acts.items()):
            lab = d["lab"]
            if len(lab) == 0:
                continue
            filled = lab[:, 0] > 0
            g = lab[:, 1]
            # market gross of the SAME events (if A0 exists with the same eid/window) for the unfilled ones
            miss = np.nan
            if a0 is not None and len(a0["lab"]):
                key0 = {(w, int(m[0])): i for i, (w, m) in enumerate(zip(a0["win"], a0["meta"]))}
                idx = [key0.get((w, int(m[0]))) for w, m in zip(d["win"][~filled], d["meta"][~filled])]
                idx = [i for i in idx if i is not None]
                if idx:
                    miss = float(np.nanmean(a0["lab"][idx, 1]))
            mk = f"{np.nanmean(lab[filled, 5]):.2f}/{np.nanmean(lab[filled, 6]):.2f}" if filled.any() else "-"
            L.append(f"| {base}|{rule} | {act} | {len(lab)} | {int(filled.sum())} | {filled.mean():.2f} | "
                     f"{(np.nanmean(a0['lab'][:, 1]) if a0 is not None and len(a0['lab']) else np.nan):+.2f} | "
                     f"{(np.nanmean(g[filled]) if filled.any() else np.nan):+.2f} | {miss:+.2f} | "
                     f"{(np.nanmean(lab[filled, 2]) if filled.any() else np.nan):+.2f} | "
                     f"{(np.nanmean(lab[filled, 3]) if filled.any() else np.nan):+.2f} | {mk} |")
    return "\n".join(L)


def mechanisms(ev: dict, keep: list) -> str:
    """M7-M10 within actions with passive entry: fill rate and conditional gross by group."""
    K = {f: i for i, f in enumerate(keep)}
    conds = {
        "M7 thin own queue (q_same_rel < 0.5)": lambda X: X[:, K["q_same_rel"]] < 0.5,
        "M7c thick own queue (q_same_rel > 1.5)": lambda X: X[:, K["q_same_rel"]] > 1.5,
        "M8 spread > 1": lambda X: X[:, K["spread"]] > 1,
        "M9 long streak (imb_streak >= 5)": lambda X: X[:, K["imb_streak"]] >= 5,
        "M9c short streak (imb_streak <= 1)": lambda X: X[:, K["imb_streak"]] <= 1,
        "M10 vol_ratio < 0.8": lambda X: X[:, K["vol_ratio"]] < 0.8,
        "M10c vol_ratio > 1.5": lambda X: X[:, K["vol_ratio"]] > 1.5,
    }
    L = ["| entry | group | n | P(fill) | gross/trade (filled) | net VIP9/trade (filled) | net lp/trade (filled) |",
         "|---|---|---|---|---|---|---|"]
    for n, d in sorted(ev.items()):
        base, rule, act = n.split("|")
        if "pas" not in act or len(d["lab"]) == 0:
            continue
        X, lab = d["X"], d["lab"]
        filled = lab[:, 0] > 0
        L.append(f"| {n} | all | {len(lab)} | {filled.mean():.2f} | {np.nanmean(lab[filled, 1]) if filled.any() else np.nan:+.2f} | "
                 f"{np.nanmean(lab[filled, 2]) if filled.any() else np.nan:+.2f} | {np.nanmean(lab[filled, 3]) if filled.any() else np.nan:+.2f} |")
        for name, fn in conds.items():
            with np.errstate(invalid="ignore"):
                m = fn(X)
            if m.sum() < 20:
                continue
            f2 = filled & m
            L.append(f"| {n} | {name} | {int(m.sum())} | {filled[m].mean():.2f} | {np.nanmean(lab[f2, 1]) if f2.any() else np.nan:+.2f} | "
                     f"{np.nanmean(lab[f2, 2]) if f2.any() else np.nan:+.2f} | {np.nanmean(lab[f2, 3]) if f2.any() else np.nan:+.2f} |")
    return "\n".join(L)


def main():
    ap = argparse.ArgumentParser(description="Analyse a rule x action replay campaign (output of t3d.replay_actions).")
    ap.add_argument("run", help="campaign directory produced by t3d.replay_actions")
    a = ap.parse_args()
    run = Path(a.run)
    rows, keep, ev = load(run)
    tab = table(rows)
    out = ["# Rule x action campaign: " + run.name, "", f"Windows: {sorted({r['window'] for r in rows})}", "",
           "## PnL per entry (mean per window, bp of the clip; 95 % day-bootstrap CI)", "", fmt_table(tab), "",
           "## Adverse selection: market vs passive, conditional on fill", "", adverse(ev, keep), "",
           "## Mechanisms M7-M10 (passive entries)", "", mechanisms(ev, keep), ""]
    (run / "ANALYSIS.md").write_text("\n".join(out))
    print("\n".join(out))


if __name__ == "__main__":
    main()
