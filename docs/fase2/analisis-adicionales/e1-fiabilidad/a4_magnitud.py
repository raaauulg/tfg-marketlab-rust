"""Extra (f): concordancia sensible a la magnitud (PROTOCOLO §5). Solo descriptivo.

Pares (R1,R3), (R2,R3), (R3sh2,R3); tablas VIP 9 y sin comisión; 17 titulares.
- Pearson sobre pb; Pearson sobre slog(x) = sign(x) log10(1+|x|).
- tau ponderado por separación: sum_ij w_ij s^a_ij s^b_ij / sum_ij w_ij, w_ij = |Delta R3| (pb) o |Delta slog R3|.
- tau ponderado de Vigna (scipy.stats.weightedtau, hiperbólico); top-k (k = 3, 5); RBO (p = 0,8; código publicado).
- Concordancia de los 136 pares por estratos de separación en R3 y según el orden en R3 sea estable entre días.
IC por días (réplicas publicadas, B = 10 000) para las medidas principales.
Salidas: resultados/a4_magnitud.csv, a4_estratos.csv
"""
import numpy as np
import pandas as pd
from scipy import stats

from comun import HL, SEED_PUB, bloques, cargar, guardar, indices_bootstrap, pct, ranking_publicado, rho, rho_filas

RK = ranking_publicado()
S = len(HL)
iu = np.triu_indices(S, 1)
slog = lambda x: np.sign(x) * np.log10(1 + np.abs(x))


def pear_filas(A, B):
    A = A - A.mean(-1, keepdims=True)
    B = B - B.mean(-1, keepdims=True)
    return (A * B).sum(-1) / np.sqrt((A ** 2).sum(-1) * (B ** 2).sum(-1))


def tau_w_filas(A, B, W):
    sa = np.sign(A[..., iu[0]] - A[..., iu[1]])
    sb = np.sign(B[..., iu[0]] - B[..., iu[1]])
    return (W * sa * sb).sum(-1) / W.sum(-1)


def topk(a, b, k):
    ta, tb = set(np.argsort(-a)[:k]), set(np.argsort(-b)[:k])
    return len(ta & tb) / k


def rbo_propio(a, b, p=0.8):
    la, lb = list(np.argsort(-a, kind="stable")), list(np.argsort(-b, kind="stable"))
    s, A = 0.0, 0.0
    for d in range(1, S + 1):
        A = len(set(la[:d]) & set(lb[:d])) / d
        s += A * p ** (d - 1)
    return (1 - p) * s + A * p ** S


rows, est = [], []
for fee in ("vip9", "zero"):
    X, wins = cargar(fee)
    m = {e: X[e].mean(1) for e in X}
    blocks, _ = bloques(wins)
    idx = indices_bootstrap(blocks, 10000, SEED_PUB)
    MB = {e: np.stack([X[e][:, I].mean(1) for I in idx]) for e in X}
    b3 = m["R3"]
    w_bp = np.abs(b3[iu[0]] - b3[iu[1]])
    w_sl = np.abs(slog(b3)[iu[0]] - slog(b3)[iu[1]])
    WB_bp = np.abs(MB["R3"][:, iu[0]] - MB["R3"][:, iu[1]])
    WB_sl = np.abs(slog(MB["R3"])[:, iu[0]] - slog(MB["R3"])[:, iu[1]])
    for a in ("R1", "R2", "R3sh2"):
        x = m[a]
        meds = {
            "rho de Spearman": (rho(x, b3), rho_filas(MB[a], MB["R3"])),
            "tau_b de Kendall": (stats.kendalltau(x, b3).statistic, None),
            "Pearson sobre pb": (stats.pearsonr(x, b3)[0], pear_filas(MB[a], MB["R3"])),
            "Pearson sobre slog": (stats.pearsonr(slog(x), slog(b3))[0], pear_filas(slog(MB[a]), slog(MB["R3"]))),
            "tau ponderado por |dif. R3| en pb": (tau_w_filas(x, b3, w_bp), tau_w_filas(MB[a], MB["R3"], WB_bp)),
            "tau ponderado por |dif. slog R3|": (tau_w_filas(x, b3, w_sl), tau_w_filas(MB[a], MB["R3"], WB_sl)),
            "tau ponderado de Vigna (hiperbólico)": (stats.weightedtau(x, b3).statistic, None),
            "solape top-3": (topk(x, b3, 3), None),
            "solape top-5": (topk(x, b3, 5), None),
            "RBO p=0,8 (código publicado)": (RK.rbo_ext(x, b3, 0.8), None),
            "RBO p=0,8 (propio)": (rbo_propio(x, b3), None),
        }
        for k, (v, bs) in meds.items():
            r = dict(tabla=fee, par=f"{a}~R3", medida=k, valor=float(v))
            if bs is not None:
                r["ic_dias_inf"], r["ic_dias_sup"] = pct(bs)
            rows.append(r)
        # estratos de separación en R3 y estabilidad del orden en R3 entre días
        sa = np.sign(x[iu[0]] - x[iu[1]])
        sb = np.sign(b3[iu[0]] - b3[iu[1]])
        inv3 = np.mean(np.sign(MB["R3"][:, iu[0]] - MB["R3"][:, iu[1]]) != sb[None], 0)
        bins = [(0, 10), (10, 100), (100, 1000), (1000, np.inf)]
        for lo, hi in bins:
            k = (w_bp >= lo) & (w_bp < hi)
            est.append(dict(tabla=fee, par=f"{a}~R3", estrato=f"|dif. R3| en [{lo}, {hi}) pb", pares=int(k.sum()),
                            concordantes=int(((sa * sb) > 0)[k].sum()), discordantes=int(((sa * sb) < 0)[k].sum())))
        for nm, k in (("orden en R3 estable entre días (invertido en < 2,5 % de réplicas)", inv3 < 0.025),
                      ("orden en R3 no estable (invertido en >= 2,5 %)", inv3 >= 0.025)):
            est.append(dict(tabla=fee, par=f"{a}~R3", estrato=nm, pares=int(k.sum()),
                            concordantes=int(((sa * sb) > 0)[k].sum()), discordantes=int(((sa * sb) < 0)[k].sum())))
d = pd.DataFrame(rows)
e = pd.DataFrame(est)
e["frac_concordantes"] = e.concordantes / e.pares
guardar(d, "a4_magnitud.csv")
guardar(e, "a4_estratos.csv")
pd.set_option("display.width", 250)
print(d.round(4).to_string())
print(e.round(3).to_string())
