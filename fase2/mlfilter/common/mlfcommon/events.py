"""Signal events and their inputs: the feature vector at decision time and the compact 100 ms context bars.

Everything here is computed from the SDK observation (`Obs`) only, so the same code produces the development
dataset (R2 replay of calibration/pilot windows) and the online inputs of a filter in R1, R2, R3 and R3-shadow.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np

from xover.features import VECTOR, vector

BAR_NS = 100_000_000
BASES = ("T3", "T4", "T5")

# Feature vector of a signal event (order is part of the artifact contract; see fase2/mlfilter/README.md).
EXTRA = ("sig", "ofi_z05", "ti1", "ti900", "ret900", "gap05", "gap2", "vpin", "imb1_abs", "aq_rel", "bq_rel",
         "depth5_bid", "depth5_ask", "n_bars", "t_s")
FEATURES = tuple(VECTOR) + EXTRA

# Context bars (one per 100 ms; bar k = last state observed at a step with t // 100 ms == k).
CTX_F64 = ("mid", "perp_last")                     # ticks (perp: last visible print price, ticks)
CTX_F32 = ("spread", "bid_qty", "ask_qty", "imb1", "imb5", "buy_vol", "sell_vol", "n_trades", "perp_n")


def _f(d, k):
    """d[k] with None / missing -> NaN."""
    v = d.get(k, math.nan) if d else math.nan
    return v if v is not None else math.nan


def event_features(obs, base_name: str, sig: float) -> np.ndarray:
    """FEATURES at decision time (float64; NaN where history is too short)."""
    f = obs.features
    bk = obs.book
    v = vector(f)
    aq, bq = (bk.ask_qty or 0), (bk.bid_qty or 0)
    ex = [sig, _f(f.ofi_z, 0.5), _f(f.ti, 1), _f(f.ti, 900), _f(f.ret, 900),
          _f(f.perp_ret, 0.5) - _f(f.spot_ret, 0.5), _f(f.perp_ret, 2) - _f(f.spot_ret, 2), f.vpin, abs(f.imb1),
          aq / f.aq_med10 if f.aq_med10 == f.aq_med10 and f.aq_med10 > 0 else math.nan,
          bq / f.bq_med10 if f.bq_med10 == f.bq_med10 and f.bq_med10 > 0 else math.nan,
          float(bk.depth(1, 5)), float(bk.depth(-1, 5)), float(f.n_bars), obs.t / 1e9]
    return np.asarray(v + ex, dtype=np.float64)


def base_signal_stat(base, obs) -> float:
    """The continuous statistic behind the base signal (|value| > threshold fires it), signed."""
    f = obs.features
    n = base.name
    if n == "T3":
        return _f(f.ofi_z, base.p("D_s"))
    if n == "T4":
        g, v = getattr(base, "_gnow", math.nan), getattr(base, "var", math.nan)
        return g / math.sqrt(v) if v == v and v > 0 and g == g else math.nan
    if n == "T5":
        return f.imb1
    return math.nan


class ContextRecorder:
    """100 ms bars of book / flow / perp state from observations (grid independent: sub-100 ms steps update the
    current bar, a step that skips bars repeats the last state, flows are zero there)."""

    def __init__(self):
        self.cols = {c: [] for c in CTX_F64 + CTX_F32}
        self.k = -1
        self.cur = None
        self.perp_last = math.nan

    def update(self, obs):
        k = obs.t // BAR_NS
        bk = obs.book
        while self.k < k - 1:                       # bars without a step: carry the state, no flow
            self.k += 1
            self._append(self.cur, 0, 0, 0, 0)
        if obs.perp:
            self.perp_last = float(obs.perp[-1][1])
        bv = sum(q for (_, _, q, s) in obs.trades if s > 0)
        sv = sum(q for (_, _, q, s) in obs.trades if s <= 0)
        if bk.two_sided:
            b, a, bq, aq = bk.best_bid, bk.best_ask, bk.bid_qty, bk.ask_qty
            d5b, d5a = bk.depth(1, 5), bk.depth(-1, 5)
            st = ((a + b) / 2, a - b, bq, aq, (bq - aq) / (bq + aq) if bq + aq else 0.0,
                  (d5b - d5a) / (d5b + d5a) if d5b + d5a else 0.0)
        else:
            st = (math.nan, math.nan, 0, 0, 0.0, 0.0)
        if self.k == k:                             # sub-100 ms step in the same bar: overwrite state, add flow
            c = self.cols
            for name, v in zip(("mid", "spread", "bid_qty", "ask_qty", "imb1", "imb5"), st):
                c[name][-1] = v
            c["buy_vol"][-1] += bv
            c["sell_vol"][-1] += sv
            c["n_trades"][-1] += len(obs.trades)
            c["perp_n"][-1] += len(obs.perp)
            c["perp_last"][-1] = self.perp_last
        else:
            self.k = k
            self._append(st, bv, sv, len(obs.trades), len(obs.perp))
        self.cur = st

    def _append(self, st, bv, sv, nt, npp):
        c = self.cols
        st = st or (math.nan, math.nan, 0, 0, 0.0, 0.0)
        for name, v in zip(("mid", "spread", "bid_qty", "ask_qty", "imb1", "imb5"), st):
            c[name].append(v)
        c["buy_vol"].append(bv)
        c["sell_vol"].append(sv)
        c["n_trades"].append(nt)
        c["perp_n"].append(npp)
        c["perp_last"].append(self.perp_last)

    def window(self, n_bars: int, upto: int | None = None) -> dict:
        """Last n_bars bars up to and including bar `upto` (default: current), as numpy arrays (NaN-padded)."""
        e = (self.k if upto is None else upto) + 1
        s = e - n_bars
        out = {}
        for c, v in self.cols.items():
            a = np.asarray(v[max(0, s):e], dtype=np.float64 if c in CTX_F64 else np.float32)
            if s < 0:
                pad = np.full(-s, np.nan, dtype=a.dtype)
                a = np.concatenate([pad, a])
            out[c] = a
        return out

    def arrays(self) -> dict:
        return {c: np.asarray(v, dtype=np.float64 if c in CTX_F64 else np.float32) for c, v in self.cols.items()}


@dataclass
class SignalEvent:
    """What a filter sees when the base strategy wants to enter (base flat and out of lockout, signal != 0)."""
    base: str                 # "T3" | "T4" | "T5"
    t_ns: int                 # ns since window start (the date is never given)
    side: int                 # +1 buy / -1 sell (the base signal's direction)
    x: np.ndarray             # FEATURES (float64)
    sig: float                # base statistic (also x[FEATURES.index("sig")])
    clip_lots: int            # base size (1 lot = 1e-5 BTC)
    book: object              # xover.sdk.Book at decision time (top 20 levels, own orders excluded)
    _ctx: object = field(default=None, repr=False)
    event_id: int = 0

    def context(self, seconds: float = 30.0) -> dict:
        """Last `seconds` of 100 ms context bars ending at the decision bar (dict of arrays, CTX_F64 + CTX_F32)."""
        return self._ctx.window(int(round(seconds * 10)))

    def feature(self, name: str) -> float:
        return float(self.x[FEATURES.index(name)])


@dataclass
class TradeOutcome:
    """Realised result of an accepted event (for stateful / online filters), from the environment's own fills."""
    base: str
    event_id: int
    side: int
    qty_lots: int
    t_entry_ns: int
    t_exit_ns: int
    gross_bp: float           # side * (exit vwap - entry vwap) / entry vwap * 1e4 (bp of the traded notional)
    net_bp: dict              # fee schedule -> gross_bp minus fees of both legs (maker/taker per fill)
    maker_entry: float = 0.0  # share of the entry quantity filled as maker (passive)
    maker_exit: float = 0.0
