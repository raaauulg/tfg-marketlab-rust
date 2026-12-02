"""MarketTape: the canonical market record every replay environment reads (real data, a simulated R3-shadow run, or
synthetic data for tests). Lossless at 100 ms for the book, exact stamps for trades and perp prints.

Arrays (npz):
  bk_k, bk_s, bk_p, bk_q   book level updates; the state observed at step k (t = k * 100 ms) is the result of every
                           update with label <= k. bk_s = +1 bid, -1 ask, 0 = "clear the book" (keyframe follows).
  valid[k]                 1 if the book at step k is usable (0 during real-data id gaps until a resync).
  tr_t, tr_p, tr_q, tr_s   public spot trades (t ns since window start, price ticks, lots, aggressor +1 buy / -1 sell)
  pp_t, pp_p, pp_s         perp prints
  l1 (n_steps+1, 4)        bid, bid_qty, ask, ask_qty at each step (-1 = empty side), derived
meta (json): source, window, seed, n_steps, step_ns, t0_abs_ns (real), provenance.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from ..units import STEP_NS
from .book import LevelBook


@dataclass
class MarketTape:
    """In-memory market record (see module docstring for the array layout)."""
    meta: dict
    bk_k: np.ndarray
    bk_s: np.ndarray
    bk_p: np.ndarray
    bk_q: np.ndarray
    valid: np.ndarray
    tr_t: np.ndarray
    tr_p: np.ndarray
    tr_q: np.ndarray
    tr_s: np.ndarray
    pp_t: np.ndarray
    pp_p: np.ndarray
    pp_s: np.ndarray
    l1: np.ndarray = field(default=None)

    @property
    def n_steps(self) -> int:
        return int(self.meta["n_steps"])

    @property
    def step_ns(self) -> int:
        return int(self.meta.get("step_ns", STEP_NS))

    @property
    def duration_ns(self) -> int:
        return self.n_steps * self.step_ns

    def save(self, path: Path):
        """Write the tape as a compressed npz (atomic rename)."""
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp.npz")
        np.savez_compressed(tmp, meta=np.frombuffer(json.dumps(self.meta, sort_keys=True).encode(), dtype=np.uint8),
                            **{k: getattr(self, k) for k in ARRAYS})
        tmp.rename(path)

    @classmethod
    def load(cls, path: Path) -> "MarketTape":
        """Read a tape written by `save`."""
        z = np.load(path, allow_pickle=False)
        meta = json.loads(bytes(z["meta"]).decode())
        return cls(meta=meta, **{k: z[k] for k in ARRAYS})

    def content_hash(self) -> str:
        """sha256 over meta (without provenance) and all arrays."""
        h = hashlib.sha256(json.dumps({k: v for k, v in self.meta.items() if k != "provenance"}, sort_keys=True).encode())
        for k in ARRAYS:
            h.update(np.ascontiguousarray(getattr(self, k)).tobytes())
        return h.hexdigest()

    def step_offsets(self) -> np.ndarray:
        """off[k]:off[k+1] = book updates labelled k."""
        return np.searchsorted(self.bk_k, np.arange(self.n_steps + 2), side="left")

    def mid(self) -> np.ndarray:
        """Mid in ticks per step; nan where a side is empty or the book is invalid."""
        b, a = self.l1[:, 0].astype(float), self.l1[:, 2].astype(float)
        m = (b + a) / 2
        m[(self.l1[:, 0] < 0) | (self.l1[:, 2] < 0) | (self.valid == 0)] = np.nan
        return m


ARRAYS = ("bk_k", "bk_s", "bk_p", "bk_q", "valid", "tr_t", "tr_p", "tr_q", "tr_s", "pp_t", "pp_p", "pp_s", "l1")


def derive_l1(t: MarketTape) -> np.ndarray:
    """Replays the book updates once and returns the L1 at every step."""
    out = np.full((t.n_steps + 1, 4), -1, dtype=np.int64)
    out[:, 1] = 0
    out[:, 3] = 0
    off = t.step_offsets()
    bk = LevelBook()
    sides, prices, qtys = t.bk_s, t.bk_p, t.bk_q
    for k in range(t.n_steps + 1):
        for i in range(off[k], off[k + 1]):
            s = int(sides[i])
            if s == 0:
                bk.clear()
            else:
                bk.set(s, int(prices[i]), int(qtys[i]))
        b, bq, a, aq = bk.l1()
        if b is not None:
            out[k, 0], out[k, 1] = b, bq
        if a is not None:
            out[k, 2], out[k, 3] = a, aq
    return out


def from_arrays(meta: dict, book_rows, trades, perp, valid=None) -> MarketTape:
    """book_rows: iterable of (k, side, price, qty); trades (t, p, q, s); perp (t, p, s)."""
    br = np.asarray(book_rows, dtype=np.int64).reshape(-1, 4)
    order = np.argsort(br[:, 0], kind="stable")
    br = br[order]
    tr = np.asarray(trades, dtype=np.int64).reshape(-1, 4)
    tr = tr[np.argsort(tr[:, 0], kind="stable")]
    pp = np.asarray(perp, dtype=np.int64).reshape(-1, 3)
    pp = pp[np.argsort(pp[:, 0], kind="stable")]
    n = int(meta["n_steps"])
    v = np.ones(n + 1, dtype=np.uint8) if valid is None else np.asarray(valid, dtype=np.uint8)
    t = MarketTape(meta=dict(meta), bk_k=br[:, 0].astype(np.int32), bk_s=br[:, 1].astype(np.int8), bk_p=br[:, 2],
                   bk_q=br[:, 3], valid=v, tr_t=tr[:, 0], tr_p=tr[:, 1], tr_q=tr[:, 2], tr_s=tr[:, 3].astype(np.int8),
                   pp_t=pp[:, 0], pp_p=pp[:, 1], pp_s=pp[:, 2].astype(np.int8))
    t.l1 = derive_l1(t)
    return t
