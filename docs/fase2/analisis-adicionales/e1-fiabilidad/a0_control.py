"""Control: reproduce las cifras publicadas del estudio 1 por dos caminos antes de cualquier análisis nuevo.

Camino 1: implementación propia (comun.py). Camino 2: el código congelado xover/analysis/ranking.py (cargado por
ruta, solo lectura) y scipy.stats. Se comparan con runs/eval/analysis.json y extra.json.
Salida: resultados/a0_control.csv
"""
import json

import numpy as np
import pandas as pd
from scipy import stats

from comun import (HL, SEED_PUB, bloques, cargar, fisher_ci, guardar, indices_bootstrap, pct, ranking_publicado,
                   rho, rho_filas, spearman_brown, tau_b)

AN = json.load(open("/data/scratch-operator/xover/runs/eval/analysis.json"))
EX = json.load(open("/data/scratch-operator/xover/runs/eval/extra.json"))
RK = ranking_publicado()
filas = []


def fila(cifra, publicado, propio, otro, fuente):
    ok = round(propio, 3) == round(publicado, 3) if publicado is not None else None
    filas.append(dict(cifra=cifra, publicado=publicado, propio=propio, camino2=otro,
                      coincide_3dec=ok, fuente_publicada=fuente))


X, wins = cargar("vip9")
m = {e: X[e].mean(1) for e in X}
blocks, days = bloques(wins)
assert len(days) == 22
# puntos
for a, pub in (("R1", 0.838), ("R2", 0.941), ("R3sh2", 0.971)):
    p_json = AN["vip9"]["point"][f"{a}~R3"]["spearman"]
    fila(f"rho({a},R3)", p_json, rho(m[a], m["R3"]), stats.spearmanr(m[a], m["R3"])[0],
         f"analysis.json vip9.point.{a}~R3.spearman (memoria {pub})")
    fila(f"tau_b({a},R3)", AN["vip9"]["point"][f"{a}~R3"]["kendall"], tau_b(m[a], m["R3"]),
         stats.kendalltau(m[a], m["R3"]).statistic, f"analysis.json vip9.point.{a}~R3.kendall")
fila("rho(R1,R2)", AN["vip9"]["point"]["R1~R2"]["spearman"], rho(m["R1"], m["R2"]),
     stats.spearmanr(m["R1"], m["R2"])[0], "analysis.json vip9.point.R1~R2.spearman")
# bootstrap por días (réplicas publicadas)
idx = indices_bootstrap(blocks, 10000, SEED_PUB)
idx_pub = RK.bootstrap_indices(RK.day_blocks(wins), 10000, SEED_PUB)
assert all(np.array_equal(a, b) for a, b in zip(idx, idx_pub)), "índices bootstrap distintos"
M = {e: np.stack([X[e][:, I].mean(1) for I in idx]) for e in X}
r23, r13, rs3 = rho_filas(M["R2"], M["R3"]), rho_filas(M["R1"], M["R3"]), rho_filas(M["R3sh2"], M["R3"])
c = AN["vip9"]["confirmatory"]
# camino 2: el confirmatorio publicado completo
st = RK.Study(X, HL, wins, HL)
conf = RK.confirmatory(st, B=10000, seed=SEED_PUB)
for k, v, key in (("IC H1 inf", pct(r23)[0], ("rho_R2R3", 0)), ("IC H1 sup", pct(r23)[1], ("rho_R2R3", 1)),
                  ("IC H2 inf", pct(r23 - r13)[0], ("rho_diff", 0)), ("IC H2 sup", pct(r23 - r13)[1], ("rho_diff", 1)),
                  ("IC H3 inf", pct(rs3)[0], ("rho_shR3", 0)), ("IC H3 sup", pct(rs3)[1], ("rho_shR3", 1))):
    fila(k, c["ci95"][key[0]][key[1]], v, conf["ci95"][key[0]][key[1]], f"analysis.json vip9.confirmatory.ci95.{key[0]}")
fila("H2 punto", c["point"]["rho_diff"], rho(m["R2"], m["R3"]) - rho(m["R1"], m["R3"]), conf["point"]["rho_diff"],
     "analysis.json vip9.confirmatory.point.rho_diff")
fila("p H1 (frac rho*<=0,5)", c["p"]["H1"], float(np.mean(r23 <= 0.5)), conf["p"]["H1"], "analysis.json confirmatory.p.H1")
fila("p H2 (frac dif*<=0)", c["p"]["H2"], float(np.mean(r23 - r13 <= 0)), conf["p"]["H2"], "analysis.json confirmatory.p.H2")
ex = EX["rho_tau_ci"]["vip9"]["R1~R3"]["spearman_ci95"]
fila("IC rho(R1,R3) inf", ex[0], pct(r13)[0], None, "extra.json rho_tau_ci.vip9.R1~R3.spearman_ci95")
fila("IC rho(R1,R3) sup", ex[1], pct(r13)[1], None, "extra.json rho_tau_ci.vip9.R1~R3.spearman_ci95")
# Fisher
fc = fisher_ci(rho(m["R2"], m["R3"]), 17)
fila("Fisher H1 inf", c["fisher_ci_rho_R2R3"][0], fc[0], None, "analysis.json confirmatory.fisher_ci_rho_R2R3")
fila("Fisher H1 sup", c["fisher_ci_rho_R2R3"][1], fc[1], None, "analysis.json confirmatory.fisher_ci_rho_R2R3")
# fiabilidad par/impar publicada (todas las tablas)
for fee in ("vip9", "retail", "lp_rebate", "zero"):
    Xf, _ = cargar(fee)
    for e in ("R1", "R2", "R3sh2", "R3"):
        A = Xf[e][:, blocks % 2 == 0].mean(1)
        Bm = Xf[e][:, blocks % 2 == 1].mean(1)
        sb = spearman_brown(rho(A, Bm))
        pub = AN[fee]["reliability"][e]["spearman_brown"]
        fila(f"fiab par/impar SB {e} {fee}", pub, sb, RK.split_half(Xf[e], wins)["spearman_brown"],
             f"analysis.json {fee}.reliability.{e}.spearman_brown")
# zero: puntos
Xz, _ = cargar("zero")
mz = {e: Xz[e].mean(1) for e in Xz}
for a in ("R1", "R2", "R3sh2"):
    fila(f"rho({a},R3) zero", AN["zero"]["point"][f"{a}~R3"]["spearman"], rho(mz[a], mz["R3"]),
         stats.spearmanr(mz[a], mz["R3"])[0], f"analysis.json zero.point.{a}~R3.spearman")
df = pd.DataFrame(filas)
guardar(df, "a0_control.csv")
pd.set_option("display.width", 200)
print(df.to_string())
print("todas coinciden:", bool(df.coincide_3dec.dropna().all()))
