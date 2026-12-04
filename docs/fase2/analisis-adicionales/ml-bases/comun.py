"""Shared helpers for the ml-bases analysis (study 2 trivial baselines and discrimination diagnostics).

Read-only access to the study-2 development set; everything written goes to experimentos/ml-bases/.
Units: bp of the base clip notional. Round-trip taker cost at VIP9: 4.6 bp.
"""
from __future__ import annotations

import os
from pathlib import Path

import numpy as np
import pandas as pd

os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")

HERE = Path(__file__).resolve().parent
RAW = HERE / "_raw"
RAW.mkdir(exist_ok=True)
MLF = Path("/data/scratch-operator/mlfilter")
EVENTS = MLF / "common/data/dev/events.parquet"
COST = 4.6            # taker/taker round trip, VIP9
COST_MAKER = 2.2      # maker/maker round trip, VIP9
B_BOOT = 2000
SEED_BOOT = 20261111
R_NULL = 2000
SEED_NULL = 20261203
QS = (0.001, 0.003, 0.01, 0.03, 0.10)
BASES = ("T3", "T4", "T5")


def load(base: str, cols=None) -> pd.DataFrame:
    """Development events of one base, track0 ordering (parquet order), rows without exec_gross_bp dropped."""
    df = pd.read_parquet(EVENTS, columns=cols, filters=[("base", "==", base)])
    assert df["window"].str[:8].max() <= "20261015", "non-development window"
    df = df[df["exec_gross_bp"].notna()].reset_index(drop=True)
    return df


# ---------------------------------------------------------------- sequential (online-gating) evaluator
class Gater:
    """Same semantics as mlfcommon.cv.policy_pnl: per window, events in time order; an event is offered if the
    base is free; an accepted event (accept & occ finite) occupies the base occ_s + lockout_s."""

    def __init__(self, df: pd.DataFrame, lockout_s: float = 1.0):
        w = df["window"].to_numpy()
        t = df["t_ns"].to_numpy(np.int64)
        self.order = np.lexsort((t, w))
        self.ws, self.ts = w[self.order], t[self.order]
        self.bounds = np.flatnonzero(np.r_[True, self.ws[1:] != self.ws[:-1], True])
        self.lock = int(lockout_s * 1e9)
        self.n = len(df)

    def run(self, accept, occ_s, value):
        """-> per-window arrays (offered, accepted, sum_value), accepted-event mask, window ids, day ids."""
        ok_s = accept[self.order] & np.isfinite(occ_s[self.order])
        occ_ns = np.where(np.isfinite(occ_s), occ_s * 1e9, 0).astype(np.int64)[self.order]
        val = np.nan_to_num(value[self.order])
        nw = len(self.bounds) - 1
        off = np.zeros(nw)
        acc = np.zeros(nw)
        sm = np.zeros(nw)
        mask_s = np.zeros(self.n, bool)
        for k in range(nw):
            a, b = self.bounds[k], self.bounds[k + 1]
            tt = self.ts[a:b]
            cand = np.flatnonzero(ok_s[a:b])
            free = -1
            blocked = 0
            for c in cand:
                if tt[c] < free:
                    continue
                mask_s[a + c] = True
                acc[k] += 1
                sm[k] += val[a + c]
                end = tt[c] + occ_ns[a + c] + self.lock
                blocked += np.searchsorted(tt, end, side="left") - (c + 1)
                free = end
            off[k] = (b - a) - blocked
        mask = np.zeros(self.n, bool)
        mask[self.order] = mask_s
        win = self.ws[self.bounds[:-1]]
        return off, acc, sm, mask, win


def gate(df: pd.DataFrame, accept: np.ndarray, occ_s: np.ndarray, value: np.ndarray, lockout_s: float = 1.0):
    """Convenience wrapper: per-window DataFrame (window, day, offered, accepted, sum) and accepted mask."""
    off, acc, sm, mask, win = Gater(df, lockout_s).run(np.asarray(accept, bool), np.asarray(occ_s, float),
                                                        np.asarray(value, float))
    return pd.DataFrame({"window": win, "day": [x[:8] for x in win], "offered": off, "accepted": acc,
                         "sum": sm}), mask


# ---------------------------------------------------------------- day-block bootstrap
class DayBoot:
    """Day-block bootstrap: a fixed set of B day-resampling weight vectors shared by every statistic (so that
    paired differences use the same replicates)."""

    def __init__(self, days: np.ndarray, B: int = B_BOOT, seed: int = SEED_BOOT):
        self.ud, self.inv = np.unique(days, return_inverse=True)
        rng = np.random.default_rng(seed)
        nd = len(self.ud)
        pick = rng.integers(0, nd, size=(B, nd))
        self.W = np.zeros((B, nd))
        for b in range(B):
            self.W[b] = np.bincount(pick[b], minlength=nd)
        self.B = B

    @property
    def n_blocks(self):
        return len(self.ud)

    def per_day(self, x: np.ndarray, mask: np.ndarray | None = None):
        m = np.ones(len(x), bool) if mask is None else mask
        return np.bincount(self.inv[m], weights=x[m], minlength=len(self.ud)), \
            np.bincount(self.inv[m], minlength=len(self.ud)).astype(float)

    def ratio(self, x, mask=None):
        """mean of x over masked events (ratio of sums); returns (est, reps)."""
        s, n = self.per_day(x, mask)
        est = s.sum() / n.sum() if n.sum() else np.nan
        with np.errstate(invalid="ignore", divide="ignore"):
            reps = (self.W @ s) / (self.W @ n)
        return est, reps

    def event_weights(self):
        return self.W[:, self.inv]          # (B, n_events) -- only for moderate n


