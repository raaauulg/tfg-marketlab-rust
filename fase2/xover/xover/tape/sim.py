"""Reads the tape written by the R3 bridge into a MarketTape.

Input: `<run>/tape/*.i64` (little-endian int64 matrices) plus `meta.json`, written by the Rust crate
`fase2/xover/bridge` (src/tape.rs). A `record: full` run (R3-shadow) gives the book; a `light` run gives only l1
(used for markouts of R3 fills). Library module, no CLI."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from .tape import MarketTape, from_arrays


def _rows(path: Path, ncol: int) -> np.ndarray:
    if not path.exists() or path.stat().st_size == 0:
        return np.zeros((0, ncol), dtype=np.int64)
    return np.fromfile(path, dtype="<i8").reshape(-1, ncol)


def read_light(run_dir: Path) -> dict:
    """Light tape of a run: {meta, l1 (n, 5), trades (n, 5), perp (n, 3)} as raw int64 matrices (see the bridge crate
    for column meaning; trades[:, 4] == 0 marks market trades, i.e. not the bridge agent's own)."""
    d = Path(run_dir) / "tape"
    meta = json.loads((d / "meta.json").read_text())
    l1 = _rows(d / "l1.i64", 5)
    tr = _rows(d / "trades.i64", 5)
    return {"meta": meta, "l1": l1, "trades": tr, "perp": _rows(d / "perp.i64", 3)}


def read_full(run_dir: Path, window: str, seed: int, duration_ns: int, step_ns: int = 100_000_000) -> MarketTape:
    """Full tape (book, market trades, perp prints) of an R3-shadow run, truncated to `duration_ns`, as a MarketTape
    with source "sim". Raises ValueError if the run was recorded in light mode."""
    d = Path(run_dir) / "tape"
    meta_in = json.loads((d / "meta.json").read_text())
    if not meta_in.get("full"):
        raise ValueError(f"{run_dir}: tape was recorded in light mode")
    n = duration_ns // step_ns
    bk = _rows(d / "book.i64", 4)
    bk = bk[bk[:, 0] <= n]
    tr = _rows(d / "trades.i64", 5)
    tr = tr[(tr[:, 4] == 0) & (tr[:, 0] < duration_ns)][:, :4]
    pp = _rows(d / "perp.i64", 3)
    pp = pp[pp[:, 0] < duration_ns]
    meta = {"source": "sim", "window": window, "seed": seed, "n_steps": int(n), "step_ns": step_ns,
            "provenance": {"run_dir": str(run_dir), "bridge_meta": meta_in}}
    return from_arrays(meta, bk, tr, pp)
