"""Offline passive-fill simulator on a (development) tape, for CV of passive entries/exits (interface v2).

It mimics the passive-fill rules of xover's replay environments (xover/env/replay.py, `Executor.match`) for ONE
post-only order of `qty` lots placed at step time `t0_ns` at `price` (ticks):
  * arrival and cancel at +latency (2 ms, R2) after the decision / expiry steps; the order lives [t0+L, t0+ttl+L);
  * R1 ("touch"): filled completely by any public print at or through the price, or when the book moves through it;
  * R2 ("queue"): queue ahead = displayed quantity at the price on arrival; prints by aggressors hitting our side at
    the price consume the queue first and fill us with the excess; prints through the price or the book moving
    through it fill the rest; displayed-quantity decreases not explained by prints are cancellations, allocated in
    front of us with weight qa^k / (qa^k + qb^k), k = 2 (the R2 rule).
Approximation (documented): the displayed quantity at the price is taken from L1 only. While the price is the best
level on our side it is exact; when the price is behind the best level the queue is left unchanged (conservative);
when the best level is worse than the price (our level vanished) the queue ahead becomes 0.
No own market impact, no depletion. The real check is `mlfcommon.devreplay` (R1/R2) and the official run (R3).

    from mlfcommon.passive import TapeIndex, sim_passive
    ti = TapeIndex(MarketTape.load(XS.TAPES / f"{window}.npz"))
    t_full, t_first, frac = sim_passive(ti, t0_ns, side=+1, price=ti.touch(k, +1), qty=10_000, ttl_s=2.0, rule="R2")
"""
from __future__ import annotations

import math

import numpy as np

STEP = 100_000_000


class TapeIndex:
    """L1 and trades of a tape in plain arrays (step k = t / 100 ms)."""

    def __init__(self, tape):
        self.l1 = np.asarray(tape.l1)
        self.valid = np.asarray(tape.valid).astype(bool)
        self.tr_t = np.asarray(tape.tr_t)
        self.tr_p = np.asarray(tape.tr_p)
        self.tr_q = np.asarray(tape.tr_q)
        self.tr_s = np.asarray(tape.tr_s)
        self.n = len(self.l1) - 1

    def touch(self, k: int, side: int):
        """Best price on our passive side at step k (bid for a buy, ask for a sell); None if empty."""
        p = self.l1[k, 0] if side > 0 else self.l1[k, 2]
        return int(p) if p > 0 else None

    def qty_at(self, k: int, side: int, price: int):
        """Displayed qty at `price` on `side` from L1: exact at the best level, None if behind it, 0 if vanished."""
        best, q = (self.l1[k, 0], self.l1[k, 1]) if side > 0 else (self.l1[k, 2], self.l1[k, 3])
        if best <= 0:
            return 0
        if best == price:
            return float(q)
        better = best > price if side > 0 else best < price
        return None if better else 0.0


def sim_passive(ti: TapeIndex, t0_ns: int, side: int, price: int, qty: int, ttl_s: float, rule: str = "R2",
                latency_ns: int = 2_000_000, queue_k: float = 2.0):
    """-> (t_full_s, t_first_s, filled_frac): seconds from t0 to the complete / first fill (NaN if none within the
    TTL) and the filled fraction at expiry. R1 has latency 0 (as xover's R1)."""
    if rule == "R1":
        latency_ns = 0
    k0 = int(t0_ns // STEP)
    arrival = t0_ns + latency_ns
    ttl_steps = int(math.ceil(ttl_s * 1e9 / STEP - 1e-9))
    end = (k0 + ttl_steps) * STEP + latency_ns
    queue = rule == "R2"
    opp0 = ti.l1[k0, 2] if side > 0 else ti.l1[k0, 0]
    if not ti.valid[k0] or (opp0 > 0 and ((side > 0 and price >= opp0) or (side < 0 and price <= opp0))):
        return math.nan, math.nan, 0.0                  # rejected (post-only would take / invalid book)
    d0 = ti.qty_at(k0, side, price)
    qa = float(d0 or 0.0) if queue else 0.0
    last_d = d0 if d0 is not None else None
    rem = qty
    t_first = math.nan
    i = int(np.searchsorted(ti.tr_t, arrival, side="left"))
    kmax = min(ti.n, k0 + ttl_steps + 1)
    for k in range(k0 + 1, kmax + 1):
        t_hi = min(k * STEP, end)
        traded_at = 0
        while i < len(ti.tr_t) and ti.tr_t[i] < t_hi and rem > 0:
            ts, p, q, s = int(ti.tr_t[i]), int(ti.tr_p[i]), int(ti.tr_q[i]), int(ti.tr_s[i])
            i += 1
            if queue:
                if s != -side:
                    continue
                if (side > 0 and p < price) or (side < 0 and p > price):
                    f = rem
                elif p == price:
                    traded_at += q
                    c = min(qa, q)
                    qa -= c
                    f = min(rem, int(q - c))
                else:
                    f = 0
            else:
                f = rem if ((side > 0 and p <= price) or (side < 0 and p >= price)) else 0
            if f > 0:
                if t_first != t_first:
                    t_first = (ts - t0_ns) / 1e9
                rem -= f
                if rem == 0:
                    return (ts - t0_ns) / 1e9, t_first, 1.0
        if k * STEP > end:
            break
        if rem > 0 and ti.valid[k]:
            opp = ti.l1[k, 2] if side > 0 else ti.l1[k, 0]
            if opp > 0 and ((side > 0 and opp <= price) or (side < 0 and opp >= price)):
                t = (k * STEP - t0_ns) / 1e9
                return t, (t_first if t_first == t_first else t), 1.0
        if queue and rem > 0:
            d1 = ti.qty_at(k, side, price)
            if d1 is not None and last_d is not None:
                c = last_d - d1 - traded_at
                if c > 0 and qa > 0:
                    qb = max(0.0, last_d - qa)
                    fa, fb = qa ** queue_k, qb ** queue_k
                    qa -= c * (fa / (fa + fb) if fa + fb > 0 else 1.0)
                qa = max(0.0, min(qa, float(d1)))
            elif d1 is not None:
                qa = min(qa, float(d1))
            last_d = d1
    return math.nan, t_first, 1.0 - rem / qty
