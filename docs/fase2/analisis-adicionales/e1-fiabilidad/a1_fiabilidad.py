"""Pregunta 1: techo de fiabilidad test-retest por mitades de días (PROTOCOLO §2).

Para cada partición de los 22 días en dos mitades de 11 (todas: C(21,10) = 352 716, fijando el día 0 en la mitad A
para no contar dos veces cada reparto), medias por estrategia en cada mitad y:
  r_E      = rho(E_A, E_B)                        (test-retest a media longitud)
  c_EF     = (rho(E_A,F_B) + rho(E_B,F_A)) / 2     (concordancia cruzada entre mitades distintas)
  s_EF     = (rho(E_A,F_A) + rho(E_B,F_B)) / 2     (misma mitad)
  t_EF     = sqrt(r_E r_F)                        (techo de atenuación a media longitud)
Spearman-Brown r_SB = 2r/(1+r). Comprobación con 5 000 particiones al azar (semilla 20261203), par/impar y
primeros/últimos 11 días. Tablas VIP 9 y sin comisión; con y sin T2.
Salidas: resultados/a1_resumen.csv, a1_particiones_especiales.csv, a1_mc5000_<fee>.csv
"""
import itertools
import math

import numpy as np
import pandas as pd

from comun import HL, SEED_NEW, bloques, cargar, guardar, rho, rho_filas, spearman_brown

PARES = [("R1", "R3"), ("R2", "R3"), ("R3sh2", "R3"), ("R1", "R2")]
ENV = ["R1", "R2", "R3sh2", "R3"]
Q = [0, 2.5, 5, 25, 50, 75, 95, 97.5, 100]


def mascaras_todas(nd=22):
    out = []
    for comb in itertools.combinations(range(1, nd), nd // 2 - 1):
        m = np.zeros(nd, bool)
        m[0] = True
        m[list(comb)] = True
        out.append(m)
    return np.array(out)


def mascaras_azar(n, nd=22, seed=SEED_NEW):
    rng = np.random.default_rng(seed)
    out = np.zeros((n, nd), bool)
    for i in range(n):
        out[i, rng.permutation(nd)[: nd // 2]] = True
    return out


def estadisticos(X, blocks, masks, filas):
    nd = blocks.max() + 1
    cnt = np.bincount(blocks, minlength=nd).astype(float)
    res = {}
    half = {}
    for e in ENV:
        ds = np.stack([X[e][filas][:, blocks == d].sum(1) for d in range(nd)], 1)  # S x 22
        mA = (masks.astype(float) @ ds.T) / (masks.astype(float) @ cnt)[:, None]
        mB = ((~masks).astype(float) @ ds.T) / ((~masks).astype(float) @ cnt)[:, None]
        half[e] = (mA, mB)
        res[f"r_{e}"] = rho_filas(mA, mB)
    for a, b in PARES:
        (aA, aB), (bA, bB) = half[a], half[b]
        res[f"c_{a}~{b}"] = (rho_filas(aA, bB) + rho_filas(aB, bA)) / 2
        res[f"s_{a}~{b}"] = (rho_filas(aA, bA) + rho_filas(aB, bB)) / 2
        t = np.sqrt(np.clip(res[f"r_{a}"], 0, None) * np.clip(res[f"r_{b}"], 0, None))
        res[f"t_{a}~{b}"] = t
        res[f"d_{a}~{b}"] = res[f"c_{a}~{b}"] - t
        with np.errstate(invalid="ignore", divide="ignore"):
            res[f"des_{a}~{b}"] = res[f"c_{a}~{b}"] / t
        # techo a longitud completa (Spearman-Brown de cada fiabilidad)
        res[f"tSB_{a}~{b}"] = np.sqrt(spearman_brown(res[f"r_{a}"]) * spearman_brown(res[f"r_{b}"]))
    for e in ENV:
        res[f"rSB_{e}"] = spearman_brown(res[f"r_{e}"])
    return res


def resumen(res, fee, conjunto, metodo, obs):
    rows = []
    for k, v in res.items():
        v = np.asarray(v, float)
        f = np.isfinite(v)
        q = np.percentile(v[f], Q)
        row = dict(tabla=fee, conjunto=conjunto, metodo=metodo, estadistico=k, n_particiones=int(f.sum()),
                   media=float(v[f].mean()), **{f"p{str(x).replace('.', '_')}": float(y) for x, y in zip(Q, q)})
        if k.startswith("r_"):
            row["SB_de_la_media"] = spearman_brown(row["media"])
        par = k.split("_", 1)[1]
        if par in obs:
            row["rho_observado_completo"] = obs[par]
            if k.startswith(("tSB_", "rSB_")):
                row["frac_particiones_estadistico_<=_observado"] = float(np.mean(v[f] <= obs[par]))
        rows.append(row)
    return rows


todas = mascaras_todas()
assert len(todas) == math.comb(21, 10) == 352716
azar = mascaras_azar(5000)
filas_out, esp = [], []
for fee in ("vip9", "zero"):
    X, wins = cargar(fee)
    blocks, days = bloques(wins)
    m = {e: X[e].mean(1) for e in X}
    for conjunto, sel in (("17 titulares", HL), ("sin T2", [s for s in HL if s != "T2"])):
        filas = [HL.index(s) for s in sel]
        obs = {f"{a}~{b}": rho(m[a][filas], m[b][filas]) for a, b in PARES}
        res = estadisticos(X, blocks, todas, filas)
        filas_out += resumen(res, fee, conjunto, "todas (352 716)", obs)
        rmc = estadisticos(X, blocks, azar, filas)
        filas_out += resumen(rmc, fee, conjunto, "azar (5 000; semilla 20261203)", obs)
        if conjunto == "17 titulares":
            pd.DataFrame({k: v for k, v in rmc.items()}).to_csv(
                f"resultados/a1_mc5000_{fee}.csv", index=False, float_format="%.6g")
        nd = len(days)
        for nombre, mk in (("par/impar", np.arange(nd) % 2 == 0), ("primeros 11 / últimos 11", np.arange(nd) < 11)):
            r1 = estadisticos(X, blocks, mk[None], filas)
            esp.append(dict(tabla=fee, conjunto=conjunto, particion=nombre,
                            dias_A=int(mk.sum()), ventanas_A=int(np.isin(blocks, np.flatnonzero(mk)).sum()),
                            **{k: float(v[0]) for k, v in r1.items()}))
        # número de ventanas por mitad en el reparto exhaustivo
        cnt = np.bincount(blocks)
        wa = todas.astype(int) @ cnt
        print(fee, conjunto, "ventanas en la mitad A: min", wa.min(), "max", wa.max(), "media", wa.mean())
guardar(pd.DataFrame(filas_out), "a1_resumen.csv")
guardar(pd.DataFrame(esp), "a1_particiones_especiales.csv")
d = pd.DataFrame(filas_out)
pd.set_option("display.width", 250)
cols = ["tabla", "conjunto", "metodo", "estadistico", "media", "p2_5", "p50", "p97_5", "p0", "rho_observado_completo",
        "frac_particiones_estadistico_<=_observado"]
print(d[d.metodo.str.startswith("todas")][cols].to_string())
print(pd.DataFrame(esp).T.to_string())
