"""Per-run metrics (docs/fase2/PREREG.md §5). Inputs: a RunResult-like dict (fills, end_pos, strategy spec) and the 100 ms
mid series of the market the run traded in (real tape, sim tape, or the R3 run's own light L1).

Fees are applied here only (strategies are fee-blind): every metric that depends on fees is computed for each
schedule of configs/fees.yaml. Prices in ticks, quantities in lots (xover.units).
"""
from __future__ import annotations

import math

import numpy as np

from ..units import LOT_BTC, NS, STEP_NS, TICK_USDT

MARKOUT_S = (1, 10, 60)


def mid_at(mid: np.ndarray, t_ns) -> np.ndarray:
    """Mid at the last 100 ms grid point <= t (forward-filled over invalid steps)."""
    k = np.clip(np.asarray(t_ns, dtype=np.int64) // STEP_NS, 0, len(mid) - 1)
    return mid[k]


def ffill(mid: np.ndarray) -> np.ndarray:
    """Forward-fill nan in a mid series (leading nans take the first finite value)."""
    m = np.asarray(mid, dtype=float).copy()
    ok = np.isfinite(m)
    if not ok.any():
        return m
    idx = np.where(ok, np.arange(len(m)), 0)
    np.maximum.accumulate(idx, out=idx)
    m = m[idx]
    first = np.argmax(ok)
    m[:first] = m[first]
    return m


def _num(fills) -> np.ndarray:
    """Fill rows [t, side, price, qty, maker, cid] -> float array with the cid column dropped (set to 0)."""
    rows = [list(r[:5]) + [0] for r in (fills or [])]
    return np.asarray(rows, dtype=np.float64).reshape(-1, 6)


def ref_notional_usdt(spec: dict, mid0_ticks: float) -> float:
    """Reference notional (USDT) of one clip of a strategy spec at the opening mid (ticks)."""
    p = spec.get("params", {})
    lots = p.get("clip_lots") or p.get("X_lots") or p.get("min_lots") or 10_000
    return lots * LOT_BTC * mid0_ticks * TICK_USDT


def run_metrics(res: dict, mid: np.ndarray, fees: dict, start_ns: int, mkt_volume_lots: float | None = None,
                perp_last: float | None = None) -> dict:
    """fees: {name: {"maker_bp", "taker_bp", "perp_maker_bp", "perp_taker_bp"}}. Two-leg strategies: the perp leg
    (res["perp_fills"], shared emulator) is added to gross/net; perp_* fields report it alone (control P0)."""
    m = ffill(mid)
    f = _num(res["fills"])
    t, side, px, q, mk = f[:, 0], f[:, 1], f[:, 2], f[:, 3], f[:, 4]
    k0 = int(start_ns // STEP_NS)
    mid0 = float(m[min(k0, len(m) - 1)])
    mid_end = float(m[-1])
    notional = px * TICK_USDT * q * LOT_BTC
    cash = float(-np.sum(side * notional))
    pos = float(np.sum(side * q))
    assert int(round(pos)) == int(res["end_pos"]), (pos, res["end_pos"])
    gross = cash + pos * LOT_BTC * mid_end * TICK_USDT
    ref = ref_notional_usdt(res["strategy"], mid0)
    pf = _num(res.get("perp_fills"))
    p_not = pf[:, 2] * TICK_USDT * pf[:, 3] * LOT_BTC
    p_pos = float(np.sum(pf[:, 1] * pf[:, 3]))
    p_gross = float(-np.sum(pf[:, 1] * p_not))
    if p_pos:
        p_gross += p_pos * LOT_BTC * float(perp_last) * TICK_USDT
    gross += p_gross
    out = {"n_fills": int(len(f)), "perp_n_fills": int(len(pf)), "perp_traded_usdt": float(p_not.sum()),
           "perp_gross_usdt": p_gross, "perp_end_pos_lots": int(round(p_pos)), "traded_usdt": float(notional.sum()), "maker_share": float(mk.mean()) if len(f) else math.nan,
           "end_pos_lots": int(res["end_pos"]), "ref_usdt": ref, "gross_usdt": gross, "gross_bp": 1e4 * gross / ref,
           "mid0": mid0}
    for name, fs in fees.items():
        fee = float(np.sum(notional * np.where(mk > 0, fs["maker_bp"], fs["taker_bp"])) / 1e4)
        pfee = float(np.sum(p_not) * fs.get("perp_taker_bp", 0.0) / 1e4)
        fee += pfee
        if len(pf):
            out[f"perp_net_usdt[{name}]"] = p_gross - pfee
        out[f"net_bp[{name}]"] = 1e4 * (gross - fee) / ref
        out[f"net_usdt[{name}]"] = gross - fee
        out[f"bp_per_trade[{name}]"] = 1e4 * (gross - fee) / (notional.sum() + p_not.sum()) if len(f) + len(pf) else math.nan
    # markouts (volume weighted, bp, from the fill price)
    for s in MARKOUT_S:
        if len(f):
            mf = mid_at(m, t + s * NS)
            mo = side * (mf - px) / px * 1e4
            out[f"markout_{s}s"] = float(np.sum(mo * q) / np.sum(q))
        else:
            out[f"markout_{s}s"] = math.nan
    # inventory path and MTM drawdown on a 1 s grid
    grid = np.arange(k0, len(m), 10)
    if len(f):
        kf = (t // STEP_NS).astype(np.int64)
        dpos = np.zeros(len(m))
        dcash = np.zeros(len(m))
        np.add.at(dpos, np.clip(kf, 0, len(m) - 1), side * q)
        np.add.at(dcash, np.clip(kf, 0, len(m) - 1), -side * notional)
        P = np.cumsum(dpos)[grid]
        C = np.cumsum(dcash)[grid]
        mtm = C + P * LOT_BTC * m[grid] * TICK_USDT
        dd = float(np.max(np.maximum.accumulate(mtm) - mtm))
        out.update({"inv_abs_mean_lots": float(np.mean(np.abs(P))), "inv_abs_max_lots": float(np.max(np.abs(P))),
                    "max_dd_bp": 1e4 * dd / ref})
    else:
        out.update({"inv_abs_mean_lots": 0.0, "inv_abs_max_lots": 0.0, "max_dd_bp": 0.0})
    if mkt_volume_lots:
        out["participation"] = float(q.sum() / mkt_volume_lots)
    return out


def exec_metrics(res: dict, mid: np.ndarray, fees: dict) -> dict:
    """Implementation shortfall (bp of arrival mid, positive = cost) of a parent order; arrival = the mid at the first
    fill's decision step is not observable here, so the arrival mid is the one at start_s (= the first tradable
    step, where every E* algorithm starts). Unexecuted remainder valued at the end mid (opportunity cost)."""
    m = ffill(mid)
    p = res["strategy"]["params"]
    X, sd = p["X_lots"], p["side"]
    f = _num(res["fills"])
    k0 = int(res.get("start_ns", 600 * NS) // STEP_NS)
    arr = float(m[k0])
    q = f[:, 3]
    px = f[:, 2]
    done = float(q.sum())
    cost = float(np.sum(q * (px - arr) * sd))
    rest = max(0.0, X - done)
    # unexecuted remainder valued at the mid 300 s after the deadline (same horizon in every environment, whatever
    # the session length: R3 execution sessions are 2700 s, replays 6 h)
    k_end = min(len(m) - 1, k0 + int((p["T_s"] + 300) * 1e9 // STEP_NS))
    cost += rest * (float(m[k_end]) - arr) * sd
    out = {"filled_frac": done / X, "is_bp": 1e4 * cost / (X * arr)}
    notional = px * TICK_USDT * q * LOT_BTC
    for name, fs in fees.items():
        fee = float(np.sum(notional * np.where(f[:, 4] > 0, fs["maker_bp"], fs["taker_bp"])) / 1e4)
        out[f"is_bp[{name}]"] = out["is_bp"] + 1e4 * fee / (X * LOT_BTC * arr * TICK_USDT)
    return out
