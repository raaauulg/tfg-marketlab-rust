"""Arm rewards for the v2 action space (execution type per leg + hold), from the passive probe and the step series.

Per event (harness order: events.parquet rows of the window sorted by t_ns, base) and per arm:
  gross   bp of ref (clip x mid at 600 s): the PnL of the trade (nan = cannot be executed / priced)
  u_mk    maker-traded notional / ref  (fee = maker_bp * u_mk + taker_bp * u_tk, any fee schedule)
  u_tk    taker-traded notional / ref
  k_end   step at which the strategy is free again (exit done, or passive entry expired unfilled)
  filled  entry quantity filled / clip (0 = no trade)
Arms (ARMS_V2): entry in {M, P1, P5, P10} (market; passive TTL tau s, expiry = cancel, keep the partial fill),
exit in {M@H, P@H (passive TTL 5 s then market at expiry)}, H from the first fill (passive) or the event (market),
plus the base reversal exit with market execution for the market entry (H in {1, 5}). Unfilled passive entries:
gross 0, k_end = event + tau (the base is blocked while the order lives).
Conventions follow mlfcommon.wrapper.ManagedTrade; fills follow R2's queue model (the probe); market legs use the
walk price of the visible book at the step (R2 market-order model; latency 2 ms = same 100 ms book).

    python src/labels_v2.py --all     (needs runs/probe from probe_passive.py and runs/events from extract_events.py)

Output runs/labels_v2/<token>.npz with arrays gross, u_mk, u_tk, k_end, filled (events x arms), base, eid.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

STEP = 100_000_000
CLIP = 10_000
LIQ_STEPS = 50
START_K = 6000
EXIT_H = (1.0, 5.0, 30.0, 60.0)
MARKET_H = (1, 2, 5, 10, 30, 60, 120, 300, 600)
ARMS_V2: list[tuple] = []           # (entry, exit_kind, H)
for _H in MARKET_H:
    ARMS_V2.append(("M", "M", float(_H)))
for _H in (1.0, 5.0):
    ARMS_V2.append(("M", "Mrev", _H))
for _H in (1.0, 5.0, 30.0):
    ARMS_V2.append(("M", "P", _H))
for _e in ("P1", "P5", "P10"):
    for _H in EXIT_H:
        ARMS_V2.append((_e, "M", _H))
    for _H in EXIT_H:
        ARMS_V2.append((_e, "P", _H))
ARM_NAMES_V2 = [f"{e}-{x}{int(h)}" for e, x, h in ARMS_V2]
TTL = {"P1": 1.0, "P5": 5.0, "P10": 10.0}


def _walk(ev, k, side_exec):
    kk = np.clip(k, 0, len(ev["mid"]) - 1)
    return np.where(side_exec > 0, ev["buy_px"][kk], ev["sell_px"][kk]).astype(np.float64)


def _next_index(cond: np.ndarray) -> np.ndarray:
    """nxt[k] = smallest j >= k with cond[j] True (len(cond) if none)."""
    n = len(cond)
    idx = np.where(cond, np.arange(n), n)
    return np.minimum.accumulate(idx[::-1])[::-1]


def build(token: str, out_dir: Path, probe_dir: Path | None = None) -> dict:
    C.check_dev(token)
    probe_dir = probe_dir or (C.RUNS / "probe")
    out = out_dir / f"{token}.npz"
    if out.exists():
        return {"token": token, "status": "skip"}
    z = np.load(C.RUNS / "events" / f"{token}.npz", allow_pickle=False)
    ev = {k: z[k] for k in z.files if k != "meta"}
    pr = np.load(probe_dir / f"{token}.npz", allow_pickle=False)
    meta = json.loads(bytes(pr["meta"]).decode())
    branches = [(b, float(h)) for b, h in meta["branches"]]
    bidx = {b: j for j, b in enumerate(branches)}
    n = len(pr["eid"])
    side = pr["side"].astype(np.float64)
    k0 = pr["ev_k"].astype(np.int64)
    base = pr["base"].astype("U2")
    mid = ev["mid"].astype(np.float64)
    ref = float(mid[START_K]) if np.isfinite(mid[START_K]) else float(np.nanmean(mid[START_K:START_K + 600]))
    last_k = len(mid) - 1 - LIQ_STEPS
    A = len(ARMS_V2)
    gross = np.full((n, A), np.nan)
    u_mk = np.zeros((n, A))
    u_tk = np.zeros((n, A))
    k_end = np.full((n, A), -1, dtype=np.int64)
    filled = np.zeros((n, A))
    scale = 1e4 / (ref * CLIP)
    tradable = k0 >= START_K
    ent_t, ent_q, ent_px, ent_first = pr["ent_t"], pr["ent_q"], pr["ent_px"].astype(np.float64), pr["ent_first"]
    t0 = k0 * STEP
    # base reversal exit (T4: g sign flip, T5: imb1 sign flip) from the event extractor, keyed by (signal, step);
    # the market entry starts its clock at the event, so the per-event reversal step applies directly
    sig_of = {"T3": 0, "T4": 1, "T5": 2}
    trev_map = {}
    for s_, k_, tr_ in zip(ev["ev_sig"].astype(int), ev["ev_k"].astype(int), ev["ev_trev_k"].astype(int)):
        if tr_ > 0:
            trev_map[(s_, k_)] = tr_
    k_rev_all = np.array([trev_map.get((sig_of[str(b)], int(k)), -1) for b, k in zip(base, k0)], dtype=np.int64)

    def exit_leg(k_x, qty, kind, branch, i_ok):
        """Vectorised exit of `qty` lots (array) at step k_x (array) for events i_ok (bool mask).
        Returns cash_bp (positive when receiving), u_mk, u_tk, k_done, ok."""
        s_exec = -side
        if kind == "M":
            px = _walk(ev, k_x, s_exec)
            ok = i_ok & np.isfinite(px) & (k_x <= last_k)
            cash = -s_exec * px * qty * scale
            return cash, np.zeros(n), px * qty / (ref * CLIP), k_x, ok
        j = bidx[branch]
        sent = pr["x_ksent"][:, j] >= 0
        px_p = pr["x_px"][:, j].astype(np.float64)
        frac = np.minimum(1.0, pr["x_q"][:, j] / CLIP)
        q_p = qty * frac
        q_m = qty - q_p
        k_exp = pr["x_kexp"][:, j].astype(np.int64)
        pxm = _walk(ev, np.maximum(k_exp, 0), s_exec)
        need_m = q_m > 1e-9
        ok = i_ok & sent & np.isfinite(px_p) & (~need_m | np.isfinite(pxm)) & (np.where(need_m, k_exp, 0) <= last_k)
        cash = -s_exec * (np.nan_to_num(px_p) * q_p + np.where(need_m, np.nan_to_num(pxm) * q_m, 0.0)) * scale
        k_fill = np.where(q_p > 0, pr["x_vwap_t"][:, j] // STEP, k_exp)
        k_done = np.where(need_m, k_exp, k_fill)
        ok &= k_done <= last_k
        return cash, np.nan_to_num(px_p) * q_p / (ref * CLIP), np.where(need_m, np.nan_to_num(pxm) * q_m, 0.0) / (ref * CLIP), k_done, ok

    for a, (e, x, H) in enumerate(ARMS_V2):
        if e == "M":
            pe = _walk(ev, k0, side)
            qty = np.full(n, float(CLIP))
            k_in = k0
            ok_e = tradable & np.isfinite(pe)
            ume, ute = np.zeros(n), pe * qty / (ref * CLIP)
        else:
            tau = TTL[e]
            within = (ent_t >= 0) & ((ent_t - t0[:, None]) <= tau * 1e9)
            qty = np.minimum(float(CLIP), (ent_q * within).sum(1).astype(np.float64))
            first_ok = (ent_first >= 0) & ((ent_first - t0) <= tau * 1e9) & np.isfinite(ent_px) & (qty > 0)
            pe = ent_px
            k_in = np.where(first_ok, ent_first // STEP, k0)
            # unfilled: no trade, blocked for tau
            unf = tradable & ~first_ok
            gross[unf, a] = 0.0
            k_end[unf, a] = k0[unf] + int(tau * 10)
            ok_e = tradable & first_ok
            ume, ute = np.nan_to_num(pe) * qty / (ref * CLIP), np.zeros(n)
        entry_cash = -side * np.nan_to_num(pe) * qty * scale
        k_x = k_in + int(H * 10)
        if x == "Mrev":
            k_x = np.where(k_rev_all > 0, np.minimum(k_x, k_rev_all), k_x)
        if x in ("M", "Mrev"):
            cash_x, umx, utx, k_done, ok_x = exit_leg(k_x, qty, "M", None, ok_e)
        else:
            cash_x, umx, utx, k_done, ok_x = exit_leg(k_x, qty, "P", ("M" if e == "M" else "P", H), ok_e)
        ok = ok_e & ok_x
        gross[ok, a] = (entry_cash + cash_x)[ok]
        u_mk[ok, a] = (ume + umx)[ok]
        u_tk[ok, a] = (ute + utx)[ok]
        k_end[ok, a] = k_done[ok]
        filled[ok, a] = qty[ok] / CLIP
    out_dir.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out, eid=pr["eid"], base=base, t_ns=pr["t_ns"], side=pr["side"], ev_k=k0,
                        gross=gross.astype(np.float32), u_mk=u_mk.astype(np.float32), u_tk=u_tk.astype(np.float32),
                        k_end=k_end.astype(np.int32), filled=filled.astype(np.float32),
                        meta=np.frombuffer(json.dumps({"token": token, "arms": ARM_NAMES_V2, "ref_mid": ref}).encode(), dtype=np.uint8))
    return {"token": token, "status": "ok", "n": int(n),
            "mean_gross_by_arm": {ARM_NAMES_V2[a]: round(float(np.nanmean(gross[:, a])), 3) for a in range(A)}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("tokens", nargs="*")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--out", default=str(C.RUNS / "labels_v2"))
    ap.add_argument("--probe-dir", default=str(C.RUNS / "probe"))
    a = ap.parse_args()
    toks = a.tokens or ([p.stem for p in sorted(Path(a.probe_dir).glob("*.npz"))] if a.all else [])
    for t in toks:
        r = build(t, Path(a.out), Path(a.probe_dir))
        print(json.dumps(r), flush=True)


if __name__ == "__main__":
    main()
