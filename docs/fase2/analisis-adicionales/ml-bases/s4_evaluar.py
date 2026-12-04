"""Step 4 (track0 venv): evaluation on P (pilot, 39 windows, 10 day blocks) and in/out-of-sample diagnostics.

Inputs: _raw/gbm_*.parquet (s1), _raw/tcn_*.parquet (s2), _raw/bases_*.parquet + s3_selection.json (s3), the
development events (read-only) and track3's feature cache + rule artifacts (read-only).
Usage: python s4_evaluar.py BASE   (one process per signal; s4_combinar.py then writes the CSVs)
Output: _raw/s4_<BASE>.pkl (row lists). Since the 3 Dec reboot (PROTOCOLO s12): the gated random null is vectorised
across replicas (comun.random_gated_null) and the extreme-tail null is drawn once per (signal, q) and shared by all
scorers; what is computed is unchanged.
"""
from __future__ import annotations

import json
import math
import pickle
import sys
import time

import numpy as np
import pandas as pd

sys.dont_write_bytecode = True
sys.path.insert(0, "/data/scratch-operator/mlfilter/track3-discovery")
from t3d.rules import evaluate as rule_eval, from_json  # noqa: E402

from comun import (BASES, COST, HERE, MLF, QS, R_NULL, RAW, SEED_NULL, DayBoot, Gater, RankStats, ci, load,  # noqa: E402
                   p_two, random_gated_null)

T0 = time.time()
SEL = json.loads((RAW / "s3_selection.json").read_text())
COLS = ["window", "day", "period", "eid", "t_ns", "side", "exec_gross_bp", "exec_hold_s", "net_bp_vip9", "y_vip9",
        "fwd_10s_bp", "fwd_30s_bp", "fwd_1s_bp", "fwd_5s_bp", "fwd_60s_bp", "f_gap1", "f_imb1", "f_sig"]
H_S = (1, 5, 10, 30, 60)
SCORERS = {"S2": "umbral univariante", "S3": "regresión logística", "S4": "meta-etiquetado (GBM)",
           "S5": "red convolucional (TCN)"}
dec_rows, ext_rows, dis_rows, con_rows, cal_rows, uni_rows, ora_rows, blk_rows = [], [], [], [], [], [], [], []


def pct_of(x, null):
    null = np.asarray(null)
    return float(100.0 * ((null < x).mean() + 0.5 * (null == x).mean()))


def window_boot(off, acc, sm_g, sm_n, win, boot_days):
    """Per-window sums -> per-op and per-window ratios with day-block bootstrap (weights of `boot_days`)."""
    days = np.array([w[:8] for w in win])
    inv = np.searchsorted(boot_days.ud, days)
    nd = len(boot_days.ud)
    A = np.bincount(inv, weights=acc, minlength=nd)
    G = np.bincount(inv, weights=sm_g, minlength=nd)
    Nn = np.bincount(inv, weights=sm_n, minlength=nd)
    Wn = np.bincount(inv, minlength=nd).astype(float)
    O = np.bincount(inv, weights=off, minlength=nd)
    W = boot_days.W
    with np.errstate(invalid="ignore", divide="ignore"):
        r = {"gross_op": (G.sum() / A.sum() if A.sum() else np.nan, (W @ G) / (W @ A)),
             "net_op": (Nn.sum() / A.sum() if A.sum() else np.nan, (W @ Nn) / (W @ A)),
             "net_win": (Nn.sum() / Wn.sum(), (W @ Nn) / (W @ Wn)),
             "acc_rate": (A.sum() / O.sum(), (W @ A) / (W @ O))}
    return r, A.sum() / Wn.sum(), O.sum() / Wn.sum()


def dec_row(base, scorer, name, action, insample, gt, accept, occ, gross, boot, note="", null=None):
    net = gross - COST
    off, acc, sg, mask, win = gt.run(accept, occ, gross)
    _, _, sn, _, _ = gt.run(accept, occ, net)
    r, accw, offw = window_boot(off, acc, sg, sn, win, boot)
    row = {"senal": base, "particion": "P", "id": scorer, "puntuacion": name, "accion": action,
           "dentro_de_muestra": insample, "n_eventos": int(gt.n), "ofrecidos_por_ventana": offw,
           "aceptados_por_ventana": accw, "operaciones": int(acc.sum()), "tasa_aceptacion": r["acc_rate"][0]}
    for k in ("gross_op", "net_op", "net_win"):
        lo, hi = ci(r[k][1])
        row[k] = r[k][0]
        row[k + "_lo"], row[k + "_hi"] = lo, hi
    if null is not None:
        row["nulo_bruto_op_p2.5"], row["nulo_bruto_op_p50"], row["nulo_bruto_op_p97.5"] = np.nanpercentile(null, [2.5, 50, 97.5])
        row["percentil_vs_aleatorio"] = pct_of(row["gross_op"], null[np.isfinite(null)])
    row["nota"] = note
    dec_rows.append(row)
    return row, mask


