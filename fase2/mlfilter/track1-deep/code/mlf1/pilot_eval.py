"""Offline evaluation of exported artifacts on development events of chosen periods (the single pilot look).

  python -m mlf1.pilot_eval --periods pilot ART_DIR [ART_DIR ...] [--gap thr,hold]

For each artifact: runs the traced model over all events of its base in the periods (same inputs as online), applies
the term-structure policy with the artifact's margin, and reports per-window PnL at vip9/zero/lp_rebate with
day-bootstrap CIs, acceptance rate, chosen horizons, plus the base-rule mu rule and references (oracle, accept-all).
`--gap thr,hold` also evaluates the mechanistic T4 gap rule. Writes <ART_DIR>/pilot_<periods>.json.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

import numpy as np

os.environ.setdefault("OMP_NUM_THREADS", "1")
import torch  # noqa: E402

torch.set_num_threads(1)

from mlfcommon.cv import policy_pnl  # noqa: E402

from . import data as D  # noqa: E402
from . import policy as P  # noqa: E402
from . import policy_ts as TS  # noqa: E402


def predict_artifact(art: Path, df, arr, store, bs=4096):
    meta = json.loads((art / "meta.json").read_text())
    m = torch.jit.load(str(art / "model.pt"), map_location="cpu").eval()
    n_bars = int(meta["ctx_bars"])
    n = len(df)
    mu, mu_h, size = np.zeros(n), np.zeros((n, len(D.H_S)), np.float32), np.zeros(n)
    with torch.no_grad():
        for s in range(0, n, bs):
            idx = np.arange(s, min(n, s + bs))
            tab = torch.from_numpy(arr["Xtab"][idx])
            ctx = torch.from_numpy(store.gather(arr["window"][idx], arr["bar_k"][idx], arr["side"][idx], n_bars)) \
                if n_bars else torch.zeros(len(idx), 1, D.N_CTX)
            o = m(tab, ctx)
            mu[idx], size[idx] = o[0].numpy(), o[3].numpy()
            if o[4].shape[1] == len(D.H_S):
                mu_h[idx] = o[4].numpy()
    return meta, mu, mu_h, size


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("arts", nargs="+")
    ap.add_argument("--periods", default="pilot")
    ap.add_argument("--gap", default=None)
    a = ap.parse_args()
    periods = a.periods.split(",")
    out_all = {}
    for art in a.arts:
        art = Path(art).resolve()
        meta = json.loads((art / "meta.json").read_text())
        base = meta["base"]
        df = D.load([base], periods)
        arr = D.arrays(df)
        store = D.BarStore().load(np.unique(arr["window"]))
        meta, mu, mu_h, size = predict_artifact(art, df, arr, store)
        res = {"artifact": str(art), "base": base, "periods": periods, "n_events": int(len(df)),
               "windows": int(df["window"].nunique()), "policy": meta.get("policy"), "ts_margin": meta.get("ts_margin")}
        margin = float(meta.get("ts_margin") or 0.0)
        hold, acc = TS.choose(mu_h, margin, "vip9")
        res["ts"] = {}
        for fee in ("vip9", "zero", "lp_rebate"):
            res["ts"][fee] = TS.summarize(TS.replay(df, hold, acc, fee), fee)
        res["ts"]["horizons_chosen"] = {str(h): int(c) for h, c in zip(*np.unique(hold[acc], return_counts=True))} if acc.any() else {}
        res["ts"]["pred_edge_quantiles"] = {q: float(np.quantile(np.max(mu_h - 4.6, axis=1), q))
                                            for q in (0.5, 0.99, 0.999, 1.0)}
        res["mu_rule"] = P.summarize(policy_pnl(df, size))
        res["refs"] = P.references(df)
        res["refs"]["ts_oracle_vip9"] = TS.oracle(df, "vip9")
        if a.gap and base == "T4":
            thr, h = (float(x) for x in a.gap.split(","))
            g_acc = (df["f_gap1"].to_numpy() * df["side"].to_numpy()) > thr
            g_hold = np.full(len(df), h)
            res["gap_rule"] = {"thr": thr, "hold_s": h, **{fee: TS.summarize(TS.replay(df, g_hold, g_acc, fee), fee)
                                                           for fee in ("vip9", "zero")}}
        (art / f"pilot_{'_'.join(periods)}.json").write_text(json.dumps(res, indent=1, default=float))
        t = res["ts"]
        print(f"\n== {art.name} ({base}, {res['n_events']} events, {res['windows']} windows, margin {margin})")
        print(f"   ts policy: vip9 {t['vip9']['mean_bp']:+.2f} [{t['vip9']['ci_lo']:+.2f},{t['vip9']['ci_hi']:+.2f}] "
              f"acc/win {t['vip9']['accepted_per_window']:.2f} gross/win {t['vip9']['gross_per_window']:+.2f} | zero "
              f"{t['zero']['mean_bp']:+.2f} | horizons {t['horizons_chosen']} | max predicted edge "
              f"{t['pred_edge_quantiles'][1.0]:+.2f} bp")
        print(f"   mu rule: {res['mu_rule']['mean_bp']:+.2f} acc/win {res['mu_rule']['accepted_per_window']:.2f} | "
              f"oracle {res['refs']['oracle']['mean_bp']:+.1f} | accept_all {res['refs']['accept_all']['mean_bp']:.0f} | "
              f"ts oracle {res['refs']['ts_oracle_vip9']['mean_bp']:.0f}")
        if "gap_rule" in res:
            g = res["gap_rule"]
            print(f"   gap rule (thr {g['thr']}, hold {g['hold_s']}): vip9 {g['vip9']['mean_bp']:+.2f} "
                  f"[{g['vip9']['ci_lo']:+.2f},{g['vip9']['ci_hi']:+.2f}] acc/win {g['vip9']['accepted_per_window']:.2f} "
                  f"| zero {g['zero']['mean_bp']:+.2f}")
        out_all[art.name] = res
    return out_all


if __name__ == "__main__":
    main()
