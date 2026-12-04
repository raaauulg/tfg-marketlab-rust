"""Analysis of the impact experiment (PROTOCOLO.md §5). Reads _raw/runs/<unit>/ and _raw/r1r2.jsonl; writes tablas/*.csv
and tablas/ajuste.json. Usage (from experimentos/impacto):
  uv run -q --with numpy --with pandas --with scipy python -I scripts/analyze.py
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.optimize import least_squares

HERE = Path(__file__).resolve().parents[1]
RAW = HERE / "_raw"
TAB = HERE / "tablas"
DESIGN = json.loads((HERE / "design.json").read_text())
STEP = 100_000_000
S = 1_000_000_000
LOT_BTC = 1e-5
HOR = (1, 10, 60, 300)
B = 4000
RNG = np.random.default_rng(20261203)
# R2 frozen impact (xover/runs/calib/frozen.json)
R2 = dict(Y=0.28103330248015246, w=0.17810365463758926, tau1_s=29.999999999999996, tau2_s=393.35138389755946, phi=0.0,
          delta=0.5, qmax=60.0)


def mids(l1):
    bid, ask = l1[:, 1].astype(float), l1[:, 3].astype(float)
    m = (bid + ask) / 2
    bad = (l1[:, 1] < 0) | (l1[:, 3] < 0)
    m[bad] = np.nan
    return m, bad


def ffill(m):
    m = m.copy()
    ok = np.isfinite(m)
    idx = np.where(ok, np.arange(len(m)), 0)
    np.maximum.accumulate(idx, out=idx)
    out = m[idx]
    out[: np.argmax(ok)] = m[np.argmax(ok)]
    return out


def index_l1(l1):
    """l1 rows are (k, ...) with k = t / 100 ms; returns a dense array indexed by k."""
    k = l1[:, 0]
    assert np.all(np.diff(k) == 1) and k[0] in (0, 1), "l1 not contiguous"
    if k[0] == 1:
        l1 = np.vstack([np.array([[0, -1, 0, -1, 0]]), l1])
    return l1


def unit_stats(l1, tr, k_a, k_b):
    """sigma: std of 1 s log returns of the forward-filled mid (bp / sqrt s); V: market traded lots / s (own trades
    excluded) over [k_a, k_b)."""
    m, _ = mids(l1)
    m = ffill(m)[k_a:k_b + 1:10]
    r = 1e4 * np.diff(np.log(m))
    t0, t1 = k_a * STEP, k_b * STEP
    sel = (tr[:, 4] == 0) & (tr[:, 0] >= t0) & (tr[:, 0] < t1)
    return float(np.std(r, ddof=1)), float(tr[sel, 2].sum()) / ((k_b - k_a) * 0.1), float(np.mean(r))


def load_unit(ud: Path):
    c = json.loads((ud / "ctl.json").read_text())
    z = np.load(ud / "ctl.npz")
    return c, index_l1(z["l1"]), z["trades"]


def r2_kernel(dt):
    p = R2
    return p["phi"] + (1 - p["phi"]) * (p["w"] * np.exp(-dt / p["tau1_s"]) + (1 - p["w"]) * np.exp(-dt / p["tau2_s"]))


def per_run(ud, name, ctl_l1, ctl_mid, sig, V):
    j = json.loads((ud / f"{name}.json").read_text())
    z = np.load(ud / f"{name}.npz")
    o = j["plan"]["order"]
    l1 = index_l1(z["l1"])
    X, side, t_ins, mode = o["lots"], o["side"], o["t_ins_s"], o["mode"]
    k0 = int(round(t_ins * 10))
    pre_ok = bool(np.array_equal(l1[: k0 + 1], ctl_l1[: k0 + 1]))
    tr = z["trades"]
    ctr = None
    m_raw, bad = mids(l1)
    m = ffill(m_raw)
    arr = ctl_mid[k0]
    f = np.asarray([x[:4] for x in j["fills"]], dtype=float).reshape(-1, 4)
    q = f[:, 3]
    Q = float(q.sum())
    vwap = float((f[:, 2] * q).sum() / Q) if Q else math.nan
    is_bp = 1e4 * side * (vwap - arr) / arr if Q else math.nan
    t_last = float(f[:, 0].max()) if Q else t_ins * S
    kf = np.minimum((f[:, 0] // STEP).astype(int), len(ctl_mid) - 1)
    is_emp = 1e4 * side * float((q * (f[:, 2] - ctl_mid[kf])).sum()) / (Q * arr) if Q else math.nan
    k_end = int(math.ceil(t_last / STEP))
    if k_end * STEP == t_last:
        k_end += 0
    n = min(len(m), len(ctl_mid))
    d = np.full(n, np.nan)
    d[k0:n] = 1e4 * side * (m[k0:n] - ctl_mid[k0:n]) / arr
    row = {"unit": ud.name, "window": j["plan"]["window"], "seed": j["plan"]["seed"], "t_ins_s": t_ins, "mode": mode,
           "lots": X, "btc": round(X * LOT_BTC, 6), "side": side, "run": name, "log_hash": j["log_hash"], "pre_identical": pre_ok,
           "Q_exec_btc": Q * LOT_BTC, "fill_frac": Q / X, "n_children": j["n_children"], "n_fills": len(f),
           "dur_exec_s": (t_last - t_ins * S) / S, "arr_mid": arr, "vwap": vwap, "is_bp": is_bp, "is_emp_bp": is_emp, "k_end": k_end,
           "sigma_bp_s": sig, "V_lots_s": V, "QV_s": Q / V if V > 0 else math.nan}
    kp1 = min(n - 1, k_end + 10)
    row["I_fin_bp"] = d[k_end] if k_end < n else math.nan
    row["I_pico_bp"] = float(np.nanmax(d[k0 + 1: kp1 + 1])) if kp1 > k0 else math.nan
    for h in HOR:
        kh = k_end + 10 * h
        row[f"I_{h}s_bp"] = d[kh] if kh < n else math.nan
        row[f"U_{h}s_bp"] = 1e4 * side * (m[kh] - arr) / arr if kh < n else math.nan   # unpaired (classical)
    # one-sided book after the order (treatment run), within [k0+1, k_end+10]
    row["frac_unilateral"] = float(bad[k0 + 1: kp1 + 1].mean()) if kp1 > k0 else 0.0
    # depth at insertion (observation of the bridge, own orders excluded): opposite side, 20 levels
    bk = j.get("book_at_ins") or {}
    opp = bk.get("a" if side > 0 else "b") or []
    row["prof20_btc"] = sum(x[1] for x in opp) * LOT_BTC
    row["prof_mejor_btc"] = (opp[0][1] * LOT_BTC) if opp else math.nan
    row["niveles20"] = len(opp)
    if Q:
        first_t = f[:, 0].min()
        sel = f[:, 0] == first_t
        row["frac_primera"] = float(q[sel].sum() / X)
        row["niveles_primera"] = int(len(np.unique(f[sel, 2])))
        row["recorrido_primera_bp"] = float(1e4 * side * (f[sel, 2].max() if side > 0 else f[sel, 2].min()) / arr - 1e4 * side * (f[sel, 2].min() if side > 0 else f[sel, 2].max()) / arr)
    # R3 path for the decay figure (every 1 s from k0 to the end of the run)
    path = d[k0:n:10]
    path_r2 = np.zeros(len(path))
    # R2-predicted displacement at the same horizons (propagator with R2 frozen params, sigma/V of THIS unit)
    if Q:
        tt = (f[:, 0] - t_ins * S) / S
        imp = []
        for tchild in np.unique(tt):
            qq = q[tt == tchild].sum()
            imp.append((tchild, R2["Y"] * sig * min(qq / V, R2["qmax"]) ** 0.5))
        te = (k_end * STEP - t_ins * S) / S
        for h in (0,) + HOR:
            row[f"R2pred_{h}s_bp"] = float(sum(a * r2_kernel(te + h - tc) for tc, a in imp if te + h >= tc))
        ts = np.arange(len(path), dtype=float)
        for tc, a in imp:
            m_ = ts >= tc
            path_r2[m_] += a * r2_kernel(ts[m_] - tc)
        row["sqrt_R2_bp"] = R2["Y"] * sig * min(Q / V, R2["qmax"]) ** 0.5
        row["sqrt_R2_sin_tope_bp"] = R2["Y"] * sig * (Q / V) ** 0.5
    return row, (path, path_r2)


def boot_ci(df, col, by_cluster="window"):
    x = df[[by_cluster, col]].dropna()
    if len(x) == 0:
        return (math.nan, math.nan)
    g = x.groupby(by_cluster)[col]
    sums, cnts = g.sum().values, g.count().values
    nc = len(sums)
    idx = RNG.integers(0, nc, size=(B, nc))
    bs = sums[idx].sum(1) / cnts[idx].sum(1)
    return tuple(np.percentile(bs, [2.5, 97.5]))


def summarize(df, cols, keys):
    out = []
    for kv, g in df.groupby(keys):
        r = dict(zip(keys, kv if isinstance(kv, tuple) else (kv,)))
        r["n"] = len(g)
        r["n_ventanas"] = g.window.nunique()
        for c in cols:
            lo, hi = boot_ci(g, c)
            r[f"{c}_media"], r[f"{c}_mediana"], r[f"{c}_ic95_inf"], r[f"{c}_ic95_sup"] = g[c].mean(), g[c].median(), lo, hi
        out.append(r)
    return pd.DataFrame(out)


def fit_power(df, ycol):
    """y/sigma = Y (Q/V)^delta, least squares on individual observations (sizes above the control size);
    cluster bootstrap by window."""
    x = df[["window", "QV_s", "sigma_bp_s", ycol]].dropna()
    x = x[x.QV_s > 0]

    def est(d):
        yy = (d[ycol] / d.sigma_bp_s).values
        xx = d.QV_s.values
        # start from a log-log OLS on the per-size means
        r = least_squares(lambda p: p[0] * xx ** p[1] - yy, x0=[0.3, 0.5], bounds=([-np.inf, -2], [np.inf, 3]))
        return r.x

    p = est(x)
    wins = x.window.unique()
    groups = {w: x[x.window == w] for w in wins}
    bs = []
    for _ in range(1000):
        pick = RNG.choice(wins, size=len(wins), replace=True)
        bs.append(est(pd.concat([groups[w] for w in pick])))
    bs = np.array(bs)
    lo, hi = np.percentile(bs, [2.5, 97.5], axis=0)
    return {"Y": p[0], "delta": p[1], "Y_ic95": [lo[0], hi[0]], "delta_ic95": [lo[1], hi[1]], "n": len(x),
            "n_ventanas": len(wins), "frac_boot_delta_ge_1": float((bs[:, 1] >= 1).mean()),
            "frac_boot_delta_le_0.5": float((bs[:, 1] <= 0.5).mean())}


def fit_y_fixed(df, ycol, delta=0.5):
    """Y with the exponent imposed (comparable with R2's Y = 0.281 when delta = 0.5): closed-form least squares,
    cluster bootstrap by window."""
    x = df[["window", "QV_s", "sigma_bp_s", ycol]].dropna()

    def est(d):
        xx = d.QV_s.values ** delta
        return float((xx * (d[ycol] / d.sigma_bp_s).values).sum() / (xx * xx).sum())

    y = est(x)
    wins = x.window.unique()
    groups = {w: x[x.window == w] for w in wins}
    bs = [est(pd.concat([groups[w] for w in RNG.choice(wins, size=len(wins), replace=True)])) for _ in range(1000)]
    return {"Y": y, "Y_ic95": list(np.percentile(bs, [2.5, 97.5])), "delta_impuesto": delta}


def fit_loglog_means(df, ycol):
    """Secondary: OLS slope of log(mean y/sigma) on log(mean Q/V) across sizes (sizes with positive mean only)."""
    g = df.dropna(subset=[ycol]).assign(yn=lambda d: d[ycol] / d.sigma_bp_s).groupby("lots").agg(y=("yn", "mean"), x=("QV_s", "mean"))
    g = g[(g.y > 0) & (g.x > 0)]
    if len(g) < 3:
        return None
    b, a = np.polyfit(np.log(g.x), np.log(g.y), 1)
    return {"delta": b, "Y": math.exp(a), "tamanos": int(len(g))}


def main():
    rows, paths = [], []
    units = []
    for u in DESIGN["units"]:
        ud = RAW / "runs" / f"{u['token']}_s{u['seed']}"
        if not (ud / "ctl.json").exists():
            continue
        c, cl1, ctr = load_unit(ud)
        cm, _ = mids(cl1)
        cm = ffill(cm)
        kmax = len(cl1) - 1
        sig, V, mu = unit_stats(cl1, ctr, 6000, kmax)
        uinfo = {"unit": ud.name, "window": u["token"], "seed": u["seed"], "ctl_log_hash": c["log_hash"],
                 "sigma_bp_s": sig, "V_lots_s": V, "V_btc_min": V * LOT_BTC * 60, "deriva_bp_s": mu}
        if (ud / "ctl_dup.json").exists():
            d2 = json.loads((ud / "ctl_dup.json").read_text())
            uinfo["ctl_dup_identical"] = d2["log_hash"] == c["log_hash"] and d2["l1_sha256"] == c["l1_sha256"]
        n_ok = 0
        for t in DESIGN["t_ins_s"]:
            for mode in DESIGN["modes"]:
                for lots in DESIGN["sizes_lots"][mode]:
                    for sd in ("b", "s"):
                        name = f"t{t}_{mode}_{lots}_{sd}"
                        if not (ud / f"{name}.json").exists():
                            continue
                        r, p = per_run(ud, name, cl1, cm, sig, V)
                        rows.append(r)
                        paths.append((r["unit"], r["window"], mode, lots, r["side"], t, p))
                        n_ok += 1
        uinfo["n_runs"] = n_ok
        units.append(uinfo)
    df = pd.DataFrame(rows)
    TAB.mkdir(exist_ok=True)
    pd.DataFrame(units).to_csv(TAB / "unidades.csv", index=False)
    df.to_csv(TAB / "observaciones.csv", index=False)
    # exclusion rule (PROTOCOLO §6): runs whose pre-insertion L1 differs from the control are excluded
    ex = df[~df.pre_identical]
    df = df[df.pre_identical]
    cols = ["is_bp", "is_emp_bp", "I_pico_bp", "I_fin_bp"] + [f"I_{h}s_bp" for h in HOR] + ["fill_frac", "Q_exec_btc", "n_children",
                                                                              "dur_exec_s", "frac_unilateral"]
    summ = summarize(df, cols, ["mode", "btc", "side"])
    summ.to_csv(TAB / "resumen_tamano_lado_modo.csv", index=False)
    summ2 = summarize(df, cols + [f"U_{h}s_bp" for h in HOR] + ["prof20_btc", "prof_mejor_btc", "frac_primera",
                                                                "niveles_primera", "R2pred_0s_bp"]
                      + [f"R2pred_{h}s_bp" for h in HOR] + ["sqrt_R2_bp", "sqrt_R2_sin_tope_bp", "QV_s"], ["mode", "btc"])
    summ2.to_csv(TAB / "resumen_tamano_modo.csv", index=False)
    # noise control: spread of the paired difference for the control size
    noise = []
    for mode in DESIGN["modes"]:
        tiny = DESIGN["sizes_lots"][mode][0]
        g = df[(df["mode"] == mode) & (df.lots == tiny)]
        for c in ["I_fin_bp", "I_pico_bp"] + [f"I_{h}s_bp" for h in HOR] + [f"U_{h}s_bp" for h in HOR]:
            v = g[c].dropna()
            noise.append({"mode": mode, "btc": tiny * LOT_BTC, "medida": c, "n": len(v), "media": v.mean(),
                          "de": v.std(ddof=1), "p05": v.quantile(.05), "p95": v.quantile(.95),
                          "frac_cero_exacto": float((v == 0).mean()), "media_abs": v.abs().mean()})
    pd.DataFrame(noise).to_csv(TAB / "control_ruido.csv", index=False)
    # fits
    fits = {}
    for mode in DESIGN["modes"]:
        tiny = DESIGN["sizes_lots"][mode][0]
        g = df[(df["mode"] == mode) & (df.lots > tiny)]
        for ycol in ["is_emp_bp", "is_bp", "I_pico_bp", "I_fin_bp", "I_300s_bp"]:
            if g[ycol].notna().sum() < 10:
                continue
            fits[f"{mode}|{ycol}"] = {"potencia": fit_power(g, ycol), "loglog_medias": fit_loglog_means(g, ycol),
                                      "Y_delta_0.5": fit_y_fixed(g, ycol, 0.5), "Y_delta_1": fit_y_fixed(g, ycol, 1.0)}
            if mode == "I":
                # PROTOCOLO §5: also without the sizes above the visible depth (10 and 30 BTC are repeated sweeps)
                g2 = g[g.btc <= 3]
                fits[f"I_sin_barrido|{ycol}"] = {"potencia": fit_power(g2, ycol), "loglog_medias": fit_loglog_means(g2, ycol)}
    # R1 / R2 cost of the same orders
    rp = RAW / "r1r2.jsonl"
    if rp.exists():
        rr = pd.DataFrame([json.loads(x) for x in rp.read_text().splitlines()])
        rr["btc"] = (rr.lots * LOT_BTC).round(6)
        rr = rr[rr.window.isin(df.window.unique())]
        # R1 and R2 do not depend on the seed: one row per (window, t, mode, lots, side) -> 96 per cell.
        # R3: one row per (unit, t, mode, lots, side) -> 144 per cell, the same rows as resumen_tamano_modo.csv.
        # They are summarised separately (no window x seed cross); CI by window bootstrap as elsewhere.
        key = ["window", "t_ins_s", "mode", "lots", "side"]
        assert not rr.duplicated(key + ["env"]).any()
        sv = rr.groupby(["window", "t_ins_s"]).agg(real_sigma=("pre_sigma_bp_s", "first"), real_V=("pre_V_lots_s", "first"),
                                                   r2_sigma=("r2_sigma_bp_s", "first"), r2_V=("r2_V_lots_s", "first")).reset_index()
        o12 = rr[key + ["btc", "env", "is_emp_bp", "is_bp"]].merge(sv, on=["window", "t_ins_s"], how="left")
        o12 = o12.rename(columns={"env": "entorno", "is_emp_bp": "coste_bp", "is_bp": "is_clasico_bp"})
        o12["raiz_R2_real_bp"] = R2["Y"] * o12.r2_sigma * np.minimum(o12.lots / o12.r2_V, R2["qmax"]) ** 0.5
        # keep only cells present in R3
        cells = df[["mode", "lots"]].drop_duplicates()
        o12 = o12.merge(cells, on=["mode", "lots"], how="inner")
        o3 = df[["unit", "seed"] + key + ["btc", "is_emp_bp", "is_bp"]].rename(columns={"is_emp_bp": "coste_bp", "is_bp": "is_clasico_bp"})
        o3 = o3[o3.lots.isin(o12.lots.unique())].assign(entorno="R3")
        obs = pd.concat([o12, o3], ignore_index=True)[["entorno", "window", "unit", "seed", "t_ins_s", "mode", "lots", "btc", "side",
                                                        "coste_bp", "is_clasico_bp", "raiz_R2_real_bp", "real_sigma", "real_V",
                                                        "r2_sigma", "r2_V"]]
        assert not obs[obs.entorno != "R3"].duplicated(["entorno"] + key).any()
        assert not obs[obs.entorno == "R3"].duplicated(["unit"] + key).any()
        obs.to_csv(TAB / "comparacion_r1_r2_r3_obs.csv", index=False)
        parts = []
        for env in ("R1", "R2", "R3"):
            g = obs[obs.entorno == env].rename(columns={"coste_bp": env, "is_clasico_bp": f"{env}_is_clasico"})
            cs = [env, f"{env}_is_clasico"] + (["raiz_R2_real_bp", "real_sigma", "real_V", "r2_sigma", "r2_V"] if env == "R2" else [])
            sm = summarize(g, cs, ["mode", "btc"]).rename(columns={"n": f"n_{env}", "n_ventanas": f"n_ventanas_{env}"})
            parts.append(sm)
        ck = parts[0].merge(parts[1], on=["mode", "btc"]).merge(parts[2], on=["mode", "btc"])
        ck.to_csv(TAB / "comparacion_r1_r2_r3.csv", index=False)
    # decay profiles (mean paired impact every second, by mode and size; sides pooled), with cluster CI
    prof = []
    for (mode, lots), grp in pd.DataFrame(paths, columns=["unit", "window", "mode", "lots", "side", "t", "p"]).groupby(["mode", "lots"]):
        L = min(len(p[0]) for p in grp.p)
        arr = np.vstack([p[0][:L] for p in grp.p])
        r2m = np.vstack([p[1][:L] for p in grp.p]).mean(0)
        wins = grp.window.values
        uw = np.unique(wins)
        sums = np.vstack([np.nansum(arr[wins == w], 0) for w in uw])
        cnts = np.vstack([np.sum(np.isfinite(arr[wins == w]), 0) for w in uw])
        idx = RNG.integers(0, len(uw), size=(1000, len(uw)))
        bs = sums[idx].sum(1) / cnts[idx].sum(1)
        lo, hi = np.percentile(bs, [2.5, 97.5], axis=0)
        mean = np.nansum(arr, 0) / np.sum(np.isfinite(arr), 0)
        for s in range(L):
            prof.append({"mode": mode, "btc": round(lots * LOT_BTC, 6), "t_s": s, "media_bp": mean[s], "ic95_inf": lo[s],
                         "ic95_sup": hi[s], "n": int(np.sum(np.isfinite(arr[:, s]))), "r2_pred_bp": r2m[s]})
    pd.DataFrame(prof).to_csv(TAB / "perfil_temporal.csv", index=False)
    meta = {"n_obs": int(len(df)), "n_excluidas_prefijo": int(len(ex)), "unidades": len(units), "ajustes": fits}
    (TAB / "ajuste.json").write_text(json.dumps(meta, indent=1, default=float))
    print(json.dumps(meta, indent=1, default=float)[:4000])


if __name__ == "__main__":
    main()
