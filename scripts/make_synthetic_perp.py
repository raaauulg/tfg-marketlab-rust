#!/usr/bin/env python3
"""Write a 100 % SYNTHETIC aggTrades zip shaped like a Binance USD-M futures daily file.

No market data is read or copied. The date in the file name (2026-09-21) is only a label so that the
file matches the replay window of the example configurations.

Process
  * price: log-normal random walk (`--vol-bps` basis points per square-root second), sampled at the
    trade instants;
  * arrivals: Poisson, with a 3-state per-second rate (Markov chain, mean sojourn about 30 s) of
    6 / 20 / 60 trades per second, multiplied by `--rate-scale`;
  * aggressor side: Markov chain with P(same side) = 0.7;
  * quantity: log-normal (median 0.02) on the 0.001 grid.

The covered span is [11:00:00, 11:00:00 + HOURS) UTC of the label day (default 2 h, enough for runs of up
to one hour from a window start at 12:00). The zip is written with a fixed member timestamp, so the same
arguments always give the same bytes.

Usage: make_synthetic_perp.py [--out DIR] [--seed N] [--rate-scale K] [--vol-bps V] [--hours H]
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import zipfile
from pathlib import Path

import numpy as np

SYMBOL, DAY = "BTCUSDT", "2026-09-21"
START_PRICE = 84846.585
MEMBER_TIMESTAMP = (2026, 9, 22, 0, 0, 0)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="data/synthetic-perp", help="output directory (default: data/synthetic-perp)")
    ap.add_argument("--seed", type=int, default=20260921)
    ap.add_argument("--start-price", type=float, default=START_PRICE)
    ap.add_argument("--vol-bps", type=float, default=0.7, help="random-walk volatility in bps per sqrt(second)")
    ap.add_argument("--rate-scale", type=float, default=1.0, help="multiplier of the three per-second trade rates")
    ap.add_argument("--hours", type=float, default=2.0, help="covered span in hours, starting at 11:00 UTC")
    a = ap.parse_args()
    rng = np.random.default_rng(a.seed)

    day0 = int(dt.datetime(2026, 9, 21, tzinfo=dt.timezone.utc).timestamp() * 1000)
    t0 = day0 + 11 * 3600_000
    secs = int(a.hours * 3600)
    rates = np.array([6.0, 20.0, 60.0]) * a.rate_scale
    P = np.array([[0.97, 0.03, 0.0], [0.015, 0.97, 0.015], [0.0, 0.05, 0.95]])
    u = rng.random(secs)
    state = np.empty(secs, dtype=np.int64)
    s = 1
    cum = np.cumsum(P, axis=1)
    for i in range(secs):
        s = int(np.searchsorted(cum[s], u[i], side="right"))
        s = min(s, 2)
        state[i] = s
    counts = rng.poisson(rates[state])
    counts[counts == 0] = 1
    n = int(counts.sum())
    sec_idx = np.repeat(np.arange(secs), counts)
    ms = t0 + sec_idx * 1000 + rng.integers(0, 1000, size=n)
    ms.sort(kind="stable")
    # the loader refuses gaps of 60 s or more; with >= 1 trade per second this cannot happen
    assert np.diff(ms).max() < 60_000
    dts = np.diff(ms, prepend=ms[0]) / 1000.0
    inc = a.vol_bps * 1e-4 * np.sqrt(dts) * rng.standard_normal(n)
    price = a.start_price * np.exp(np.cumsum(inc))
    price = np.maximum(np.round(price, 2), 1.0)
    stay = rng.random(n) < 0.7
    flips = np.where(stay, 1, -1)
    flips[0] = 1 if rng.random() < 0.5 else -1
    sign = np.cumprod(flips)  # +1: buyer is the aggressor (is_buyer_maker false)
    qty = np.maximum(np.round(rng.lognormal(np.log(0.02), 1.2, size=n), 3), 0.001)
    ids = np.arange(1, n + 1)
    name = f"{SYMBOL}-aggTrades-{DAY}"
    lines = ["agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker"]
    for i in range(n):
        lines.append(f"{ids[i]},{price[i]:.2f},{qty[i]:.3f},{ids[i]},{ids[i]},{ms[i]},{'false' if sign[i] > 0 else 'true'}")
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    zpath = out / f"{name}.zip"
    info = zipfile.ZipInfo(f"{name}.csv", date_time=MEMBER_TIMESTAMP)
    info.compress_type = zipfile.ZIP_DEFLATED
    with zipfile.ZipFile(zpath, "w") as z:
        z.writestr(info, "\n".join(lines) + "\n")
    digest = hashlib.sha256(zpath.read_bytes()).hexdigest()
    (out / f"{name}.zip.sha256.txt").write_text(f"{digest}  {name}.zip\n")
    print(f"{zpath} rows={n} sha256={digest} price[0]={price[0]} price[-1]={price[-1]} mean_rate={n / secs:.1f}/s")


if __name__ == "__main__":
    main()
