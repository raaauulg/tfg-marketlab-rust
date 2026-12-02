"""Real-data tape builder: Binance BTCUSDT spot capture (snapshots + 100 ms depth diffs + trades) and the perp
aggTrades archive -> MarketTape of one 6 h window. Entry point: `build_window(token)`; CLI: tools/build_real_tape.py.

Input locations (market data is not redistributed with the repository; environment overrides):
  XOVER_SPOT_VIEW   directory of the spot capture for BTCUSDT: {depth,trades}/date=YYYY-MM-DD/hour=HH/part-*.parquet and
                    snapshots/date=*/hour=*/*.parquet (default: $XOVER_DATA/raw/binance/spot/BTCUSDT);
  XOVER_PERP_DIRS   os.pathsep-separated directories holding the perp archive files BTCUSDT-aggTrades-YYYY-MM-DD.zip
                    (default: $XOVER_DATA/perp).

Book reconstruction (Binance diff-depth rules, as the capture's PACK recipe and the author's real_l1.py):
* start from the latest snapshot received <= window start if it is at most 26 h old, else cold start (empty book)
  2 h before the start; events are applied in first_update_id order; an event is continuous if U = prev_u + 1;
* an id gap: resync on a snapshot whose last_update_id falls inside the event range if there is one, otherwise cold
  restart (clear, keep applying diffs). After a cold (re)start the book is flagged INVALID for COLD_VALID_S;
* the state observed at step k is every event with event_time < t_k (label k = floor(rel / 100 ms) + 1).
Trades: stamp = trade_time_ms, aggressor = -1 if buyer_is_maker else +1. Perp: aggTrades transact_time (ms).
SEALING CONTROL: nothing at or after SEAL = 2026-11-08T00:00Z is ever opened (hard rule, asserted). Data from that
instant onward is held out of the study. The control acts at three points: `_hours` raises if an hourly partition at or
after SEAL is requested, `build_window` raises if a window would end after SEAL, and `load_snapshots` skips snapshot
partitions dated 2026-11-08 and 2026-11-09. Read margins beyond a window end are clipped at SEAL (`_files`).
"""
from __future__ import annotations

import bisect
import datetime as dt
import glob
import io
import os
import zipfile
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.csv as pacsv
import pyarrow.parquet as pq

from ..campaign.study import DATA
from ..units import STEP_NS
from .tape import from_arrays

VIEW = Path(os.environ.get("XOVER_SPOT_VIEW") or DATA / "raw" / "binance" / "spot" / "BTCUSDT")
PERP_DIRS = ([Path(d) for d in os.environ["XOVER_PERP_DIRS"].split(os.pathsep) if d]
             if os.environ.get("XOVER_PERP_DIRS") else [DATA / "perp"])
SEAL = dt.datetime(2026, 11, 8, tzinfo=dt.timezone.utc)
SNAP_MAX_AGE_H = 26
COLD_LEAD_H = 2
COLD_VALID_S = 600
WINDOW_H = 6


def window_start(token: str) -> dt.datetime:
    """UTC start of the window named by `token` (format YYYYMMDDTHHZ)."""
    return dt.datetime.strptime(token, "%Y%m%dT%HZ").replace(tzinfo=dt.timezone.utc)


def _ms(d: dt.datetime) -> int:
    return int(d.timestamp() * 1000)


def _hours(a: dt.datetime, b: dt.datetime):
    t = a.replace(minute=0, second=0, microsecond=0)
    while t < b:
        if t >= SEAL:
            raise RuntimeError("refusing to open sealed data (>= 2026-11-08)")
        yield t
        t += dt.timedelta(hours=1)


def _files(kind: str, a: dt.datetime, b: dt.datetime):
    b = min(b, SEAL)      # read margins past a window end are clipped at the seal (window 20261107T18Z ends at it)
    out = []
    for h in _hours(a, b):
        out += sorted(glob.glob(f"{VIEW}/{kind}/date={h:%Y-%m-%d}/hour={h:%H}/part-*.parquet"))
    return out


def _levels(col):
    col = col.combine_chunks() if isinstance(col, pa.ChunkedArray) else col
    flat = pc.list_flatten(col)
    lens = pc.list_value_length(col).fill_null(0).to_numpy(zero_copy_only=False)
    off = np.concatenate(([0], np.cumsum(lens))).astype(np.int64)
    p = pc.round(pc.multiply(pc.cast(pc.struct_field(flat, "price"), pa.float64()), 100.0)).cast(pa.int64()).to_numpy(zero_copy_only=False)
    q = pc.round(pc.multiply(pc.cast(pc.struct_field(flat, "qty"), pa.float64()), 1e5)).cast(pa.int64()).to_numpy(zero_copy_only=False)
    return off, p, q


