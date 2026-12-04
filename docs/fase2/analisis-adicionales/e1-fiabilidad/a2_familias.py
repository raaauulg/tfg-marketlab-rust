"""Pregunta 2: concordancia dentro de familia y concordancia global centrada por familia (PROTOCOLO §3).

- Por familia y par de entornos: rho y tau_b de las medias (83 ventanas); p de permutación exacto unilateral
  (enumeración de las n! permutaciones); valor crítico exacto al 5 %; p mínimo alcanzable; IC por días (réplicas
  publicadas, B = 10 000, semilla 20261111); IC de Fisher-Fieller (n >= 5, aproximado).
- Global: descomposición de los pares de tau en pares dentro de familia y entre familias; rho combinado dentro de
  familia (rangos dentro de familia centrados); rho de los rangos globales centrados por familia. Permutación
  estratificada (100 000, semilla 20261203) y bootstrap por días.
- Conjuntos: 17 titulares, sin T2, sin T2 ni T6. Anclas (A0, A1, A2) solo descriptivas. Tablas VIP 9 y sin comisión.
Salidas: resultados/a2_familias.csv, a2_global_centrado.csv
"""
import itertools
import math

import numpy as np
import pandas as pd
from scipy import stats

from comun import (ANC, FAM, HL, SEED_NEW, SEED_PUB, bloques, cargar, fisher_ci, guardar, indices_bootstrap, pct,
                   rangos, rho, rho_filas, tau_b)

PARES = [("R1", "R3"), ("R2", "R3"), ("R3sh2", "R3"), ("R1", "R2")]
CONJ = {"17 titulares": HL, "sin T2": [s for s in HL if s != "T2"],
        "sin T2 ni T6": [s for s in HL if s not in ("T2", "T6")]}
_perm_cache = {}


def perms(n):
    if n not in _perm_cache:
        _perm_cache[n] = np.array(list(itertools.permutations(range(n))))
    return _perm_cache[n]


def exacto(a, b):
    """p exacto unilateral (estadístico >= observado) de rho y tau_b permutando b; y valor crítico al 5 % de rho."""
    n = len(a)
    P = perms(n)
    bb = np.asarray(b)[P]
    rs = rho_filas(np.broadcast_to(np.asarray(a), bb.shape), bb)
    r0 = rho(a, b)
    ta = np.sign(np.subtract.outer(a, a))
    iu = np.triu_indices(n, 1)
    tb = np.sign(bb[:, :, None] - bb[:, None, :])
    num = (ta[None] * tb)[:, iu[0], iu[1]].sum(1)
    n0 = len(iu[0])
    n1 = (ta[iu] == 0).sum()
    n2 = (tb[:, iu[0], iu[1]] == 0).sum(1)
    ts = num / np.sqrt((n0 - n1) * (n0 - n2))
    t0 = tau_b(a, b)
    eps = 1e-12
    crit = np.sort(rs)[int(math.ceil(0.95 * len(rs))) - 1] if n > 1 else math.nan
    # menor rho con p <= 0,05: el menor valor v tal que P(rho* >= v) <= 0,05
    vals = np.unique(np.round(rs, 10))
    pv = np.array([np.mean(rs >= v - eps) for v in vals])
    ok = vals[pv <= 0.05]
    return dict(p_rho=float(np.mean(rs >= r0 - eps)), p_tau=float(np.mean(ts >= t0 - eps)),
                rho_critico_5pc=float(ok.min()) if len(ok) else math.nan, p_min=float(1 / math.factorial(n)),
                n_perm=len(P))


