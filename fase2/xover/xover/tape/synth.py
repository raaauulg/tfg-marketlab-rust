"""Synthetic tapes for unit tests and for the analysis dry run on fake data (never used for results).

A random-walk fundamental with a perp that leads spot by `lead_ms`, a book of `levels` levels per side with random
quantities around the mid, and Poisson trades whose aggressor sign follows the next mid move with prob `info`."""
from __future__ import annotations

import numpy as np

from .tape import from_arrays


def make_tape(seed: int = 0, minutes: float = 30, p0: int = 8_000_000, vol_bp_s: float = 1.0, levels: int = 30,
              trade_rate: float = 5.0, lead_ms: int = 300, info: float = 0.6, window: str = "SYNTH"):
    """Synthetic MarketTape of `minutes` minutes (units: p0 in ticks, vol_bp_s in bp/sqrt(s), trade_rate per second)."""
    rng = np.random.default_rng(seed)
    step = 100_000_000
    n = int(minutes * 600)
    # fundamental in ticks at 100 ms
    sd = vol_bp_s * 1e-4 * p0 * np.sqrt(0.1)
    f = p0 + np.cumsum(rng.normal(0, sd, n + 1 + 50))
    lead = lead_ms // 100
    spot = np.round(f[:n + 1]).astype(np.int64)
    perp_mid = f[lead:lead + n + 1]
    rows = []
    prev_b, prev_a = {}, {}
    for k in range(n + 1):
        m = spot[k]
        bid0, ask0 = m - 1 if rng.random() < 0.5 else m, m + 1
        bids = {bid0 - i: int(rng.integers(1_000, 200_000)) for i in range(levels)}
        asks = {ask0 + i: int(rng.integers(1_000, 200_000)) for i in range(levels)}
        for side, cur, prev in ((1, bids, prev_b), (-1, asks, prev_a)):
            for p in prev:
                if p not in cur:
                    rows.append((k, side, p, 0))
            for p, q in cur.items():
                if prev.get(p) != q:
                    rows.append((k, side, p, q))
        prev_b, prev_a = bids, asks
    trades = []
    for k in range(n):
        for _ in range(rng.poisson(trade_rate * 0.1)):
            t = k * step + int(rng.integers(0, step))
            up = spot[min(k + 10, n)] >= spot[k]
            s = 1 if (rng.random() < info) == up else -1
            p = prev_a and (spot[k] + 1 if s > 0 else spot[k] - 1)
            trades.append((t, int(p), int(rng.integers(100, 50_000)), s))
    perp = []
    for k in range(n):
        for _ in range(rng.poisson(20 * 0.1)):
            t = k * step + int(rng.integers(0, step))
            perp.append((t, int(round(perp_mid[k] + rng.normal(0, 2))), 1 if rng.random() < 0.5 else -1))
    meta = {"source": "synthetic", "window": window, "seed": seed, "n_steps": n, "step_ns": step}
    return from_arrays(meta, rows, trades, perp)
