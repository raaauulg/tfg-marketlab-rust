#!/usr/bin/env python3
"""Build the intensity-coupling file (schema `intensity_coupling/1`) of one replay window from aggTrades zips.

This is the procedure used for the windows of the C99H1 reference model. One multiplier per second of simulated
time (t = 0 is `--window-start`):

    n_W(b)   = rows in [ws + b s - W, ws + b s)        causal: the W seconds before the cell
    Lambda   = rows per second in [ws, ws + duration)
    x_b      = min(cap, ((n_W(b) + 0.5) / (Lambda * W + 0.5)) ** beta)
    m_ppm[b] = floor(x_b / mean(x) * 1e6 + 0.5)

The normalisation by the mean over the window is a window constant: it uses the whole window, including its
future (a declared convention of the reference model). The zips must cover [ws - W, ws + duration); the reader
stops at the end of the window and keeps no row outside [ws - W, ws + duration). The output is deterministic, so
its sha256 can be pinned in a configuration.

Standard library only. Example (the 21 September 2026 12Z window of the reference model, 6 hours):

  scripts/download_aggtrades.sh 2026-09-21
  python3 scripts/make_intensity.py --zip data/replay/binance-um-aggtrades/BTCUSDT-aggTrades-2026-09-21.zip \
      --window-start 2026-09-21T12:00:00Z --hours 6 \
      --out data/replay/intensity/BTCUSDT-20260921T12Z.json
"""
from __future__ import annotations

import argparse
import bisect
import datetime as dt
import hashlib
import io
import json
import math
import zipfile
from pathlib import Path


def read_times_ms(zips: list[Path], lo_ms: int, hi_ms: int) -> list[int]:
    """`transact_time` (ms) of the rows in [lo_ms, hi_ms), in file order (the archive is sorted by time)."""
    out: list[int] = []
    for zpath in zips:
        with zipfile.ZipFile(zpath) as z:
            (member,) = z.namelist()
            with io.TextIOWrapper(z.open(member), encoding="ascii") as f:
                header = f.readline().strip().split(",")
                if "transact_time" in header:
                    col = header.index("transact_time")
                else:  # headerless files of the archive: the sixth column is transact_time
                    col = 5
                    t = int(header[col])
                    if lo_ms <= t < hi_ms:
                        out.append(t)
                for line in f:
                    t = int(line.split(",", col + 1)[col])
                    if t >= hi_ms:
                        break
                    if t >= lo_ms:
                        out.append(t)
    if any(b < a for a, b in zip(out, out[1:])):
        raise SystemExit("error: rows are not sorted by transact_time")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--zip", type=Path, action="append", required=True, help="aggTrades zip (repeat for several days)")
    ap.add_argument("--window-start", required=True, help="ISO time, for example 2026-09-21T12:00:00Z")
    ap.add_argument("--hours", type=float, required=True, help="window duration in hours")
    ap.add_argument("--window-s", type=int, default=60)
    ap.add_argument("--beta", type=float, default=0.449)
    ap.add_argument("--cap", type=float, default=2.53)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()

    ws_s = int(dt.datetime.strptime(a.window_start, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp())
    ws = ws_s * 1000
    dur_s = int(round(a.hours * 3600))
    W = a.window_s
    times = read_times_ms(a.zip, ws - W * 1000, ws + dur_s * 1000)
    if not times or times[0] >= ws - W * 1000 + 60_000 or times[-1] < ws + dur_s * 1000 - 60_000:
        raise SystemExit("error: the zips do not cover [window_start - window_s, window_start + duration)")

    def rows_before(t_ms: int) -> int:
        return bisect.bisect_left(times, t_ms)

    lam = (rows_before(ws + dur_s * 1000) - rows_before(ws)) / dur_s
    x = []
    for b in range(dur_s):
        start = ws + b * 1000
        n_w = rows_before(start) - rows_before(start - W * 1000)
        x.append(min(a.cap, ((n_w + 0.5) / (lam * W + 0.5)) ** a.beta))
    mean = math.fsum(x) / dur_s
    m_ppm = [math.floor(v / mean * 1e6 + 0.5) for v in x]
    doc = {
        "schema": "intensity_coupling/1",
        "window_start": a.window_start,
        "bin_ms": 1000,
        "window_s": W,
        "beta": a.beta,
        "cap": a.cap,
        "lambda_per_s": lam,
        "n_bins": dur_s,
        "mean_ppm": sum(m_ppm) / dur_s,
        "m_ppm": m_ppm,
        "replay_files": [{"name": z.name, "sha256": hashlib.sha256(z.read_bytes()).hexdigest()} for z in a.zip],
    }
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(doc, separators=(", ", ": ")) + "\n")
    digest = hashlib.sha256(a.out.read_bytes()).hexdigest()
    print(f"{a.out} n_bins={dur_s} lambda={lam:.4f}/s min={min(m_ppm)} max={max(m_ppm)} sha256={digest}")


if __name__ == "__main__":
    main()