def ci(reps):
    r = np.asarray(reps, float)
    r = r[np.isfinite(r)]
    if len(r) == 0:
        return np.nan, np.nan
    return float(np.percentile(r, 2.5)), float(np.percentile(r, 97.5))


def p_two(reps):
    r = np.asarray(reps, float)
    r = r[np.isfinite(r)]
    return float(min(1.0, 2 * min((r <= 0).mean(), (r >= 0).mean())))


# ---------------------------------------------------------------- weighted rank statistics (exact under day resampling)
def _groups(vals_sorted):
    new = np.r_[True, vals_sorted[1:] != vals_sorted[:-1]]
    gid = np.cumsum(new) - 1
    return gid, gid[-1] + 1


class RankStats:
    """Spearman(score, y) and AUC(score, label) with day-block bootstrap, computed exactly on weighted
    multisets (each event weighted by the number of times its day is drawn). Tie groups of both sorts are
    precomputed once; each replicate only needs bincounts and cumulative sums (same values as recomputing)."""

    def __init__(self, score, y, days_inv, W):
        self.s = np.asarray(score, float)
        self.y = np.asarray(y, float)
        self.inv = days_inv
        self.W = W
        self.os = np.argsort(self.s, kind="mergesort")
        self.oy = np.argsort(self.y, kind="mergesort")
        self.gs, self.ngs = _groups(self.s[self.os])
        self.gy, self.ngy = _groups(self.y[self.oy])
        # group id per event (original order)
        self.gs_ev = np.empty(len(self.s), np.int64)
        self.gs_ev[self.os] = self.gs
        self.gy_ev = np.empty(len(self.y), np.int64)
        self.gy_ev[self.oy] = self.gy

    @staticmethod
    def _midrank(g_ev, ng, w):
        gw = np.bincount(g_ev, weights=w, minlength=ng)
        before = np.r_[0.0, np.cumsum(gw)[:-1]]
        return (before + (gw + 1) / 2.0)[g_ev]

    def spearman(self, w):
        rs = self._midrank(self.gs_ev, self.ngs, w)
        ry = self._midrank(self.gy_ev, self.ngy, w)
        W = w.sum()
        ms, my = (w * rs).sum() / W, (w * ry).sum() / W
        cov = (w * (rs - ms) * (ry - my)).sum()
        return cov / np.sqrt((w * (rs - ms) ** 2).sum() * (w * (ry - my) ** 2).sum())

    def auc(self, w, lab):
        lab = np.asarray(lab, bool)
        gpos = np.bincount(self.gs_ev, weights=np.where(lab, w, 0.0), minlength=self.ngs)
        gneg = np.bincount(self.gs_ev, weights=np.where(~lab, w, 0.0), minlength=self.ngs)
        neg_before = np.r_[0.0, np.cumsum(gneg)[:-1]]
        num = (gpos * (neg_before + 0.5 * gneg)).sum()
        den = gpos.sum() * gneg.sum()
        return num / den if den > 0 else np.nan

    def boot(self, fn, *args):
        w1 = np.ones(len(self.s))
        est = fn(w1, *args)
        reps = np.array([fn(self.W[b][self.inv], *args) for b in range(self.W.shape[0])])
        return est, reps


def random_gated_null(gt, p, occ_s, value, rng, R):
    """Gross per operation of R random filters (Bernoulli(p) acceptance of every offered event) under the sequential
    evaluator, vectorised across replicas. Same distribution as drawing a Bernoulli per event and running Gater.run:
    from the current position (first event with t >= free), the next drawn acceptance comes after a Geometric(p)
    number of offered events (memoryless); events skipped by occupation are never drawn. An accepted draw on an event
    with non-finite occupation or value is not an operation (as in Gater.run) and the scan continues."""
    occ_o = np.asarray(occ_s, float)[gt.order]
    val_o = np.asarray(value, float)[gt.order]
    ok_o = np.isfinite(occ_o) & np.isfinite(val_o)
    S = np.zeros(R)
    A = np.zeros(R)
    for k in range(len(gt.bounds) - 1):
        a, b = gt.bounds[k], gt.bounds[k + 1]
        tt = gt.ts[a:b]
        okw = ok_o[a:b]
        end_add = np.where(okw, occ_o[a:b] * 1e9, 0).astype(np.int64) + gt.lock
        vw = np.where(okw, val_o[a:b], 0.0)
        n = b - a
        pos = np.zeros(R, np.int64)
        alive = np.ones(R, bool)
        while alive.any():
            j = pos + rng.geometric(p, size=R) - 1
            alive &= j < n
            jj = np.where(alive, j, 0)
            hit = alive & okw[jj]
            S += np.where(hit, vw[jj], 0.0)
            A += hit
            nxt = np.where(hit, np.searchsorted(tt, tt[jj] + end_add[jj], side="left"), jj + 1)
            pos = np.where(alive, nxt, pos)
    with np.errstate(invalid="ignore", divide="ignore"):
        return S / A
