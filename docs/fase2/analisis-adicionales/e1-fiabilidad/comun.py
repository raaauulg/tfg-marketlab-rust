"""Utilidades comunes: carga de la tabla por ventana y estadísticos de rangos (implementación propia, vectorizada).

Definiciones idénticas a xover/analysis/ranking.py: rangos medios en empates, rho = Pearson de los rangos,
bloques = día natural, bootstrap por días con default_rng(seed).integers(0, nb, nb) por réplica.
"""
import importlib.util
import itertools
import math
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats

AQUI = Path(__file__).resolve().parent
RES = AQUI / "resultados"
RES.mkdir(exist_ok=True)
HL = ["M1", "M2", "M3a", "M3b", "M4", "M5", "T1a", "T1b", "T2", "T3", "T4", "T5", "T6", "T7", "P1a", "P1b", "P2"]
ANC = ["A0", "A1", "A2"]
FAM = {"creadoras": ["M1", "M2", "M3a", "M3b", "M4", "M5"],
       "tomadoras": ["T1a", "T1b", "T2", "T3", "T4", "T5", "T6", "T7"],
       "dos_patas": ["P1a", "P1b", "P2"], "anclas": ANC}
ENVS = ["R1", "R2", "R3sh2", "R3"]
SEED_PUB, SEED_NEW, SEED_DOBLE = 20261111, 20261203, 20261204


def cargar(fee="vip9", ents=None):
    """Devuelve (X, wins): X[env] matriz (n_entradas x 83) de net_bp[fee], filas en el orden de `ents`."""
    ents = ents or HL
    d = pd.read_csv(AQUI / "datos/por_ventana.csv")
    wins = sorted(d.ventana.unique())  # mismo orden que configs/windows.json (cronológico)
    X = {}
    for e in ENVS:
        p = d[d.entorno == e].pivot(index="entrada", columns="ventana", values=f"net_bp_{fee}")
        X[e] = p.reindex(index=ents, columns=wins).to_numpy(float)
        assert np.isfinite(X[e]).all()
    return X, wins


def cargar_col(col, ents=None):
    ents = ents or HL
    d = pd.read_csv(AQUI / "datos/por_ventana.csv")
    wins = sorted(d.ventana.unique())
    return {e: d[d.entorno == e].pivot(index="entrada", columns="ventana", values=col)
            .reindex(index=ents, columns=wins).to_numpy(float) for e in ENVS}


def bloques(wins):
    days = sorted({w[:8] for w in wins})
    idx = {d: i for i, d in enumerate(days)}
    return np.array([idx[w[:8]] for w in wins]), days


def indices_bootstrap(blocks, B, seed):
    """Réplica exacta de ranking.bootstrap_indices."""
    rng = np.random.default_rng(seed)
    nb = blocks.max() + 1
    members = [np.flatnonzero(blocks == i) for i in range(nb)]
    return [np.concatenate([members[i] for i in rng.integers(0, nb, nb)]) for _ in range(B)]


def rangos(M):
    """Rangos medios por fila (axis=-1)."""
    return stats.rankdata(M, axis=-1, method="average")


def rho_filas(A, B):
    """Spearman fila a fila (A, B: (..., n)); NaN si algún ranking es constante."""
    ra, rb = rangos(A), rangos(B)
    ra = ra - ra.mean(-1, keepdims=True)
    rb = rb - rb.mean(-1, keepdims=True)
    num = (ra * rb).sum(-1)
    den = np.sqrt((ra ** 2).sum(-1) * (rb ** 2).sum(-1))
    with np.errstate(invalid="ignore", divide="ignore"):
        return np.where(den > 0, num / den, np.nan)


def rho(a, b):
    return float(rho_filas(np.asarray(a)[None], np.asarray(b)[None])[0])


def tau_b(a, b):
    """tau_b propio (cuenta de pares), comprobado contra scipy."""
    a, b = np.asarray(a), np.asarray(b)
    n = len(a)
    i, j = np.triu_indices(n, 1)
    da, db = np.sign(a[i] - a[j]), np.sign(b[i] - b[j])
    s = (da * db).sum()
    n0 = len(i)
    n1 = (da == 0).sum()
    n2 = (db == 0).sum()
    den = math.sqrt((n0 - n1) * (n0 - n2))
    return float(s / den) if den > 0 else math.nan


def spearman_brown(r):
    return 2 * r / (1 + r)


def fisher_ci(r, n, z=1.959964):
    if not np.isfinite(r) or n <= 3 or abs(r) >= 1:
        return [math.nan, math.nan]
    zr, h = math.atanh(r), z * math.sqrt(1.06 / (n - 3))
    return [math.tanh(zr - h), math.tanh(zr + h)]


def ranking_publicado():
    """Carga xover/analysis/ranking.py por ruta (solo lectura) para la verificación cruzada."""
    p = Path("/data/scratch-operator/xover/xover/analysis/ranking.py")
    spec = importlib.util.spec_from_file_location("ranking_publicado", p)
    m = importlib.util.module_from_spec(spec)
    import sys
    sys.modules["ranking_publicado"] = m
    spec.loader.exec_module(m)
    return m


def pct(v, qs=(2.5, 97.5)):
    v = np.asarray(v, float)
    v = v[np.isfinite(v)]
    return [float(np.percentile(v, q)) for q in qs]


def guardar(df, nombre):
    df.to_csv(RES / nombre, index=False, float_format="%.6g")
    print("escrito", nombre, len(df), "filas")
