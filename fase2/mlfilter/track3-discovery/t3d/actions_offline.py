"""Offline labels and evaluation of execution actions (interface v2) on the v2 development set.

For every event and every action in the menu, the gross PnL of the trade is computed from the harness labels:
  * market entry: `fwd_H` (mid return over H s in the signal direction; the book walk of the market order is
    approximated by exec_gross_bp - fwd_H_base for the base exit, see `walk_bp`);
  * passive entry at the touch with TTL tau (cancel on expiry): filled if `pe_R2_full_s <= tau`; entry price = touch
    at decision time; the position lasts H from the fill: gross = mid return from the decision bar to the bar
    (t_fill + H), read from the context bars (`mid`), plus half a tick (entry at the bid for a buy);
  * passive exit at the base's exit instant: filled if `px_R2_full_s <= tau_x`; otherwise converted to a market order
    on expiry (tau_x later). Approximation: the passive exit price is the touch at the exit instant (saves the book
    walk) and the gross is read from the mid at t_exit (filled) or t_exit + tau_x (converted).
Fees: per leg according to maker/taker (VIP9 1.1/2.3; lp_rebate -0.8/2.3; zero), in bp of notional.
Base occupancy is reproduced with the sequential evaluator (hold = t_fill + H, plus a 1 s lockout).

Requires the development cache (`build_matrix`) and the harness development set under `mlfcommon.data.DEV`
(`events.parquet`, `bars/`); market data is not redistributed.

    from t3d.actions_offline import ActionLabels
    L = ActionLabels("T3"); gross, hold, maker_in, maker_out = L.trade(action)  # per-event vectors (NaN = not traded)
"""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

from mlfcommon.data import DEV

from .search import CACHE, load_cache

FEE = {"vip9": (1.1, 2.3), "lp_rebate": (-0.8, 2.3), "zero": (0.0, 0.0), "retail": (10.0, 10.0)}
HOLDS = (0.5, 1.0, 2.0, 5.0, 10.0, 30.0, 60.0)

# preregistered action menu (design doc I2/I3); None = the base's own action (market/market, base exit)
MENU = {
    "A0_mkt": None,
    "A1_pas1c": {"entry": "passive", "entry_ttl_s": 1.0, "entry_expiry": "cancel"},
    "A2_pas5c": {"entry": "passive", "entry_ttl_s": 5.0, "entry_expiry": "cancel"},
    "A3_pas5m": {"entry": "passive", "entry_ttl_s": 5.0, "entry_expiry": "market"},
    "A4_mkt_h30": {"exit": "time", "hold_s": 30.0},
    "A5_mkt_h30_px5": {"exit": "time", "hold_s": 30.0, "exit_exec": "passive", "exit_ttl_s": 5.0},
    "A6_pas5c_h30_px5": {"entry": "passive", "entry_ttl_s": 5.0, "entry_expiry": "cancel", "exit": "time",
                         "hold_s": 30.0, "exit_exec": "passive", "exit_ttl_s": 5.0},
    "A7_pas10c_h60_px10": {"entry": "passive", "entry_ttl_s": 10.0, "entry_expiry": "cancel", "exit": "time",
                           "hold_s": 60.0, "exit_exec": "passive", "exit_ttl_s": 10.0},
}


