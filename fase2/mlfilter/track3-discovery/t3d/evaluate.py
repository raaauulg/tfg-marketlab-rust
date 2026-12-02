"""Fast evaluation of a policy over the recorded event stream (same semantics as `mlfcommon.cv.policy_pnl`): the
events of each (window, base) are traversed in time order; an accepted event occupies the base until its virtual exit
plus the lockout; events arriving while it is occupied are not offered. PnL in bp of the clip notional (= `net_bp` of
study 1), summed per window. Also holds the search objectives (`fitness`, `fitness_edge`) and `summary`.
"""
from __future__ import annotations

import numpy as np
from numba import njit


@njit(cache=True)
def policy_pnl(win: np.ndarray, t_ns: np.ndarray, hold_ns: np.ndarray, net: np.ndarray, accept: np.ndarray,
               n_win: int, lockout_ns: int, traded: np.ndarray):
    """Sequential policy evaluator (numba). Returns (pnl per window, executed trades per window).
    Times in ns; hold_ns < 0 means the exit is open (event not tradable). traded[i] = 0 for an accepted event whose
    passive entry is not filled: it occupies the base (TTL + lockout) with PnL 0 and does NOT count as a trade."""
    pnl = np.zeros(n_win)
    cnt = np.zeros(n_win, np.int64)
    cur = -1
    free_at = -1
    for i in range(len(t_ns)):
        w = win[i]
        if w != cur:
            cur = w
            free_at = -1
        if t_ns[i] < free_at:
            continue
        if accept[i]:
            h = hold_ns[i]
            if h < 0:
                continue
            pnl[w] += net[i]
            if traded[i]:
                cnt[w] += 1
            free_at = t_ns[i] + h + lockout_ns
    return pnl, cnt


class EventSet:
    """Events of one base, sorted by (window, t). Stores what is needed to evaluate policies quickly."""

    def __init__(self, win_idx: np.ndarray, t_ns: np.ndarray, hold_s: np.ndarray, net_bp: np.ndarray,
                 gross_bp: np.ndarray, windows: list, days: list, lockout_s: float = 1.0, traded: np.ndarray | None = None):
        order = np.lexsort((t_ns, win_idx))
        self.traded = (np.ones(len(t_ns), bool) if traded is None else traded.astype(bool))[order]
        self.win = win_idx[order].astype(np.int64)
        self.t = t_ns[order].astype(np.int64)
        h = hold_s[order].astype(np.float64)
        self.hold = np.where(np.isfinite(h), np.round(h * 1e9), -1).astype(np.int64)
        self.net = np.nan_to_num(net_bp[order].astype(np.float64), nan=0.0)
        self.gross = np.nan_to_num(gross_bp[order].astype(np.float64), nan=0.0)
        self.order = order
        self.windows = list(windows)
        self.days = list(days)                      # day of each window
        self.n_win = len(windows)
        self.lockout_ns = int(lockout_s * 1e9)

    def pnl(self, accept: np.ndarray):
        """accept: Boolean mask in the ORIGINAL order (reordered here). -> (pnl per window, executed trades per window)."""
        return policy_pnl(self.win, self.t, self.hold, self.net, accept[self.order].astype(np.bool_), self.n_win,
                          self.lockout_ns, self.traded)


def fitness(pnl: np.ndarray, train_mask: np.ndarray, complexity: int, lam: float = 2.0, k_se: float = 1.0) -> float:
    """Lower bound (mean - k_se standard errors) of the per-window PnL over the training windows, minus the complexity penalty lam * C."""
    p = pnl[train_mask]
    n = len(p)
    if n < 2:
        return -1e9
    m = p.mean()
    se = p.std(ddof=1) / np.sqrt(n)
    return float(m - k_se * se - lam * complexity)


def fitness_edge(pnl: np.ndarray, cnt: np.ndarray, train_mask: np.ndarray, complexity: int, mu0: float,
                 lam: float = 0.25, k: float = 100.0) -> float:
    """Layered objective: mean net PnL per executed trade (bp), shrunk towards the base mean (mu0) with k
    pseudo-trades, minus the complexity penalty lam * C. Neutral (= mu0) for the empty rule: abstaining is not rewarded."""
    n = float(cnt[train_mask].sum())
    s = float(pnl[train_mask].sum())
    return (s + k * mu0) / (n + k) - lam * complexity


def summary(pnl: np.ndarray, mask: np.ndarray) -> dict:
    """Mean, standard error, per-window Sharpe, count and fraction of positive windows of pnl[mask]."""
    p = pnl[mask]
    n = len(p)
    m = float(p.mean()) if n else float("nan")
    sd = float(p.std(ddof=1)) if n > 1 else float("nan")
    return {"mean": m, "se": sd / np.sqrt(n) if n > 1 else float("nan"), "sharpe": m / sd if sd and sd > 0 else float("nan"),
            "n": int(n), "frac_pos": float((p > 0).mean()) if n else float("nan")}