def random_null(gt, p, occ, gross, rng, R=R_NULL):
    return random_gated_null(gt, p, occ, gross, rng, R)


b = sys.argv[1]
assert b in BASES
rng = np.random.default_rng(SEED_NULL + BASES.index(b))
if True:
    tb = time.time()
    ev = load(b, COLS)
    sc = ev[["window", "eid"]].copy()
    g = pd.read_parquet(RAW / f"gbm_{b}.parquet")
    t = pd.read_parquet(RAW / f"tcn_{b}.parquet")
    u = pd.read_parquet(RAW / f"bases_{b}.parquet")
    ev = ev.merge(g.drop(columns="period"), on=["window", "eid"], how="left", validate="1:1")
    ev = ev.merge(t.drop(columns="period"), on=["window", "eid"], how="left", validate="1:1")
    ev = ev.merge(u.drop(columns="period"), on=["window", "eid"], how="left", validate="1:1")
    cal = (ev["period"] == "calibration").to_numpy()
    P = ev[~cal].reset_index(drop=True)
    D = ev[cal].reset_index(drop=True)
    P["S4"] = P["g2_pil"]
    P["S5"] = P["mu"]
    bootP = DayBoot(P["day"].to_numpy())
    bootD = DayBoot(D["day"].to_numpy())
    if True:
        blk_rows += [{"particion": "P (piloto)", "bloques": bootP.n_blocks, "primero": bootP.ud[0], "ultimo": bootP.ud[-1],
                      "ventanas": P["window"].nunique()},
                     {"particion": "D (calibración)", "bloques": bootD.n_blocks, "primero": bootD.ud[0],
                      "ultimo": bootD.ud[-1], "ventanas": D["window"].nunique()}]
    gP = Gater(P)
    gross = P["exec_gross_bp"].to_numpy()
    hold = P["exec_hold_s"].to_numpy()
    n = len(P)
    # ---------------------------------------------------------------- decision level (study's selection rule)
    dec_row(b, "S0", "sin filtrar (aceptar todo)", "base", False, gP, np.ones(n, bool), hold, gross, bootP)
    o_row, o_mask = dec_row(b, "S7", "oráculo (bruto > 4,6 pb)", "base", False, gP, P["net_bp_vip9"].to_numpy() > 0,
                            hold, gross, bootP, "información perfecta")
    s2c = SEL[b]["S2_decision"]["choice_thr"]
    acc2 = (np.nan_to_num(P["S2"].to_numpy(), nan=-np.inf) >= s2c) if s2c is not None else np.zeros(n, bool)
    dec_row(b, "S2", f"umbral univariante ({SEL[b]['S2_choice']})", "base", False, gP, acc2, hold, gross, bootP,
            "regla track0 en D: " + ("umbral %.4g" % s2c if s2c is not None else "abstenerse"))
    s3c = SEL[b]["S3_decision"]["choice_pstar"]
    acc3 = (P["S3"].to_numpy() >= s3c) if s3c is not None else np.zeros(n, bool)
    dec_row(b, "S3", "regresión logística", "base", False, gP, acc3, hold, gross, bootP,
            "regla track0 en D: " + ("p*=%s" % s3c if s3c is not None else "abstenerse"))
    dec_row(b, "S4", "meta-etiquetado (GBM, θ elegido = ∞)", "base", False, gP, np.zeros(n, bool), hold, gross, bootP,
            "decisión congelada: abstenerse; en P ninguna predicción ≥ −1 pb (s1)")
    muh = P[[f"mu_h{h}" for h in H_S]].to_numpy()
    edge = muh - COST
    jh = np.argmax(edge, axis=1)
    acc5 = edge[np.arange(n), jh] > 0
    Yh = P[[f"fwd_{h}s_bp" for h in H_S]].to_numpy()
    dec_row(b, "S5", "red convolucional (TCN, margen 0)", "horizonte elegido", False, gP, acc5,
            np.asarray(H_S, float)[jh], Yh[np.arange(n), jh], bootP, "política de estructura temporal de track1")
    # random filter of the same acceptance rate (decision level): only meaningful when rate > 0 -> rules below
    # ---------------------------------------------------------------- fixed rules of the study (in-sample on P)
    if b in ("T3", "T5"):
        z = np.load(MLF / f"track3-discovery/cache/{b}.npz")
        art = json.loads((MLF / f"track3-discovery/artifacts/t3_{b}.json").read_text())
        assert list(z["features"]) == art["features"]
        mrule = rule_eval(from_json(art["rule"]), z["X"].astype(np.float64))
        key = pd.DataFrame({"window": z["windows"][z["win"]], "eid": z["eid"], "rule": mrule})
        acc_r = P[["window", "eid"]].merge(key, on=["window", "eid"], how="left", validate="1:1")["rule"].to_numpy()
        assert not pd.isna(acc_r).any()
        acc_r = acc_r.astype(bool)
        occ = np.full(n, 30.0)
        val = P["fwd_30s_bp"].to_numpy()
        occ = np.where(np.isfinite(val), occ, np.nan)
        row, _ = dec_row(b, "S6", f"regla de track3 ({b})", "mercado, salida 30 s", True, gP, acc_r, occ, val, bootP)
        p = row["tasa_aceptacion"]
        null = random_null(gP, p, occ, val, rng)
        dec_rows.pop()
        dec_row(b, "S6", f"regla de track3 ({b})", "mercado, salida 30 s", True, gP, acc_r, occ, val, bootP,
                "seleccionada con las 97 ventanas: P es dentro de muestra", null)
        dec_row(b, "S0b", "sin filtrar con salida 30 s", "mercado, salida 30 s", False, gP, np.ones(n, bool), occ, val,
                bootP, "efecto del horizonte sin selección")
        dec_row(b, "S1", "filtro aleatorio (tasa de la regla)", "mercado, salida 30 s", False, gP,
                rng.random(n) < p, occ, val, bootP, "una réplica ilustrativa; la nula completa va en la fila S6", None)
    if b == "T4":
        acc_g = (P["f_gap1"].to_numpy() * P["side"].to_numpy()) > 5.0
        val = P["fwd_10s_bp"].to_numpy()
        occ = np.where(np.isfinite(val), 10.0, np.nan)
        row, _ = dec_row(b, "S6", "regla de dislocación", "mercado, salida 10 s", True, gP, acc_g, occ, val, bootP)
        p = row["tasa_aceptacion"]
        null = random_null(gP, p, occ, val, rng)
        dec_rows.pop()
        dec_row(b, "S6", "regla de dislocación", "mercado, salida 10 s", True, gP, acc_g, occ, val, bootP,
                "parámetros fijados a la vista del desarrollo", null)
        dec_row(b, "S0b", "sin filtrar con salida 10 s", "mercado, salida 10 s", False, gP, np.ones(n, bool), occ, val,
                bootP, "efecto del horizonte sin selección")
    # ---------------------------------------------------------------- oracle on P, extra description
    ora_rows.append({"senal": b, "particion": "P", **{k: v for k, v in o_row.items() if k not in ("senal", "particion")}})
    ora_rows.append({"senal": b, "particion": "P (por evento, sin flujo secuencial)", "operaciones": int((gross > COST).sum()),
                     "tasa_aceptacion": float((gross > COST).mean()), "gross_op": float(gross[gross > COST].mean()),
                     "net_op": float(gross[gross > COST].mean() - COST)})
    # ---------------------------------------------------------------- discrimination on P (event level)
    yv = gross > COST
    yg = gross > 0
    ranks = {}
    NULLX = {}
    for q in QS:
        k = int(math.ceil(q * n))
        NULLX[q] = np.array([gross[rng.choice(n, k, replace=False)].mean() for _ in range(R_NULL)])
    for s in SCORERS:
        score = P[s].to_numpy(float)
        rs = RankStats(np.nan_to_num(score, nan=-1e9), gross, bootP.inv, bootP.W)
        sp, sp_r = rs.boot(rs.spearman)
        a1, a1_r = rs.boot(rs.auc, yv)
        a2, a2_r = rs.boot(rs.auc, yg)
        dis_rows.append({"senal": b, "id": s, "puntuacion": SCORERS[s], "particion": "P", "muestra": "fuera de muestra",
                         "n": n, "n_pos_vip9": int(yv.sum()), "spearman": sp, "spearman_lo": ci(sp_r)[0],
                         "spearman_hi": ci(sp_r)[1], "auc_vip9": a1, "auc_vip9_lo": ci(a1_r)[0], "auc_vip9_hi": ci(a1_r)[1],
                         "auc_bruto_pos": a2, "auc_bruto_pos_lo": ci(a2_r)[0], "auc_bruto_pos_hi": ci(a2_r)[1]})
        # extreme (top-q of P by score; ties broken at random with a fixed seed)
        tie = np.random.default_rng(1).random(n)
        order = np.lexsort((tie, -np.nan_to_num(score, nan=-1e18)))
        ranks[s] = order
        for q in QS:
            k = int(math.ceil(q * n))
            m = np.zeros(n, bool)
            m[order[:k]] = True
            est, reps = bootP.ratio(gross, m)
            nullv = NULLX[q]
            lo, hi = ci(reps)
            ext_rows.append({"senal": b, "id": s, "puntuacion": SCORERS[s], "q": q, "k": k, "gross_op": est,
                             "gross_op_lo": lo, "gross_op_hi": hi, "net_op": est - COST, "net_op_lo": lo - COST,
                             "net_op_hi": hi - COST, "frac_bruto_gt_coste": float((gross[m] > COST).mean()),
                             "nulo_p2.5": np.percentile(nullv, 2.5), "nulo_p50": np.percentile(nullv, 50),
                             "nulo_p97.5": np.percentile(nullv, 97.5), "percentil_vs_aleatorio": pct_of(est, nullv)})
    # oracle at the same event level for reference in the extreme table
    for q in QS:
        k = int(math.ceil(q * n))
        order = np.argsort(-gross, kind="mergesort")
        m = np.zeros(n, bool)
        m[order[:k]] = True
        est, reps = bootP.ratio(gross, m)
        lo, hi = ci(reps)
        ext_rows.append({"senal": b, "id": "S7", "puntuacion": "oráculo (mejores k eventos)", "q": q, "k": k,
                         "gross_op": est, "gross_op_lo": lo, "gross_op_hi": hi, "net_op": est - COST,
                         "net_op_lo": lo - COST, "net_op_hi": hi - COST,
                         "frac_bruto_gt_coste": float((gross[m] > COST).mean())})
    # ---------------------------------------------------------------- paired contrasts at q = 1 %
    k = int(math.ceil(0.01 * n))
    rep = {}
    for s in SCORERS:
        m = np.zeros(n, bool)
        m[ranks[s][:k]] = True
        rep[s] = bootP.ratio(gross, m)
    for a, c in (("S4", "S3"), ("S4", "S2"), ("S5", "S3"), ("S5", "S2")):
        d = rep[a][0] - rep[c][0]
        dr = rep[a][1] - rep[c][1]
        lo, hi = ci(dr)
        con_rows.append({"senal": b, "contraste": f"{a} − {c}", "descripcion": f"{SCORERS[a]} − {SCORERS[c]}",
                         "q": 0.01, "delta_bruto_op": d, "lo": lo, "hi": hi, "p_bootstrap": p_two(dr)})
    # ---------------------------------------------------------------- correlation in / out of sample
    def corr_row(score, y, boot, part, sample, sid, name):
        okm = np.isfinite(score)
        if okm.sum() == 0:
            return
        bb = DayBoot(boot[okm])
        rs = RankStats(score[okm], y[okm], bb.inv, bb.W)
        sp, sp_r = rs.boot(rs.spearman)
        a1, a1_r = rs.boot(rs.auc, y[okm] > COST)
        dis_rows.append({"senal": b, "id": sid, "puntuacion": name, "particion": part, "muestra": sample,
                         "n": int(okm.sum()), "n_pos_vip9": int((y[okm] > COST).sum()), "spearman": sp,
                         "spearman_lo": ci(sp_r)[0], "spearman_hi": ci(sp_r)[1], "auc_vip9": a1,
                         "auc_vip9_lo": ci(a1_r)[0], "auc_vip9_hi": ci(a1_r)[1]})

    gD = D["exec_gross_bp"].to_numpy()
    dD = D["day"].to_numpy()
    corr_row(D["g1_oof"].to_numpy(float), gD, dD, "D", "fuera de pliegue (CV purgada)", "S4-explore",
             "meta-etiquetado, regresor Huber del bruto (explore.py; fuente del 0,16–0,32)")
    corr_row(D["g2_oof"].to_numpy(float), gD, dD, "D", "fuera de pliegue (CV purgada)", "S4", SCORERS["S4"])
    corr_row(D["g2_ins"].to_numpy(float), gD, dD, "D", "dentro de muestra", "S4", SCORERS["S4"])
    corr_row(D["mu"].to_numpy(float), gD, dD, "D", "dentro de muestra", "S5", SCORERS["S5"])
    if "oof_mu" in D:
        corr_row(D["oof_mu"].to_numpy(float), gD, dD, "D", "fuera de pliegue (CV purgada)", "S5", SCORERS["S5"])
    corr_row(D["S3"].to_numpy(float), gD, dD, "D", "dentro de muestra", "S3", SCORERS["S3"])
    corr_row(D["S3_oof"].to_numpy(float), gD, dD, "D", "fuera de pliegue (CV purgada)", "S3", SCORERS["S3"])
    corr_row(D["S2"].to_numpy(float), gD, dD, "D", "dentro de muestra (selección)", "S2", SCORERS["S2"])
    # TCN horizon-1 s correlation (memoria: 0,42), OOF in D and OOS in P
    if "oof_mu_h1" in D:
        corr_row(D["oof_mu_h1"].to_numpy(float), D["fwd_1s_bp"].to_numpy(float), dD, "D",
                 "fuera de pliegue (CV purgada); objetivo fwd 1 s", "S5-h1", "red, μ a 1 s frente a rendimiento a 1 s")
    corr_row(P["mu_h1"].to_numpy(float), P["fwd_1s_bp"].to_numpy(float), P["day"].to_numpy(), "P",
             "fuera de muestra; objetivo fwd 1 s", "S5-h1", "red, μ a 1 s frente a rendimiento a 1 s")
    # ---------------------------------------------------------------- calibration on P
    def calib(sid, name, pred, real, kind):
        okm = np.isfinite(pred) & np.isfinite(real)
        pr, re = pred[okm], real[okm]
        qs = np.quantile(pr, np.linspace(0, 1, 11))
        bins = np.clip(np.searchsorted(qs, pr, side="right") - 1, 0, 9)
        for d in range(10):
            mm = bins == d
            cal_rows.append({"senal": b, "id": sid, "puntuacion": name, "magnitud": kind, "tramo": f"decil {d + 1}",
                             "n": int(mm.sum()), "previsto": float(pr[mm].mean()), "realizado": float(re[mm].mean())})
        for q in (0.01, 0.001):
            thr = np.quantile(pr, 1 - q)
            mm = pr >= thr
            cal_rows.append({"senal": b, "id": sid, "puntuacion": name, "magnitud": kind, "tramo": f"{q:.1%} superior",
                             "n": int(mm.sum()), "previsto": float(pr[mm].mean()), "realizado": float(re[mm].mean())})
        mm = pr == pr.max()
        cal_rows.append({"senal": b, "id": sid, "puntuacion": name, "magnitud": kind, "tramo": "máximo",
                         "n": int(mm.sum()), "previsto": float(pr[mm].mean()), "realizado": float(re[mm].mean())})

    calib("S4", SCORERS["S4"], P["S4"].to_numpy(float), P["net_bp_vip9"].to_numpy(float), "neto VIP9 (pb)")
    calib("S5", SCORERS["S5"], P["mu"].to_numpy(float), gross, "bruto, regla de la base (pb)")
    best_h = muh[np.arange(n), jh]
    calib("S5-ts", "red, max_h μ_h (política)", best_h, Yh[np.arange(n), jh], "bruto al horizonte elegido (pb)")
    calib("S3", SCORERS["S3"], P["S3"].to_numpy(float), yv.astype(float), "probabilidad de bruto > 4,6")
    # ---------------------------------------------------------------- the 12 univariate candidates on P (secondary)
    for col in [c for c in P.columns if c.startswith("u_")]:
        score = P[col].to_numpy(float)
        okm = np.isfinite(score)
        from scipy.stats import spearmanr
        tie = np.random.default_rng(1).random(n)
        order = np.lexsort((tie, -np.nan_to_num(score, nan=-1e18)))
        k = int(math.ceil(0.01 * n))
        m = np.zeros(n, bool)
        m[order[:k]] = True
        est, reps = bootP.ratio(gross, m)
        uni_rows.append({"senal": b, "candidato": col[2:], "rho_D": SEL[b]["S2_rho_D"][col[2:]],
                         "elegido_en_D": col[2:] == SEL[b]["S2_choice"],
                         "rho_P": float(spearmanr(score[okm], gross[okm]).statistic), "bruto_op_top1pct_P": est,
                         "lo": ci(reps)[0], "hi": ci(reps)[1]})
    print(b, "done", round(time.time() - tb), "s", flush=True)

with open(RAW / f"s4_{b}.pkl", "wb") as fh:
    pickle.dump({"dec": dec_rows, "ext": ext_rows, "dis": dis_rows, "con": con_rows, "cal": cal_rows, "uni": uni_rows,
                 "ora": ora_rows, "blk": blk_rows}, fh)
print("total", round(time.time() - T0), "s")