class ActionLabels:
    """Per-event labels for one base (T3/T4/T5) aligned with the cached feature matrix and `EventSet`.
    `rule_env` selects which replay environment's passive-fill labels (`pe_*`, `px_*`) are used."""

    def __init__(self, base: str, rule_env: str = "R2"):
        X, es, z = load_cache(base)
        self.base, self.X, self.es, self.z = base, X, es, z
        self.n = len(X)
        self.win = z["win"].astype(int)
        self.bar = z["bar_k"].astype(int)
        self.side = z["side"].astype(float)
        self.t_ns = z["t_ns"].astype(np.int64)
        cols = ["window", "base", "eid", "t_ns", "tick_bp", "spread_ticks", "q_touch_same", "q_touch_opp",
                f"pe_{rule_env}_full_s", f"pe_{rule_env}_first_s", f"px_{rule_env}_full_s", "exec_hold_s", "exec_gross_bp",
                "fwd_5s_bp", "fwd_1s_bp"]
        t = pq.read_table(DEV / "events.parquet", columns=cols, filters=[("base", "==", base)])
        d = t.to_pydict()
        key = {(w, int(e)): i for i, (w, e) in enumerate(zip(d["window"], d["eid"]))}
        order = np.array([key[(str(z["windows"][w]), int(e))] for w, e in zip(self.win, z["eid"])])
        g = lambda c: np.array(d[c], dtype=np.float64)[order]
        self.tick_bp = g("tick_bp")
        self.pe_full = g(f"pe_{rule_env}_full_s")
        self.pe_first = g(f"pe_{rule_env}_first_s")
        self.px_full = g(f"px_{rule_env}_full_s")
        self.q_same = g("q_touch_same")
        self.q_opp = g("q_touch_opp")
        self.hold_base = z["hold_s"].astype(float)
        self.gross_base = z["gross_bp"].astype(float)               # already imputed (search.patch_labels)
        self.z0_gross = np.load(CACHE / f"{base}.npz")["gross_bp"].astype(float)
        # mid bars per window (used for the book walk of the base's market orders and for mid returns)
        self.mids = {i: np.load(DEV / "bars" / f"{w}.npz")["mid"] for i, w in enumerate(z["windows"])}

    # ---- utilities --------------------------------------------------------------------------------------------
    def mid_ret(self, dt_s: np.ndarray) -> np.ndarray:
        """Mid return (bp, signal direction) from the decision bar to the decision bar + dt_s (100 ms bars)."""
        out = np.full(self.n, np.nan)
        for wi, mid in self.mids.items():
            m = self.win == wi
            k0 = self.bar[m]
            k1 = k0 + np.round(np.nan_to_num(dt_s[m], nan=-1) * 10).astype(int)
            ok = (k1 >= 0) & (k1 < len(mid)) & np.isfinite(dt_s[m])
            r = np.full(m.sum(), np.nan)
            r[ok] = self.side[m][ok] * (mid[k1[ok]] / mid[k0[ok]] - 1.0) * 1e4
            out[m] = r
        return out

    def walk_bp(self) -> np.ndarray:
        """Book-walk cost (bp) of the base trade (market entry + market exit), estimated as the mid return at exit
        minus the realized gross (>= 0 on average; NaN if the exit is open)."""
        r = self.mid_ret(self.hold_base)
        w = r - self.gross_base
        unpriced = np.isfinite(self.hold_base) & (self.gross_base == 0.0) & np.isnan(self.z0_gross)
        return np.where(unpriced, np.nan, w)

    # ---- PnL per action -------------------------------------------------------------------------------------------
    def trade(self, action: dict | None, walk_entry: np.ndarray | None = None):
        """Return (gross, hold_s, maker_in, maker_out): gross per trade (bp of the clip notional, NaN = not traded),
        duration from decision to close (s), and the maker indicator per leg. `walk_entry` (bp) is the book-walk
        cost paid by a market entry (default: half of the base's total walk)."""
        a = action or {}
        n = self.n
        if not a:                                        # base action: exact harness labels
            return self.gross_base.copy(), self.hold_base.copy(), np.zeros(n), np.zeros(n)
        if walk_entry is None:
            w = self.walk_bp()
            w = np.where(np.isfinite(w), w, np.nanmedian(w))        # unpriceable walk -> median of the priceable ones
            half_walk = w / 2.0
        else:
            half_walk = walk_entry
        half_walk = np.clip(half_walk, 0.0, None)
        entry_pass = a.get("entry", "market") == "passive"
        ttl = float(a.get("entry_ttl_s", 1.0))
        expiry = a.get("entry_expiry", "cancel")
        exit_rule = a.get("exit", "base")
        exit_pass = a.get("exit_exec", "market") == "passive"
        ttl_x = float(a.get("exit_ttl_s", 1.0))
        # entry time (from decision) and entry price relative to the decision mid
        t_in = np.zeros(n)
        maker_in = np.zeros(n)
        active = np.ones(n, bool)
        entry_cost = half_walk.copy()                   # market: pays the book walk
        if entry_pass:
            filled = np.isfinite(self.pe_full) & (self.pe_full <= ttl)
            maker_in[filled] = 1.0
            t_in[filled] = self.pe_full[filled]
            entry_cost[filled] = -0.5 * self.tick_bp[filled]      # buy at the bid: half a tick better than the mid
            if expiry == "market":
                t_in[~filled] = ttl
                entry_cost[~filled] = half_walk[~filled]
            else:
                active &= filled
        # exit
        if exit_rule == "base":
            H = self.hold_base.copy()                   # from the decision (market entry) or from the fill
            t_x = np.where(entry_pass, t_in + np.nan_to_num(H, nan=np.nan), H)
            active &= np.isfinite(t_x)
        else:
            H = float(a.get("hold_s", 5.0))
            t_x = t_in + H
        maker_out = np.zeros(n)
        exit_cost = half_walk.copy()
        t_close = t_x.copy()
        if exit_pass:
            # the px_* label refers to the base's exit; other exits are approximated with the same distribution
            fx = np.isfinite(self.px_full) & (self.px_full <= ttl_x)
            maker_out[fx] = 1.0
            exit_cost[fx] = -0.5 * self.tick_bp[fx]
            t_close = np.where(fx, t_x + self.px_full, t_x + ttl_x)
        gross = self.mid_ret(np.where(active, t_close, np.nan)) - entry_cost - exit_cost
        gross[~active] = np.nan
        return gross, np.where(active, t_close, np.nan), maker_in, maker_out

    def net(self, gross, maker_in, maker_out, fee: str) -> np.ndarray:
        """Net PnL (bp): gross minus the per-leg fee (maker or taker rate of the `FEE` table)."""
        mk, tk = FEE[fee]
        f_in = np.where(maker_in > 0, mk, tk)
        f_out = np.where(maker_out > 0, mk, tk)
        return gross - f_in - f_out

    def policy(self, accept: np.ndarray, action: dict | None, fee: str = "vip9"):
        """Net PnL per window under the occupancy rule for an acceptance mask and an action."""
        gross, hold, mi, mo = self.trade(action)
        net = self.net(gross, mi, mo, fee)
        es = self.es
        # sequential evaluator over the EventSet order
        from .evaluate import policy_pnl
        acc = accept & np.isfinite(net)
        h = np.where(np.isfinite(hold), np.round(np.nan_to_num(hold) * 1e9), -1).astype(np.int64)
        o = es.order
        pnl, cnt = policy_pnl(es.win, es.t, h[o], np.nan_to_num(net)[o], acc[o].astype(np.bool_), es.n_win, es.lockout_ns,
                              np.isfinite(net)[o])
        return pnl, cnt, gross, net, hold
