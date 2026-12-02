"""Counterfactual round-trip rewards from the event files (R2 market-order model: walk the visible book at the
decision step; latency 2 ms means the same 100 ms book; the propagator term is negligible at 0.1 BTC).

Conventions (xover.analysis.metrics): PnL in bp of the reference notional ref = clip x mid(600 s); a round trip is
entry at step k (price buy_px[k] for a buy, sell_px[k] for a sell) and exit at step kx; fees are per side on the
traded notional. End of window: xover liquidates from duration - 5 s, so exits are capped at the last step before
that; events too close to the end get no reward (nan) and are treated as "skip".

    r_gross(ev, kx) : gross bp of ref for every event given its exit step
    exit_steps(ev, H_s, reversal) : exit step = k + 10 H (or the first base reversal if earlier)
    emulate_taker(ev, sig, H_s, reversal, lockout_s) : one-position cadence of the xover Taker on the event stream
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

import common as C

LIQ_STEPS = 50                     # 5 s liquidation lead
START_K = 6000                     # 600 s warm-up (can_trade false before)
HORIZONS_S = (1, 2, 5, 10, 30, 60, 120, 300, 600)
CLIP = 10_000


def load_events(token: str, root: Path = C.RUNS / "events") -> dict:
    C.check_dev(token)
    z = np.load(root / f"{token}.npz", allow_pickle=False)
    d = {k: z[k] for k in z.files if k != "meta"}
    d["meta"] = json.loads(bytes(z["meta"]).decode())
    d["token"] = token
    d["ref_mid"] = float(d["mid"][START_K]) if np.isfinite(d["mid"][START_K]) else float(np.nanmean(d["mid"][START_K:START_K + 600]))
    d["last_k"] = len(d["mid"]) - 1 - LIQ_STEPS
    return d


def entry_px(ev: dict, k, side):
    return np.where(side > 0, ev["buy_px"][k], ev["sell_px"][k])


def exit_px(ev: dict, kx, side):
    return np.where(side > 0, ev["sell_px"][kx], ev["buy_px"][kx])


def exit_steps(ev: dict, H_s: float, reversal: bool) -> np.ndarray:
    k = ev["ev_k"]
    kx = k + int(round(H_s * 10))
    if reversal:
        tr = ev["ev_trev_k"]
        kx = np.where((tr > 0) & (tr < kx), tr, kx)
    return kx


def r_gross(ev: dict, kx: np.ndarray, fee_name: str | None = None) -> np.ndarray:
    """Gross (or net at `fee_name`) PnL of one clip round trip, bp of ref; nan where it cannot be priced."""
    k, side = ev["ev_k"], ev["ev_side"].astype(np.float64)
    ok = (kx <= ev["last_k"]) & (k >= START_K)
    kxc = np.minimum(kx, ev["last_k"])
    pe = entry_px(ev, k, side)
    px = exit_px(ev, kxc, side)
    ref = ev["ref_mid"]
    pnl = side * (px - pe) / ref * 1e4            # bp of ref (clip cancels)
    if fee_name:
        pnl = pnl - C.FEES[fee_name]["taker_bp"] * (pe + px) / ref
    pnl = np.where(ok & np.isfinite(pe) & np.isfinite(px), pnl, np.nan)
    return pnl


def horizon_table(ev: dict, horizons=HORIZONS_S, reversal: bool = False) -> np.ndarray:
    """(n_events, len(horizons)) gross bp for fixed horizons (optionally cut by the base reversal rule)."""
    return np.stack([r_gross(ev, exit_steps(ev, h, reversal)) for h in horizons], axis=1)


def emulate_taker(ev: dict, sig: int, H_s: float, reversal: bool, lockout_s: float = 1.0, take=None) -> dict:
    """Sequential one-position emulation of the Taker on the event stream of signal `sig`.
    take: optional boolean mask (same length as events) = policy decision per event (None = take all)."""
    idx = np.where(ev["ev_sig"] == sig)[0]
    kx_all = exit_steps(ev, H_s, reversal)
    g = r_gross(ev, kx_all)
    fee = r_gross(ev, kx_all, "vip9")
    free_k = -1
    n_rt, gross, net = 0, 0.0, 0.0
    for j in idx:
        k = ev["ev_k"][j]
        if k < free_k or k < START_K or not np.isfinite(g[j]):
            continue
        if take is not None and not take[j]:
            free_k = k + int(lockout_s * 10)          # a skip costs the same lockout as an exit
            continue
        n_rt += 1
        gross += g[j]
        net += fee[j]
        free_k = kx_all[j] + 1 + int(lockout_s * 10)
    return {"n_rt": n_rt, "gross_bp": gross, "net_bp_vip9": net}
