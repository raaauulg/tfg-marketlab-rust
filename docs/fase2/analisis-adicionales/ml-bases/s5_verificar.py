"""Step 5 (track0 venv): cross-check of the main figures by a second, independent path, plus a manual check of events.

Second path: the study's own evaluator (mlfcommon.cv.policy_pnl) instead of comun.Gater; pandas nlargest instead of
lexsort; scikit-learn roc_auc_score / scipy spearmanr instead of the weighted-rank code. Writes verificacion.csv and
prints the manual event checks (saved to _raw/s5.log by the caller).
"""
from __future__ import annotations

import sys

import numpy as np
import pandas as pd

sys.dont_write_bytecode = True
from scipy.stats import spearmanr  # noqa: E402
from sklearn.metrics import roc_auc_score  # noqa: E402

from mlfcommon.cv import policy_pnl  # noqa: E402
from mlfcommon.data import bars  # noqa: E402

from comun import BASES, COST, HERE, RAW  # noqa: E402

dec = pd.read_csv(HERE / "decision.csv")
ext = pd.read_csv(HERE / "extremo.csv")
dis = pd.read_csv(HERE / "discriminacion.csv")
rows = []


def chk(b, what, main, second):
    rows.append({"senal": b, "cifra": what, "camino_principal": main, "segundo_camino": second,
                 "dif_abs": abs(main - second)})


for b in BASES:
    df = pd.read_parquet("/data/scratch-operator/mlfilter/common/data/dev/events.parquet",
                         filters=[("base", "==", b), ("period", "==", "pilot")])
    df = df[df["exec_gross_bp"].notna()].reset_index(drop=True)
    g = pd.read_parquet(RAW / f"gbm_{b}.parquet")[["window", "eid", "g2_pil"]]
    t = pd.read_parquet(RAW / f"tcn_{b}.parquet")[["window", "eid", "mu"]]
    df = df.merge(g, on=["window", "eid"]).merge(t, on=["window", "eid"])
    # (1) unfiltered and oracle through the study's evaluator
    for sid, size in (("S0", np.ones(len(df))), ("S7", (df["net_bp_vip9"] > 0).to_numpy(float))):
        pw = policy_pnl(df, size, fee="zero")
        pv = policy_pnl(df, size, fee="vip9")
        gop = pw["pnl_zero"].sum() / pw["accepted"].sum()
        r = dec[(dec.senal == b) & (dec.id == sid)].iloc[0]
        chk(b, f"{sid} bruto por operación (P)", r.gross_op, gop)
        chk(b, f"{sid} neto por ventana (P)", r.net_win, pv["pnl_vip9"].mean())
        chk(b, f"{sid} operaciones (P)", r.operaciones, pw["accepted"].sum())
    # (2) top 1 % and AUC / Spearman for S4 and S5
    k = int(np.ceil(0.01 * len(df)))
    for sid, col in (("S4", "g2_pil"), ("S5", "mu")):
        top = df.nlargest(k, col, keep="first")
        e = ext[(ext.senal == b) & (ext.id == sid) & (ext.q == 0.01)].iloc[0]
        chk(b, f"{sid} bruto por operación, 1 % superior", e.gross_op, top["exec_gross_bp"].mean())
        a = dis[(dis.senal == b) & (dis.id == sid) & (dis.particion == "P") & (dis.muestra == "fuera de muestra")].iloc[0]
        chk(b, f"{sid} AUC(bruto > 4,6)", a.auc_vip9, roc_auc_score(df["exec_gross_bp"] > COST, df[col]))
        chk(b, f"{sid} Spearman (P)", a.spearman, spearmanr(df[col], df["exec_gross_bp"]).statistic)
    # (3) manual checks on 5 pilot events
    rng = np.random.default_rng(5)
    for i in rng.choice(len(df), 5, replace=False):
        e = df.iloc[i]
        mid = bars(e.window)["mid"].astype(float)
        k0 = int(e.bar_k)
        f30 = e.side * (mid[k0 + 300] / mid[k0] - 1) * 1e4 if k0 + 300 < len(mid) else np.nan
        print(f"{b} {e.window} eid={e.eid} side={e.side:+d} gross={e.exec_gross_bp:.4f} net_vip9={e.net_bp_vip9:.4f} "
              f"(gross-4.6={e.exec_gross_bp - 4.6:.4f}) fwd30={e['fwd_30s_bp']:.4f} recomputed_from_bars={f30:.4f} "
              f"hold={e.exec_hold_s} y_vip9={e.y_vip9} gbm_pred_net={e.g2_pil:.3f} tcn_mu={e.mu:.3f}")
    if b == "T3":   # the T3 rule written by hand from the published artifact: ret300 > 14.00711 and gap2 < -0.519453
        hand = (df["f_ret300"] > 14.00711) & (df["f_gap2"] < -0.519453)
        r = dec[(dec.senal == b) & (dec.id == "S6")].iloc[0]
        # with gating 30 s, accepted <= hand count; report both
        print(f"T3 rule by hand: {int(hand.sum())} candidate events in P; accepted with 30 s occupation: {r.operaciones}")
pd.DataFrame(rows).to_csv(HERE / "verificacion.csv", index=False, float_format="%.6g")
print(pd.DataFrame(rows).to_string())