out, glob_out = [], []
for fee in ("vip9", "zero"):
    X, wins = cargar(fee, HL + ANC)
    ents = HL + ANC
    blocks, _ = bloques(wins)
    idx = indices_bootstrap(blocks, 10000, SEED_PUB)
    MB = {e: np.stack([X[e][:, I].mean(1) for I in idx]) for e in X}  # B x 20
    m = {e: X[e].mean(1) for e in X}
    for cname, cset in CONJ.items():
        for fam, mem in FAM.items():
            sel = [s for s in mem if s in cset] if fam != "anclas" else mem
            if fam == "anclas" and cname != "17 titulares":
                continue
            ii = [ents.index(s) for s in sel]
            n = len(ii)
            for a, b in PARES:
                xa, xb = m[a][ii], m[b][ii]
                r0, t0 = rho(xa, xb), tau_b(xa, xb)
                rb = rho_filas(MB[a][:, ii], MB[b][:, ii])
                row = dict(tabla=fee, conjunto=cname, familia=fam, n=n, miembros=" ".join(sel), par=f"{a}~{b}",
                           rho=r0, rho_scipy=stats.spearmanr(xa, xb)[0], tau_b=t0,
                           tau_scipy=stats.kendalltau(xa, xb).statistic,
                           rangos_a=" ".join(f"{v:g}" for v in stats.rankdata(-xa)),
                           rangos_b=" ".join(f"{v:g}" for v in stats.rankdata(-xb)))
                if np.isfinite(r0) and n >= 3:
                    row.update(exacto(xa, xb))
                ci = pct(rb)
                row.update(ic_dias_inf=ci[0], ic_dias_sup=ci[1], frac_dias_rho_nan=float(np.mean(~np.isfinite(rb))))
                fc = fisher_ci(r0, n) if n >= 5 else [math.nan, math.nan]
                row.update(ic_fisher_inf=fc[0], ic_fisher_sup=fc[1])
                row["puede_concluir_5pc"] = bool(n >= 4 and row.get("p_min", 1) <= 0.05)
                out.append(row)
        # ---------------------------------------------------------------- global centrado por familia
        ii = [ents.index(s) for s in cset]
        fam_of = np.array([next(f for f, mm in FAM.items() if s in mm) for s in cset])
        fams = [f for f in ("creadoras", "tomadoras", "dos_patas")]
        rng = np.random.default_rng(SEED_NEW)
        NP = 100000

        def comp(XA, XB, fam_vec):
            """Vectorizado por filas (R x n). tau dentro / entre familias (pares concordantes menos discordantes
            entre pares del grupo), rho combinado dentro (rangos de familia centrados), rho global centrado."""
            XA, XB = np.atleast_2d(XA), np.atleast_2d(XB)
            n = XA.shape[1]
            iu = np.triu_indices(n, 1)
            sa = np.sign(XA[:, iu[0]] - XA[:, iu[1]])
            sb = np.sign(XB[:, iu[0]] - XB[:, iu[1]])
            same = fam_vec[iu[0]] == fam_vec[iu[1]]
            res = {}
            for nm, mk in (("dentro", same), ("entre", ~same), ("todos", np.ones_like(same))):
                c = ((sa[:, mk] * sb[:, mk]) > 0).sum(1)
                d = ((sa[:, mk] * sb[:, mk]) < 0).sum(1)
                res[f"pares_{nm}"] = int(mk.sum())
                res[f"concordantes_{nm}"] = c
                res[f"discordantes_{nm}"] = d
                res[f"tau_{nm}"] = (c - d) / mk.sum()
            ga, gb = rangos(XA), rangos(XB)
            ra_w, rb_w = np.empty_like(ga), np.empty_like(gb)
            ga_c, gb_c = ga.copy(), gb.copy()
            for f in np.unique(fam_vec):
                k = fam_vec == f
                ra_w[:, k] = rangos(XA[:, k]) - (k.sum() + 1) / 2
                rb_w[:, k] = rangos(XB[:, k]) - (k.sum() + 1) / 2
                ga_c[:, k] = ga[:, k] - ga[:, k].mean(1, keepdims=True)
                gb_c[:, k] = gb[:, k] - gb[:, k].mean(1, keepdims=True)
            cor = lambda u, v: (u * v).sum(1) / np.sqrt((u ** 2).sum(1) * (v ** 2).sum(1))
            res["rho_combinado_dentro"] = cor(ra_w, rb_w)
            res["rho_global_centrado"] = cor(ga_c, gb_c)
            res["rho_global"] = rho_filas(XA, XB)
            return res

        for a, b in PARES:
            xa, xb = m[a][ii], m[b][ii]
            obs = {k: (v[0].item() if isinstance(v, np.ndarray) else v) for k, v in comp(xa, xb, fam_of).items()}
            # permutación estratificada: permutar xb dentro de cada familia (NP permutaciones, vectorizado)
            XBp = np.tile(xb, (NP, 1))
            for f in np.unique(fam_of):
                k = np.flatnonzero(fam_of == f)
                pk = np.argsort(rng.random((NP, len(k))), axis=1)
                XBp[:, k] = xb[k][pk]
            rp = comp(np.tile(xa, (NP, 1)), XBp, fam_of)
            pr = {kk: rp[kk] for kk in ("tau_dentro", "rho_combinado_dentro", "rho_global_centrado")}
            # bootstrap por días (réplicas publicadas)
            rbd = comp(MB[a][:, ii], MB[b][:, ii], fam_of)
            bd = {kk: rbd[kk] for kk in ("tau_dentro", "tau_entre", "rho_combinado_dentro", "rho_global_centrado")}
            row = dict(tabla=fee, conjunto=cname, n=len(ii), par=f"{a}~{b}", **obs)
            for kk, v in pr.items():
                v = np.array(v)
                row[f"p_perm_estrat_{kk}"] = float((1 + np.sum(v >= obs[kk] - 1e-12)) / (NP + 1))
            for kk, v in bd.items():
                lo, hi = pct(v)
                row[f"ic_dias_{kk}_inf"], row[f"ic_dias_{kk}_sup"] = lo, hi
            glob_out.append(row)
            print(fee, cname, a, b, {k: round(v, 3) if isinstance(v, float) else v for k, v in obs.items()})
guardar(pd.DataFrame(out), "a2_familias.csv")
guardar(pd.DataFrame(glob_out), "a2_global_centrado.csv")
d = pd.DataFrame(out)
pd.set_option("display.width", 250)
print(d[["tabla", "conjunto", "familia", "n", "par", "rho", "tau_b", "p_rho", "p_tau", "rho_critico_5pc", "ic_dias_inf",
         "ic_dias_sup", "ic_fisher_inf", "ic_fisher_sup"]].to_string())
