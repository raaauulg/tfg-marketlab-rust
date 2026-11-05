#!/usr/bin/env python3
"""Write the intensity-coupling file (schema `intensity_coupling/1`) of the synthetic example data.

The multiplier series is computed from the SYNTHETIC aggTrades zip written by `make_synthetic_perp.py`
(no market data is involved):

  1. count the trades per second of the first `--hours` hours from `--window-start`;
  2. trailing rate r_t = trades in the previous `--window-s` seconds / window length (a shorter window at the
     start of the series);
  3. raw multiplier = min((r_t / lambda) ** beta, cap), where lambda is the mean per-second rate of the whole
     series;
  4. normalise to a mean of 1e6 ppm and round to integers.

`beta` and `cap` are model parameters (defaults 0.449 and 2.53, the values of the reference configuration).
Bin k covers [window_start + k s, window_start + (k + 1) s). The file covers the first hour only (the synthetic
zip covers two hours around the window start): beyond the last bin the simulator uses a multiplier of exactly 1,
so longer runs keep working with a flat intensity after that point. The loader checks `schema`, `bin_ms`,
`n_bins == len(m_ppm)` and `window_start`; every other key is informative.

Usage: make_synthetic_intensity.py [--zip PATH] [--out PATH] [--window-start ISO] [--hours H] [--beta B] [--cap C]
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import io
import json
import zipfile
from pathlib import Path

DEFAULT_ZIP = "data/synthetic-perp/BTCUSDT-aggTrades-2026-09-21.zip"
DEFAULT_OUT = "configs/c99h1/inputs/intensity.json"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zip", default=DEFAULT_ZIP)
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--window-start", default="2026-09-21T12:00:00Z")
    ap.add_argument("--hours", type=float, default=1.0)
    ap.add_argument("--window-s", type=int, default=60)
    ap.add_argument("--beta", type=float, default=0.449)
    ap.add_argument("--cap", type=float, default=2.53)
    a = ap.parse_args()

    zpath = Path(a.zip)
    t0 = int(dt.datetime.strptime(a.window_start, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())
    n_bins = int(a.hours * 3600)
    counts = [0] * n_bins
    with zipfile.ZipFile(zpath) as z:
        (member,) = z.namelist()
        reader = csv.DictReader(io.TextIOWrapper(z.open(member), encoding="ascii"))
        for row in reader:
            k = int(row["transact_time"]) // 1000 - t0
            if 0 <= k < n_bins:
                counts[k] += 1
    lam = sum(counts) / n_bins
    raw = []
    running = 0
    for k in range(n_bins):
        running += counts[k]
        if k >= a.window_s:
            running -= counts[k - a.window_s]
        width = min(k + 1, a.window_s)
        rate = running / width
        raw.append(min((rate / lam) ** a.beta, a.cap))
    mean_raw = sum(raw) / n_bins
    m_ppm = [round(r / mean_raw * 1e6) for r in raw]
    doc = {
        "schema": "intensity_coupling/1",
        "window_start": a.window_start,
        "bin_ms": 1000,
        "window_s": a.window_s,
        "beta": a.beta,
        "cap": a.cap,
        "lambda_per_s": lam,
        "n_bins": n_bins,
        "mean_ppm": sum(m_ppm) / n_bins,
        "m_ppm": m_ppm,
        "replay_files": [{"name": zpath.name, "sha256": hashlib.sha256(zpath.read_bytes()).hexdigest()}],
        "synthetic": True,
    }
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, separators=(", ", ": ")) + "\n")
    print(f"{out} n_bins={n_bins} lambda={lam:.2f}/s min={min(m_ppm)} max={max(m_ppm)} mean={doc['mean_ppm']:.1f}")


if __name__ == "__main__":
    main()
