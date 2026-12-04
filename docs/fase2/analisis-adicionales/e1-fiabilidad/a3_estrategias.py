"""Pregunta 3: intervalos remuestreando estrategias para H1, H2 y H3 (PROTOCOLO §4).

theta0 = rho(R1,R3) (referencia, para la figura); theta1 = rho(R2,R3); theta2 = rho(R2,R3) - rho(R1,R3); theta3 = rho(R3sh2,R3).
(a) bootstrap de estrategias (B = 20 000, semilla 20261203): percentil y BCa propios, BCa de scipy; sensibilidad sin
    duplicados. (b) bootstrap doble días x estrategias (B = 10 000, semilla 20261204). (c) jackknife de una estrategia
    (y de una familia). (d) H2: Williams, Steiger, Zou y permutación exacta por intercambio R1<->R2 (2^17).
(e) lo mismo con la tabla sin comisión. Además: por qué el extremo superior del IC por días de H2 = estimación.
Salidas: resultados/a3_ic.csv, a3_jackknife.csv, a3_h2_contrastes.csv, a3_h2_extremo.csv, a3_h2_pares.csv
"""
import math

import numpy as np
import pandas as pd
from scipy import stats
from scipy.special import ndtr, ndtri

from comun import (FAM, HL, SEED_DOBLE, SEED_NEW, SEED_PUB, bloques, cargar, fisher_ci, guardar, indices_bootstrap,
                   pct, rho, rho_filas)

S = len(HL)
NOM = {"theta0": "ref.: rho(R1,R3)", "theta1": "H1: rho(R2,R3)", "theta2": "H2: rho(R2,R3)-rho(R1,R3)", "theta3": "H3: rho(R3sh2,R3)"}


def thetas(m1, m2, m3, ms):
    """Vectorizado por filas."""
    r23, r13, rs3 = rho_filas(m2, m3), rho_filas(m1, m3), rho_filas(ms, m3)
    return {"theta0": r13, "theta1": r23, "theta2": r23 - r13, "theta3": rs3}


def bca(boot, theta_hat, jack, alpha=0.05):
    boot = boot[np.isfinite(boot)]
    B = len(boot)
    p0 = (np.sum(boot < theta_hat) + 0.5 * np.sum(boot == theta_hat)) / B  # punto medio para los iguales
    z0 = ndtri(p0)
    d = jack.mean() - jack
    a = (d ** 3).sum() / (6 * ((d ** 2).sum()) ** 1.5) if (d ** 2).sum() > 0 else 0.0
    out = []
    for q in (alpha / 2, 1 - alpha / 2):
        zq = ndtri(q)
        out.append(float(np.percentile(boot, 100 * ndtr(z0 + (z0 + zq) / (1 - a * (z0 + zq))))))
    return out, float(z0), float(a), float(p0)


def williams(rjh, rkh, rjk, n):
    detR = 1 - rjh ** 2 - rkh ** 2 - rjk ** 2 + 2 * rjh * rkh * rjk
    rbar = (rjh + rkh) / 2
    t = (rjh - rkh) * math.sqrt((n - 1) * (1 + rjk) / (2 * (n - 1) / (n - 3) * detR + rbar ** 2 * (1 - rjk) ** 3))
    return t, n - 3, float(stats.t.sf(t, n - 3))


def steiger(rjh, rkh, rjk, n, varfac=1.0):
    rbar = (rjh + rkh) / 2
    s = (rjk * (1 - 2 * rbar ** 2) - 0.5 * rbar ** 2 * (1 - 2 * rbar ** 2 - rjk ** 2)) / (1 - rbar ** 2) ** 2
    z = (math.atanh(rjh) - math.atanh(rkh)) * math.sqrt(n - 3) / math.sqrt(2 * (1 - s) * varfac)
    return z, float(stats.norm.sf(z))


def zou(r1, r2, r12, n, varfac=1.0):
    """IC 95 % de r1 - r2 (correlaciones solapadas con variable común; Zou 2007, ec. 15)."""
    h = 1.959964 * math.sqrt(varfac / (n - 3))
    l1, u1 = math.tanh(math.atanh(r1) - h), math.tanh(math.atanh(r1) + h)
    l2, u2 = math.tanh(math.atanh(r2) - h), math.tanh(math.atanh(r2) + h)
    c = ((r12 - 0.5 * r1 * r2) * (1 - r1 ** 2 - r2 ** 2 - r12 ** 2) + r12 ** 3) / ((1 - r1 ** 2) * (1 - r2 ** 2))
    L = r1 - r2 - math.sqrt((r1 - l1) ** 2 + (u2 - r2) ** 2 - 2 * c * (r1 - l1) * (u2 - r2))
    U = r1 - r2 + math.sqrt((u1 - r1) ** 2 + (r2 - l2) ** 2 - 2 * c * (u1 - r1) * (r2 - l2))
    return L, U


