"""Build RESULTS.md from the official evaluation outputs (read-only access to the harness's runs/official).

Uses the harness's own loaders (mlfcommon.official.load_unfiltered / load_track) and the same day-block bootstrap
(xover.analysis.ranking, B = 10000, seed 20261111) as the official report, so every number is reproducible from the
raw per-window files. Adds what the standard tables lack: paired differences of the SAME entry across environments
(H4, H5) and the PREREG verdicts. If the official outputs are not complete, it writes a "pending" RESULTS.md with the
count of windows available per entry and environment. Output text is in English (the published Spanish report is
docs/fase2/mlfilter/track2-rl/RESULTS.md).

    python src/write_results.py [--track track2-rl] [--out RESULTS.md]
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

from mlfcommon import official as O  # noqa: E402
from xover.analysis import ranking as R  # noqa: E402
from xover.campaign import study as XS  # noqa: E402

ENVS = ("R1", "R2", "R3sh1", "R3sh2", "R3")
FEES = ("vip9", "zero", "lp_rebate", "retail")
MAIN = ("t2_T3", "t2_T4", "t2_T5")
BASE_OF = {"t2_T3": "T3", "t2_T4": "T4", "t2_T5": "T5", "t2_T5_x": "T5", "t2_T5_r1": "T5"}


def fmt(x, d=1):
    return "—" if x is None or not np.isfinite(x) else f"{x:+.{d}f}"


def ci(v, Cm):
    bs = np.nan_to_num(v) @ Cm.T
    return float(np.nanmean(v)), float(np.percentile(bs, 2.5)), float(np.percentile(bs, 97.5)), bs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--track", default="track2-rl")
    ap.add_argument("--out", default=str(C.TRACK / "RESULTS.md"))
    a = ap.parse_args()
    st = XS.load()
    toks = [w["token"] for w in st["windows"]["evaluation"]]
    rows = O.load_unfiltered() + O.load_track(a.track)
    t0dir = O.OUT / "track0-metalabel" / "replay"
    if t0dir.exists():
        rows += O.load_track("track0-metalabel")
    rows = [r for r in rows if r["window"] in toks]
    # per (track, entry, env, fee): vector over windows
    M = defaultdict(lambda: np.full(len(toks), np.nan))
    filt = defaultdict(list)
    for r in rows:
        key = (r["track"], r["entry"], r["env"])
        for f in FEES:
            v = r["metrics"].get(f"net_bp[{f}]")
            if v is not None:
                M[key + (f,)][toks.index(r["window"])] = v
        if r.get("filter"):
            filt[key].append(r["filter"])
    have = {(t, e, env): int(np.isfinite(M[(t, e, env, "vip9")]).sum()) for (t, e, env, f) in M if f == "vip9"}
    mine = {k: v for k, v in have.items() if k[0] == a.track}
    complete = bool(mine) and all(v == len(toks) for v in mine.values()) and all(
        (a.track, e, env) in mine for e in BASE_OF for env in ENVS)
    blocks = R.day_blocks(toks)
    idx = R.bootstrap_indices(blocks, O.B, O.SEED)
    Cm = np.zeros((O.B, len(toks)))
    for b, I in enumerate(idx):
        np.add.at(Cm[b], I, 1.0)
    Cm /= Cm.sum(1, keepdims=True)
    L = []
    L.append("# track2-rl results (official evaluation, 83 windows, 16 Oct - 7 Nov 2026)\n")
    if not complete:
        L.append(f"**PENDING:** the official evaluation is not complete. Windows available per entry and environment: "
                 f"{json.dumps({f'{e}/{env}': n for (t, e, env), n in sorted(mine.items())}) if mine else 'none'}.\n")
        L.append("The sections below are filled in automatically by `src/write_results.py` once the official campaign has "
                 "finished (`runs/official/track2-rl/` of the harness). The development summary is in DISENO.md section 5.\n")
        Path(a.out).write_text("\n".join(L))
        print(json.dumps({"status": "pending", "available": {f'{e}/{env}': n for (t, e, env), n in sorted(mine.items())}}))
        return
    frozen = (C.TRACK / "FROZEN").read_text().strip()
    L.append(f"PREREG.md frozen (sha256 `{frozen}`); {len(toks)} windows; 95 % day-block bootstrap CI (B = {O.B}, "
             f"seed {O.SEED}); metric: mean net PnL per window in bp of the clip notional (0.1 BTC). Headline fee "
             f"VIP9; zero-fee and lp_rebate are reported too. References: unfiltered bases (study 1), track0.\n")
    # ---- 1. PnL table ------------------------------------------------------------------------------------------
    L.append("## 1. Mean net PnL per window (bp) and 95 % CI\n")
    ents = [(a.track, e) for e in BASE_OF] + [("unfiltered", b) for b in ("T3", "T4", "T5")]
    t0ents = sorted({(t, e) for (t, e, env, f) in M if t == "track0-metalabel"})
    ents += t0ents
    for f in ("vip9", "zero", "lp_rebate"):
        L.append(f"**Fee {f}**\n")
        L.append("| Entry | " + " | ".join(ENVS) + " |")
        L.append("|---|" + "---|" * len(ENVS))
        for (t, e) in ents:
            cells = []
            for env in ENVS:
                v = M.get((t, e, env, f))
                if v is None or not np.isfinite(v).any():
                    cells.append("—")
                    continue
                m, lo, hi, _ = ci(v, Cm)
                cells.append(f"{fmt(m)} [{fmt(lo)}; {fmt(hi)}]")
            L.append(f"| {t}:{e} | " + " | ".join(cells) + " |")
        L.append("")
    # ---- 2. verdicts -------------------------------------------------------------------------------------------
    L.append("## 2. Hypothesis verdicts (PREREG section 3)\n")
    ver = []
    # H1
    h1 = []
    for e in MAIN:
        m, lo, hi, _ = ci(M[(a.track, e, "R3", "vip9")], Cm)
        h1.append((e, m, lo, hi, lo > 0))
    ver.append(("H1 net VIP9 in R3 > 0 (CI excludes 0)", "; ".join(f"{e}: {fmt(m)} [{fmt(lo)}; {fmt(hi)}]" for e, m, lo, hi, _ in h1),
                "confirmed" if all(x[4] for x in h1) else "not confirmed (predicted)"))
    # H2: vs unfiltered (diff > 0) and vs track0 (diff >= -10), Holm over the available contrasts
    h2 = []
    pvals = []
    for e in MAIN:
        b = BASE_OF[e]
        D = M[(a.track, e, "R3", "vip9")] - M[("unfiltered", b, "R3", "vip9")]
        m, lo, hi, bs = ci(D, Cm)
        p = float(np.mean(bs <= 0))
        h2.append((f"{e} − base {b}", m, lo, hi, p, "> 0"))
        pvals.append(p)
        t0 = [(t, e2) for (t, e2) in t0ents if e2.endswith(b)]
        if t0:
            D2 = M[(a.track, e, "R3", "vip9")] - M[(t0[0][0], t0[0][1], "R3", "vip9")]
            m2, lo2, hi2, bs2 = ci(D2, Cm)
            p2 = float(np.mean(bs2 <= -10))
            h2.append((f"{e} − track0 ({t0[0][1]}) ≥ −10", m2, lo2, hi2, p2, "≥ −10"))
            pvals.append(p2)
    if pvals:
        order = np.argsort(pvals)
        adj = np.empty(len(pvals))
        k = len(pvals)
        running = 0.0
        for rank, i in enumerate(order):
            running = max(running, min(1.0, pvals[i] * (k - rank)))
            adj[i] = running
        h2ok = all(adj[i] < 0.05 for i in range(k))
        ver.append(("H2 better than the base (and not inferior to track0), Holm", "; ".join(
            f"{n}: {fmt(m)} [{fmt(lo)}; {fmt(hi)}], p_Holm={adj[i]:.4f}" for i, (n, m, lo, hi, p, s) in enumerate(h2)),
                    "confirmed" if h2ok else "not confirmed"))
    # H3
    h3 = [(e, *ci(M[(a.track, e, "R3", "vip9")], Cm)[:3]) for e in MAIN]
    ver.append(("H3 non-inferiority vs abstaining: CI within [-10, +10]", "; ".join(f"{e}: [{fmt(lo)}; {fmt(hi)}]" for e, m, lo, hi in h3),
                "confirmed" if all(lo >= -10 and hi <= 10 for e, m, lo, hi in h3) else "not confirmed"))
    # H4
    e = "t2_T5_x"
    Da = M[(a.track, e, "R1", "vip9")] - M[(a.track, e, "R2", "vip9")]
    Db = M[(a.track, e, "R3", "vip9")] - M[(a.track, e, "R2", "vip9")]
    ma, loa, hia, bsa = ci(Da, Cm)
    mb, lob, hib, bsb = ci(Db, Cm)
    pa, pb = float(np.mean(bsa >= 0)), float(np.mean(bsb >= 0))
    pf = {env: np.nanmean([x.get("passive_entry_fill", np.nan) for x in filt[(a.track, e, env)]]) if filt[(a.track, e, env)] else np.nan for env in ENVS}
    ver.append(("H4(a) t2_T5_x: net(R1) - net(R2) < 0", f"{fmt(ma)} [{fmt(loa)}; {fmt(hia)}], p={pa:.4f}; passive fill R1 {pf['R1']:.3f} / R2 {pf['R2']:.3f}",
                "confirmed (predicted)" if hia < 0 else "not confirmed"))
    ver.append(("H4(b) t2_T5_x: net(R3) - net(R2) < 0", f"{fmt(mb)} [{fmt(lob)}; {fmt(hib)}], p={pb:.4f}; passive fill R3 {pf['R3']:.3f}",
                "confirmed" if hib < 0 else "not confirmed (predicted: R3 ~ R2)"))
    # H5
    e = "t2_T5_r1"
    D1 = M[(a.track, e, "R2", "vip9")] - M[(a.track, e, "R1", "vip9")]
    D2 = M[(a.track, e, "R3", "vip9")] - M[(a.track, e, "R1", "vip9")]
    m1, lo1, hi1, _ = ci(D1, Cm)
    m2, lo2, hi2, _ = ci(D2, Cm)
    ver.append(("H5 t2_T5_r1: |D(R2-R1)|, |D(R3-R1)| <= 10 (CI contained)", f"R2−R1 {fmt(m1)} [{fmt(lo1)}; {fmt(hi1)}]; R3−R1 {fmt(m2)} [{fmt(lo2)}; {fmt(hi2)}]",
                "confirmed" if (lo1 >= -10 and hi1 <= 10 and lo2 >= -10 and hi2 <= 10) else "not confirmed"))
    # H6: Spearman over the 5 entries, R2 vs R3 (point estimate + bootstrap)
    A = np.array([np.nanmean(M[(a.track, e, "R2", "vip9")]) for e in BASE_OF])
    Bv = np.array([np.nanmean(M[(a.track, e, "R3", "vip9")]) for e in BASE_OF])
    rho = R.spearman(A, Bv)
    ver.append(("H6 rho(R2, R3) over the 5 entries (descriptive)", f"rho = {rho:.2f}", ">= 0.8" if rho >= 0.8 else "< 0.8"))
    L.append("| Hypothesis | Result | Verdict |")
    L.append("|---|---|---|")
    for h, res, v in ver:
        L.append(f"| {h} | {res} | **{v}** |")
    L.append("")
    # ---- 3. activity --------------------------------------------------------------------------------------------
    L.append("## 3. Activity and passive fills (means per window)\n")
    L.append("| Entry | Environment | Events | Accepted | Rate | Passive entries | Passive fill |")
    L.append("|---|---|---|---|---|---|---|")
    for e in BASE_OF:
        for env in ENVS:
            fs = filt[(a.track, e, env)]
            if not fs:
                continue
            g = lambda k: np.nanmean([x.get(k, np.nan) for x in fs])
            L.append(f"| {e} | {env} | {g('events'):.0f} | {g('accepted'):.1f} | {g('accept_rate'):.4f} | {g('passive_entries'):.1f} | {g('passive_entry_fill'):.3f} |")
    L.append("")
    # ---- 4. transfer table (same entry across envs, VIP9 and zero) -------------------------------------------------
    L.append("## 4. Transfer: the same policy in each environment (mean net per window)\n")
    L.append("| Entry | Fee | " + " | ".join(ENVS) + " |")
    L.append("|---|---|" + "---|" * len(ENVS))
    for e in ("t2_T5_x", "t2_T5_r1"):
        for f in ("vip9", "zero", "lp_rebate"):
            L.append(f"| {e} | {f} | " + " | ".join(fmt(ci(M[(a.track, e, env, f)], Cm)[0]) for env in ENVS) + " |")
    L.append("")
    L.append("## 5. Reading\n")
    L.append("[To be written from the tables above: null result (H1), equivalence with abstaining (H2-H3), transfer "
             "(H4-H5) and agreement (H6); compare with DISENO.md section 5.]\n")
    Path(a.out).write_text("\n".join(L))
    print(json.dumps({"status": "written", "verdicts": [(h, v) for h, _, v in ver]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