def load_snapshots():
    """Index of the order-book snapshots of the capture as sorted (last_update_id, recv_ms, file, row). Snapshots dated
    on or after the seal are never listed."""
    snaps = []
    for f in sorted(glob.glob(f"{VIEW}/snapshots/date=*/hour=*/*.parquet")):
        if "date=2026-11-08" in f or "date=2026-11-09" in f:
            continue
        t = pq.read_table(f, columns=["last_update_id", "recv_ns"])
        for i in range(t.num_rows):
            snaps.append((int(t["last_update_id"][i].as_py()), int(t["recv_ns"][i].as_py()) // 1_000_000, f, i))
    snaps.sort()
    return snaps


def snap_book(f, row):
    """Bids and asks ({price_ticks: qty_lots}) of one snapshot row."""
    t = pq.read_table(f).slice(row, 1)
    out = []
    for c in ("bids", "asks"):
        off, p, q = _levels(t[c])
        out.append({int(a): int(b) for a, b in zip(p, q) if b > 0})
    return out


def build_window(token: str, snaps=None) -> "MarketTape":
    """MarketTape of one 6 h window from the capture (book reconstruction rules in the module docstring)."""
    s = window_start(token)
    e = s + dt.timedelta(hours=WINDOW_H)
    if e > SEAL:
        raise RuntimeError("window reaches sealed data")
    s_ms, e_ms = _ms(s), _ms(e)
    snaps = snaps if snaps is not None else load_snapshots()
    Ls = [x[0] for x in snaps]
    prior = [x for x in snaps if x[1] <= s_ms]
    prov = {"window": token, "gaps": [], "resyncs": []}
    if prior and s_ms - prior[-1][1] <= SNAP_MAX_AGE_H * 3600_000:
        snap = max(prior, key=lambda x: x[1])
        origin = dt.datetime.fromtimestamp(snap[1] / 1000, dt.timezone.utc)
        bids, asks = snap_book(snap[2], snap[3])
        prev_u = snap[0]
        need_sync = True
        cold_since = None
        prov["start"] = {"snapshot_L": snap[0], "recv_ms": snap[1]}
    else:
        origin = s - dt.timedelta(hours=COLD_LEAD_H)
        bids, asks = {}, {}
        prev_u = None
        need_sync = False
        cold_since = _ms(origin)
        prov["start"] = {"cold_ms": cold_since}
    STEP_MS = STEP_NS // 1_000_000
    n = (e_ms - s_ms) // STEP_MS
    rows = []                         # (k, side, price, qty)
    invalid = []                      # [a_ms, b_ms) intervals with an unusable book
    emitted = False
    gap_open = None
    last_em = None

    def emit_full(k):
        rows.append((k, 0, 0, 0))
        for p, q in bids.items():
            rows.append((k, 1, p, q))
        for p, q in asks.items():
            rows.append((k, -1, p, q))

    for f in _files("depth", origin, e + dt.timedelta(minutes=2)):
        t = pq.read_table(f, columns=["event_time_ms", "first_update_id", "final_update_id", "bids", "asks"])
        if t.num_rows == 0:
            continue
        et = t["event_time_ms"].to_numpy()
        fu = t["first_update_id"].to_numpy()
        lu = t["final_update_id"].to_numpy()
        boff, bp, bq = _levels(t["bids"])
        aoff, ap, aq = _levels(t["asks"])
        for i in np.argsort(fu, kind="stable"):
            U, u, em = int(fu[i]), int(lu[i]), int(et[i])
            if em >= e_ms:
                continue
            if em < _ms(origin) and prev_u is None:
                continue
            if not emitted and em >= s_ms:
                emit_full(0)                       # state at t = 0 (events before the start)
                emitted = True
            if prev_u is not None:
                if u <= prev_u:
                    continue
                if need_sync:
                    if not (U <= prev_u + 1 <= u):
                        if U > prev_u + 1:
                            pass                   # snapshot older than the stream: treat as a gap below
                        else:
                            continue
                    need_sync = False
                if U > prev_u + 1:                 # id gap
                    prov["gaps"].append([prev_u, U, em])
                    k = bisect.bisect_left(Ls, U - 1)
                    if k < len(Ls) and Ls[k] <= u - 1:
                        bids, asks = snap_book(snaps[k][2], snaps[k][3])
                        prov["resyncs"].append(["snapshot", Ls[k], em])
                        cold_since = None
                    else:
                        bids, asks = {}, {}
                        cold_since = em
                        prov["resyncs"].append(["cold", em])
                    if emitted:
                        emit_full(max(0, (em - s_ms) // STEP_MS + 1))
                    if gap_open is None:
                        gap_open = last_em if last_em is not None else em
            if cold_since is not None and gap_open is None:
                gap_open = cold_since
            b0, b1, a0, a1 = boff[i], boff[i + 1], aoff[i], aoff[i + 1]
            k = (em - s_ms) // STEP_MS + 1 if em >= s_ms else None
            for j in range(b0, b1):
                p, q = int(bp[j]), int(bq[j])
                if q == 0:
                    bids.pop(p, None)
                else:
                    bids[p] = q
                if k is not None:
                    rows.append((k, 1, p, q))
            for j in range(a0, a1):
                p, q = int(ap[j]), int(aq[j])
                if q == 0:
                    asks.pop(p, None)
                else:
                    asks[p] = q
                if k is not None:
                    rows.append((k, -1, p, q))
            prev_u = u
            last_em = em
            if gap_open is not None and (cold_since is None or em - cold_since >= COLD_VALID_S * 1000):
                invalid.append([gap_open, em if cold_since is None else cold_since + COLD_VALID_S * 1000])
                gap_open, cold_since = None, None
    if not emitted:
        emit_full(0)
    if gap_open is not None:
        invalid.append([gap_open, e_ms])
    valid = np.ones(n + 1, dtype=np.uint8)
    for a, b in invalid:
        ka = max(0, (a - s_ms) // STEP_MS)
        kb = min(n + 1, max(0, (b - s_ms) // STEP_MS + 1))
        if kb > ka:
            valid[ka:kb] = 0
    rows = [r for r in rows if r[0] <= n]
    trades = load_trades(s, e)
    perp = load_perp(s, e)
    prov["invalid_ms"] = invalid
    meta = {"source": "real", "window": token, "seed": 0, "n_steps": int(n), "step_ns": STEP_NS, "perp_rule": "collapse_ms_last",
            "t0_abs_ns": s_ms * 1_000_000, "provenance": prov}
    return from_arrays(meta, rows, trades, perp, valid)


def load_trades(s: dt.datetime, e: dt.datetime) -> np.ndarray:
    """Spot trades of [s, e) as rows (t ns since s, price ticks, lots, aggressor)."""
    s_ms, e_ms = _ms(s), _ms(e)
    parts = []
    for f in _files("trades", s - dt.timedelta(minutes=5), e + dt.timedelta(minutes=5)):
        t = pq.read_table(f, columns=["trade_id", "price", "qty", "trade_time_ms", "buyer_is_maker"])
        if t.num_rows:
            parts.append(t)
    if not parts:
        return np.zeros((0, 4), dtype=np.int64)
    t = pa.concat_tables(parts)
    tt = t["trade_time_ms"].to_numpy()
    tid = t["trade_id"].to_numpy()
    p = pc.round(pc.multiply(pc.cast(t["price"], pa.float64()), 100.0)).cast(pa.int64()).to_numpy()
    q = pc.round(pc.multiply(pc.cast(t["qty"], pa.float64()), 1e5)).cast(pa.int64()).to_numpy()
    side = np.where(t["buyer_is_maker"].to_numpy(zero_copy_only=False), -1, 1)
    m = (tt >= s_ms) & (tt < e_ms)
    tid, tt, p, q, side = tid[m], tt[m], p[m], q[m], side[m]
    _, uniq = np.unique(tid, return_index=True)          # dedupe overlapping files
    tid, tt, p, q, side = tid[uniq], tt[uniq], p[uniq], q[uniq], side[uniq]
    o = np.lexsort((tid, tt))
    return np.stack([(tt[o] - s_ms) * 1_000_000, p[o], q[o], side[o]], axis=1)


def perp_zip(day: dt.date) -> Path:
    """Path of the perp aggTrades archive of `day` (searched in PERP_DIRS)."""
    for d in PERP_DIRS:
        z = d / f"BTCUSDT-aggTrades-{day:%Y-%m-%d}.zip"
        if z.exists():
            return z
    raise FileNotFoundError(f"perp aggTrades for {day}")


def load_perp(s: dt.datetime, e: dt.datetime) -> np.ndarray:
    """Perp prints of [s, e) after the per-ms collapse of `collapse_perp`: rows (t ns since s, price ticks, aggressor)."""
    s_ms, e_ms = _ms(s), _ms(e)
    days = sorted({(s + dt.timedelta(hours=h)).date() for h in range(0, int((e - s).total_seconds() // 3600) + 1)
                   if s + dt.timedelta(hours=h) < e} | {(e - dt.timedelta(milliseconds=1)).date()})
    parts = []
    for d in days:
        with zipfile.ZipFile(perp_zip(d)) as z:
            name = z.namelist()[0]
            t = pacsv.read_csv(io.BytesIO(z.read(name)))
        tt = t["transact_time"].to_numpy()
        ids = t["agg_trade_id"].to_numpy()
        p = np.round(t["price"].to_numpy() * 100).astype(np.int64)
        side = np.where(t["is_buyer_maker"].to_numpy(zero_copy_only=False), -1, 1)
        m = (tt >= s_ms) & (tt < e_ms)
        parts.append(np.stack([tt[m], ids[m], p[m], side[m]], axis=1))
    a = np.concatenate(parts) if parts else np.zeros((0, 4), dtype=np.int64)
    return collapse_perp(a, s_ms)


def collapse_perp(a: np.ndarray, s_ms: int) -> np.ndarray:
    """Same rule as the simulator's reference feed (marketlab-cli aggtrades.rs): rows sorted by (transact_time,
    agg_trade_id); ONE print per distinct ms with the LAST row's price and sign. a: (transact_ms, id, price, side).
    Returns (t_ns since window start, price ticks, side)."""
    if len(a) == 0:
        return np.zeros((0, 3), dtype=np.int64)
    a = a[np.lexsort((a[:, 1], a[:, 0]))]
    last = np.r_[a[1:, 0] != a[:-1, 0], True]
    a = a[last]
    return np.stack([(a[:, 0] - s_ms) * 1_000_000, a[:, 2], a[:, 3]], axis=1)