def comprobar_formulas(nsim=20000, n=17, seed=SEED_NEW):
    """Verificación por simulación (Pearson, normal trivariante con r_jh = r_kh = 0,85, r_jk = 0,89): tasa de rechazo
    unilateral al 5 % de Williams y Steiger, y cobertura de Zou para la diferencia (= 0)."""
    rng = np.random.default_rng(seed)
    C = np.array([[1, .89, .85], [.89, 1, .85], [.85, .85, 1]])
    L = np.linalg.cholesky(C)
    rw = rs = cz = 0
    for _ in range(nsim):
        Z = rng.standard_normal((n, 3)) @ L.T
        r = np.corrcoef(Z.T)
        rjh, rkh, rjk = r[1, 2], r[0, 2], r[0, 1]
        rw += williams(rjh, rkh, rjk, n)[2] < 0.05
        rs += steiger(rjh, rkh, rjk, n)[1] < 0.05
        lo, hi = zou(rjh, rkh, rjk, n)
        cz += lo <= 0 <= hi
    return rw / nsim, rs / nsim, cz / nsim


ic_rows, jk_rows, h2_rows, ext_rows, par_rows = [], [], [], [], []
for fee in ("vip9", "zero"):
    X, wins = cargar(fee)
    m = {e: X[e].mean(1) for e in X}
    th = {k: float(v[0]) for k, v in thetas(m["R1"][None], m["R2"][None], m["R3"][None], m["R3sh2"][None]).items()}
    blocks, days = bloques(wins)
    # ---------------------------------------------------------------- días (réplicas publicadas): referencia
    idx = indices_bootstrap(blocks, 10000, SEED_PUB)
    MD = {e: np.stack([X[e][:, I].mean(1) for I in idx]) for e in X}
    td = thetas(MD["R1"], MD["R2"], MD["R3"], MD["R3sh2"])
    for k in th:
        lo, hi = pct(td[k])
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="días (publicado; B=10 000, semilla 20261111)",
                            punto=th[k], inf=lo, sup=hi, B_validas=int(np.isfinite(td[k]).sum())))
    # ---------------------------------------------------------------- (c) jackknife
    jack = {}
    for k in th:
        jack[k] = np.array([thetas(*(np.delete(m[e], i)[None] for e in ("R1", "R2", "R3", "R3sh2")))[k][0]
                            for i in range(S)])
        n = S
        se = math.sqrt((n - 1) / n * ((jack[k] - jack[k].mean()) ** 2).sum())
        for i, s in enumerate(HL):
            jk_rows.append(dict(tabla=fee, estadistico=NOM[k], fuera=s, tipo="estrategia", valor_sin=jack[k][i],
                                cambio=jack[k][i] - th[k], se_jackknife=se, punto=th[k]))
        for fam in ("creadoras", "tomadoras", "dos_patas"):
            keep = [i for i, s in enumerate(HL) if s not in FAM[fam]]
            v = thetas(*(m[e][keep][None] for e in ("R1", "R2", "R3", "R3sh2")))[k][0]
            jk_rows.append(dict(tabla=fee, estadistico=NOM[k], fuera=fam, tipo="familia", valor_sin=v,
                                cambio=v - th[k], se_jackknife=se, punto=th[k]))
    # ---------------------------------------------------------------- (a) bootstrap de estrategias
    B = 20000
    rng = np.random.default_rng(SEED_NEW)
    II = rng.integers(0, S, (B, S))
    ts = thetas(*(m[e][II] for e in ("R1", "R2", "R3", "R3sh2")))
    ndup = np.array([S - len(np.unique(r)) for r in II])
    for k in th:
        v = ts[k]
        ok = np.isfinite(v)
        lo, hi = pct(v)
        (blo, bhi), z0, a, p0 = bca(v, th[k], jack[k])
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="estrategias, percentil (B=20 000)", punto=th[k],
                            inf=lo, sup=hi, B_validas=int(ok.sum()), media_boot=float(np.nanmean(v)),
                            frac_boot_le_0=float(np.mean(v[ok] <= 0)), duplicados_medios=float(ndup.mean())))
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="estrategias, BCa propio (B=20 000)", punto=th[k],
                            inf=blo, sup=bhi, B_validas=int(ok.sum()), z0=z0, aceleracion=a, p0=p0))
        # verificación: scipy BCa sobre los índices de estrategia (misma convención de punto medio)
        f = lambda ix, k=k: thetas(*(m[e][ix.astype(int)][None] for e in ("R1", "R2", "R3", "R3sh2")))[k][0]
        r = stats.bootstrap((np.arange(S),), f, vectorized=False, n_resamples=B, method="BCa",
                            random_state=np.random.default_rng(SEED_NEW + 1))
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="estrategias, BCa scipy (B=20 000, semilla+1)",
                            punto=th[k], inf=float(r.confidence_interval.low), sup=float(r.confidence_interval.high),
                            B_validas=B))
        # sensibilidad: estadístico solo sobre las estrategias distintas de la réplica (sin empates por duplicado)
        vu = np.array([thetas(*(m[e][np.unique(row)][None] for e in ("R1", "R2", "R3", "R3sh2")))[k][0]
                       for row in II[:B]])
        lo2, hi2 = pct(vu)
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="estrategias sin duplicados, percentil",
                            punto=th[k], inf=lo2, sup=hi2, B_validas=int(np.isfinite(vu).sum()),
                            media_boot=float(np.nanmean(vu)), frac_boot_le_0=float(np.mean(vu[np.isfinite(vu)] <= 0))))
    # ---------------------------------------------------------------- (b) bootstrap doble días x estrategias
    B2 = 10000
    rng2 = np.random.default_rng(SEED_DOBLE)
    nd = blocks.max() + 1
    cnt = np.bincount(blocks).astype(float)
    DS = {e: np.stack([X[e][:, blocks == d].sum(1) for d in range(nd)], 1) for e in X}  # S x 22
    K = np.stack([np.bincount(rng2.integers(0, nd, nd), minlength=nd) for _ in range(B2)]).astype(float)  # B2 x 22
    I2 = rng2.integers(0, S, (B2, S))
    MDD = {e: ((K @ DS[e].T) / (K @ cnt)[:, None]) for e in X}  # B2 x S
    rows_ = np.arange(B2)[:, None]
    tdd = thetas(*(MDD[e][rows_, I2] for e in ("R1", "R2", "R3", "R3sh2")))
    for k in th:
        lo, hi = pct(tdd[k])
        v = tdd[k][np.isfinite(tdd[k])]
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="doble días x estrategias, percentil (B=10 000)",
                            punto=th[k], inf=lo, sup=hi, B_validas=len(v), media_boot=float(v.mean()),
                            frac_boot_le_0=float(np.mean(v <= 0))))
    # Fisher (referencia publicada) para theta1 y theta3
    for k in ("theta0", "theta1", "theta3"):
        fc = fisher_ci(th[k], S)
        ic_rows.append(dict(tabla=fee, estadistico=NOM[k], metodo="Fisher-Fieller (var z = 1,06/(n-3))", punto=th[k],
                            inf=fc[0], sup=fc[1]))
    # ---------------------------------------------------------------- (d) contrastes de H2
    r23, r13, r12 = rho(m["R2"], m["R3"]), rho(m["R1"], m["R3"]), rho(m["R1"], m["R2"])
    tw, df, pw = williams(r23, r13, r12, S)
    zs, ps = steiger(r23, r13, r12, S)
    zs2, ps2 = steiger(r23, r13, r12, S, varfac=1.06)
    zl, zu = zou(r23, r13, r12, S)
    zl2, zu2 = zou(r23, r13, r12, S, varfac=1.06)
    # permutación exacta: intercambio R1<->R2 dentro de cada estrategia (2^17 asignaciones)
    bits = ((np.arange(2 ** S)[:, None] >> np.arange(S)[None]) & 1).astype(bool)
    A1 = np.where(bits, m["R2"][None], m["R1"][None])
    A2 = np.where(bits, m["R1"][None], m["R2"][None])
    R3m = np.broadcast_to(m["R3"][None], A1.shape)
    dperm = rho_filas(A2, R3m) - rho_filas(A1, R3m)
    p_perm = float(np.mean(dperm >= th["theta2"] - 1e-12))
    p_perm2 = float(np.mean(np.abs(dperm) >= abs(th["theta2"]) - 1e-12))
    h2_rows += [
        dict(tabla=fee, contraste="t de Williams (Steiger 1980, ec. 7), unilateral", r_R2R3=r23, r_R1R3=r13,
             r_R1R2=r12, estadistico=tw, gl=df, p=pw),
        dict(tabla=fee, contraste="Z de Steiger (1980, ec. 14), unilateral", r_R2R3=r23, r_R1R3=r13, r_R1R2=r12,
             estadistico=zs, p=ps),
        dict(tabla=fee, contraste="Z de Steiger con var(z) de Spearman x1,06", r_R2R3=r23, r_R1R3=r13, r_R1R2=r12,
             estadistico=zs2, p=ps2),
        dict(tabla=fee, contraste="IC 95 % de Zou (2007)", r_R2R3=r23, r_R1R3=r13, r_R1R2=r12, inf=zl, sup=zu),
        dict(tabla=fee, contraste="IC 95 % de Zou (2007) con var(z) x1,06", r_R2R3=r23, r_R1R3=r13, r_R1R2=r12,
             inf=zl2, sup=zu2),
        dict(tabla=fee, contraste="permutación exacta R1<->R2 por estrategia (2^17), unilateral", r_R2R3=r23,
             r_R1R3=r13, r_R1R2=r12, estadistico=th["theta2"], p=p_perm, n_perm=2 ** S),
        dict(tabla=fee, contraste="permutación exacta R1<->R2 por estrategia (2^17), bilateral", r_R2R3=r23,
             r_R1R3=r13, r_R1R2=r12, estadistico=th["theta2"], p=p_perm2, n_perm=2 ** S),
    ]
    # ---------------------------------------------------------------- extremo superior del IC por días de H2
    d2 = td["theta2"]
    step = 12 / (S * (S ** 2 - 1))
    r13b, r23b = rho_filas(MD["R1"], MD["R3"]), rho_filas(MD["R2"], MD["R3"])
    ext_rows.append(dict(tabla=fee, punto=th["theta2"], frac_mayor=float(np.mean(d2 > th["theta2"] + 1e-12)),
                         frac_igual=float(np.mean(np.abs(d2 - th["theta2"]) <= 1e-12)),
                         frac_menor=float(np.mean(d2 < th["theta2"] - 1e-12)), p97_5=pct(d2)[1], p2_5=pct(d2)[0],
                         paso_rho_sin_empates=step,
                         rho13_punto=r13, rho13_frac_mayor=float(np.mean(r13b > r13 + 1e-12)),
                         rho13_frac_igual=float(np.mean(np.abs(r13b - r13) <= 1e-12)),
                         rho13_frac_menor=float(np.mean(r13b < r13 - 1e-12)),
                         rho23_punto=r23, rho23_frac_mayor=float(np.mean(r23b > r23 + 1e-12)),
                         rho23_frac_igual=float(np.mean(np.abs(r23b - r23) <= 1e-12)),
                         rho23_frac_menor=float(np.mean(r23b < r23 - 1e-12)),
                         valores_distintos_dif=int(len(np.unique(np.round(d2, 9)))),
                         moda_dif=float(pd.Series(np.round(d2, 9)).mode()[0]),
                         frac_moda=float(pd.Series(np.round(d2, 9)).value_counts(normalize=True).iloc[0])))
    # pares de estrategias: orden en el total y frecuencia de inversión en las réplicas, en R1, R2 y R3
    iu = np.triu_indices(S, 1)
    for i, j in zip(*iu):
        row = dict(tabla=fee, a=HL[i], b=HL[j])
        for e in ("R1", "R2", "R3"):
            sg = np.sign(m[e][i] - m[e][j])
            row[f"signo_{e}"] = int(sg)
            row[f"frac_invertido_{e}"] = float(np.mean(np.sign(MD[e][:, i] - MD[e][:, j]) != sg))
        row["discordante_R1_R3"] = row["signo_R1"] != row["signo_R3"]
        row["discordante_R2_R3"] = row["signo_R2"] != row["signo_R3"]
        par_rows.append(row)
    print(fee, "theta", {k: round(v, 4) for k, v in th.items()})

