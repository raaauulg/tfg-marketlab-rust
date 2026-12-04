"""Step 4b: merge the per-signal outputs of s4_evaluar.py, Holm correction over the 12 primary contrasts, and CSVs.

Outputs (experimentos/ml-bases/): decision.csv, extremo.csv, discriminacion.csv, contrastes.csv, calibracion.csv,
univariantes_P.csv, oraculo.csv, bloques.csv, resumen.csv.
"""
from __future__ import annotations

import pickle
import sys

import numpy as np
import pandas as pd

sys.dont_write_bytecode = True
from comun import BASES, HERE, RAW  # noqa: E402

SCORERS = {"S2": "umbral univariante", "S3": "regresión logística", "S4": "meta-etiquetado (GBM)",
           "S5": "red convolucional (TCN)"}
parts = {k: [] for k in ("dec", "ext", "dis", "con", "cal", "uni", "ora", "blk")}
for b in BASES:
    with open(RAW / f"s4_{b}.pkl", "rb") as fh:
        d = pickle.load(fh)
    for k in parts:
        parts[k] += d[k]

con = pd.DataFrame(parts["con"])
assert len(con) == 12
order = np.argsort(con["p_bootstrap"].to_numpy(), kind="mergesort")
m = len(con)
adj = np.empty(m)
run = 0.0
for r, i in enumerate(order):
    run = max(run, min(1.0, (m - r) * con["p_bootstrap"].iloc[i]))
    adj[i] = run
con["p_holm"] = adj
con["veredicto"] = np.where((con["p_holm"] < 0.05) & (con["delta_bruto_op"] > 0), "el aprendido supera",
                            np.where((con["p_holm"] < 0.05) & (con["delta_bruto_op"] < 0), "la línea base supera",
                                     "sin diferencia distinguible"))
con.to_csv(HERE / "contrastes.csv", index=False, float_format="%.6g")
names = {"dec": "decision", "ext": "extremo", "dis": "discriminacion", "cal": "calibracion", "uni": "univariantes_P",
         "ora": "oraculo"}
for k, name in names.items():
    pd.DataFrame(parts[k]).to_csv(HERE / f"{name}.csv", index=False, float_format="%.6g")
pd.DataFrame(parts["blk"]).drop_duplicates().to_csv(HERE / "bloques.csv", index=False)

dec, ext, dis = (pd.DataFrame(parts[k]) for k in ("dec", "ext", "dis"))
res = []
for b in BASES:
    for s, name in list(SCORERS.items()) + [("S0", "sin filtrar"), ("S6", "regla fija"), ("S7", "oráculo")]:
        d = dec[(dec.senal == b) & (dec.id == s)]
        e = ext[(ext.senal == b) & (ext.id == s) & (ext.q == 0.01)]
        a = dis[(dis.senal == b) & (dis.id == s) & (dis.particion == "P") & (dis.muestra == "fuera de muestra")]
        if d.empty and e.empty:
            continue
        r = {"senal": b, "id": s, "puntuacion": name}
        if not d.empty:
            d = d.iloc[0]
            r.update({"accion": d.accion, "n_eventos_P": d.n_eventos, "tasa_aceptacion_decision": d.tasa_aceptacion,
                      "operaciones_decision": d.operaciones, "bruto_op_decision": d.gross_op,
                      "bruto_op_decision_lo": d.gross_op_lo, "bruto_op_decision_hi": d.gross_op_hi,
                      "neto_op_decision": d.net_op, "neto_op_decision_lo": d.net_op_lo,
                      "neto_op_decision_hi": d.net_op_hi, "neto_ventana_decision": d.net_win,
                      "neto_ventana_decision_lo": d.net_win_lo, "neto_ventana_decision_hi": d.net_win_hi,
                      "percentil_decision_vs_aleatorio": d.get("percentil_vs_aleatorio", np.nan)})
        if not e.empty:
            e = e.iloc[0]
            r.update({"k_top1pct": e.k, "bruto_op_top1pct": e.gross_op, "bruto_op_top1pct_lo": e.gross_op_lo,
                      "bruto_op_top1pct_hi": e.gross_op_hi, "neto_op_top1pct": e.net_op,
                      "percentil_top1pct_vs_aleatorio": e.get("percentil_vs_aleatorio", np.nan)})
        if not a.empty:
            a = a.iloc[0]
            r.update({"auc_vip9": a.auc_vip9, "auc_vip9_lo": a.auc_vip9_lo, "auc_vip9_hi": a.auc_vip9_hi,
                      "spearman_P": a.spearman, "spearman_P_lo": a.spearman_lo, "spearman_P_hi": a.spearman_hi})
        res.append(r)
pd.DataFrame(res).to_csv(HERE / "resumen.csv", index=False, float_format="%.6g")
print(con.to_string())