rw, rs_, cz = comprobar_formulas()
h2_rows.append(dict(tabla="simulación", contraste=f"comprobación de fórmulas (20 000 simulaciones normales, n=17, H0 cierta)",
                    estadistico=np.nan, p=np.nan, inf=np.nan, sup=np.nan,
                    nota=f"rechazo Williams {rw:.4f}; rechazo Steiger {rs_:.4f}; cobertura Zou {cz:.4f}"))
guardar(pd.DataFrame(ic_rows), "a3_ic.csv")
guardar(pd.DataFrame(jk_rows), "a3_jackknife.csv")
guardar(pd.DataFrame(h2_rows), "a3_h2_contrastes.csv")
guardar(pd.DataFrame(ext_rows), "a3_h2_extremo.csv")
guardar(pd.DataFrame(par_rows), "a3_h2_pares.csv")
pd.set_option("display.width", 250)
pd.set_option("display.max_columns", 30)
print(pd.DataFrame(ic_rows)[["tabla", "estadistico", "metodo", "punto", "inf", "sup", "B_validas", "frac_boot_le_0"]].round(4).to_string())
print(pd.DataFrame(h2_rows).round(4).to_string())
print(pd.DataFrame(ext_rows).T.to_string())
j = pd.DataFrame(jk_rows)
print(j.loc[j.groupby(["tabla", "estadistico"]).cambio.apply(lambda s: s.abs().idxmax())].to_string())
