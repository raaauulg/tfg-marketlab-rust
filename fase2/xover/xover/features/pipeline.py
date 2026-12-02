"""Feature pipeline shared by every environment, every strategy and the T6 training set.

Grid independent by construction: history is kept on a 100 ms bar clock (bar k = state at t = k * 100 ms, the last
state seen at or before that instant), instantaneous features come from the current observation. A strategy called
every 1 ms in R3 and one called every 100 ms in R1 see the same bar features.

All prices in ticks; returns in bp; quantities in lots; times in seconds in the parameter names.
"""
from __future__ import annotations

import math
from bisect import bisect_right
from dataclasses import dataclass, field

BAR_NS = 100_000_000
RET_LAGS_S = (1, 10, 60, 300, 900)
OFI_WIN_S = (0.5, 1, 5)
TI_WIN_S = (1, 5, 30, 300, 900)
PERP_WIN_S = (0.3, 0.5, 1, 2)
VOL_HALF_LIFE_S = 300.0
OFI_SD_HALF_LIFE_S = 1800.0


@dataclass
class FeatureState:
    """Feature snapshot handed to strategies (units in the field comments; nan = not enough history)."""
    t: int = 0
    ok: bool = False             # two-sided book seen
    mid: float = math.nan
    spread: int = 0
    imb1: float = 0.0            # (bq - aq) / (bq + aq), in [-1, 1]
    imb5: float = 0.0
    micro_bp: float = 0.0        # weighted mid - mid, bp
    vol: float = math.nan        # EWMA std of 1 s mid log returns, bp / sqrt(s)
    ret: dict = field(default_factory=dict)        # lag s -> bp (nan if not enough history)
    ofi: dict = field(default_factory=dict)        # window s -> lots
    ofi_z: dict = field(default_factory=dict)      # window s -> z-score
    ti: dict = field(default_factory=dict)         # window s -> trade imbalance in [-1, 1] (0 if no volume)
    vol_win: dict = field(default_factory=dict)    # window s -> traded lots
    vpin: float = math.nan
    perp_ret: dict = field(default_factory=dict)   # window s -> bp (perp)
    spot_ret: dict = field(default_factory=dict)   # window s -> bp (spot mid)
    perp_last: int | None = None
    aq_med10: float = math.nan
    bq_med10: float = math.nan
    n_bars: int = 0


class FeaturePipeline:
    """Stateful feature computation fed once per decision step with `update(obs)`. `vpin_bucket_lots` / `vpin_n` define
    the VPIN volume buckets."""
    def __init__(self, vpin_bucket_lots: int = 2_000_000, vpin_n: int = 50):
        self.vpin_bucket = vpin_bucket_lots
        self.vpin_n = vpin_n
        self.reset(None)

    def reset(self, info):
        """Clear all history for a new session."""
        self.bar_k = -1
        self.mid_b: list[float] = []
        self.bq_b: list[int] = []
        self.aq_b: list[int] = []
        self.cofi_b: list[float] = []
        self.cbuy_b: list[int] = []
        self.csell_b: list[int] = []
        self.cofi = 0.0
        self.cbuy = 0
        self.csell = 0
        self.l1 = None                 # (bid, bq, ask, aq) at the last bar boundary
        self.cur = None                # latest observed L1
        self.vol_var = math.nan
        self.ofi_var = {w: math.nan for w in OFI_WIN_S}
        self.a_vol = 1 - 2 ** (-0.1 / VOL_HALF_LIFE_S)
        self.a_ofi = 1 - 2 ** (-0.1 / OFI_SD_HALF_LIFE_S)
        self.perp_t: list[int] = []
        self.perp_p: list[int] = []
        self.vb_buy = 0
        self.vb_sell = 0
        self.vpin_buckets: list[float] = []
        self.state = FeatureState()
        self._diag_s = -1
        self._diag_vpin: list[float] = []
        self._diag_ti5: list[float] = []

    # ---- bar clock -----------------------------------------------------------------------------------------
    def _close_bar(self):
        """Append bar self.bar_k with the latest known state (called once per boundary crossed)."""
        c = self.cur
        if c is not None and self.l1 is not None and None not in (c[0], c[2], self.l1[0], self.l1[2]):
            pb, pq, pa, paq = self.l1
            b, bq, a, aq = c
            e = (bq if b >= pb else 0) - (pq if b <= pb else 0) - (aq if a <= pa else 0) + (paq if a >= pa else 0)
            self.cofi += e
        if c is not None:
            self.l1 = c
        mid = (c[0] + c[2]) / 2 if c is not None and c[0] is not None and c[2] is not None else (
            self.mid_b[-1] if self.mid_b else math.nan)
        self.mid_b.append(mid)
        self.bq_b.append(c[1] if c else 0)
        self.aq_b.append(c[3] if c else 0)
        self.cofi_b.append(self.cofi)
        self.cbuy_b.append(self.cbuy)
        self.csell_b.append(self.csell)
        n = len(self.mid_b)
        if n > 10 and self.mid_b[-11] == self.mid_b[-11] and mid == mid:
            r = 1e4 * math.log(mid / self.mid_b[-11])
            self.vol_var = r * r if self.vol_var != self.vol_var else self.vol_var + self.a_vol * (r * r - self.vol_var)
        for w in OFI_WIN_S:
            m = int(round(w * 10))
            if n > m:
                x = self.cofi - self.cofi_b[-1 - m]
                v = self.ofi_var[w]
                self.ofi_var[w] = x * x if v != v else v + self.a_ofi * (x * x - v)

    def _lag(self, arr, s):
        m = int(round(s * 10))
        return arr[-1 - m] if len(arr) > m else None

    # ---- update --------------------------------------------------------------------------------------------
    def update(self, obs) -> FeatureState:
        """Ingest one `Obs` and return the current `FeatureState`."""
        k = obs.t // BAR_NS
        bk = obs.book
        while self.bar_k < k:          # boundaries crossed since the last call: close them with the previous state
            if self.bar_k >= 0:
                self._close_bar()
            self.bar_k += 1
        for (t, p, q, s) in obs.trades:
            if s > 0:
                self.cbuy += q
                self.vb_buy += q
            else:
                self.csell += q
                self.vb_sell += q
            while self.vb_buy + self.vb_sell >= self.vpin_bucket:
                tot = self.vb_buy + self.vb_sell
                over = tot - self.vpin_bucket
                fb = self.vb_buy / tot
                b_in = self.vb_buy - over * fb
                s_in = self.vb_sell - over * (1 - fb)
                self.vpin_buckets.append(abs(b_in - s_in) / self.vpin_bucket)
                if len(self.vpin_buckets) > self.vpin_n:
                    self.vpin_buckets.pop(0)
                self.vb_buy, self.vb_sell = over * fb, over * (1 - fb)
        for (t, p, s) in obs.perp:
            self.perp_t.append(t)
            self.perp_p.append(p)
        self.cur = (bk.best_bid, bk.bid_qty, bk.best_ask, bk.ask_qty)
        return self._compute(obs)

    def _compute(self, obs) -> FeatureState:
        st = self.state
        bk = obs.book
        st.t = obs.t
        st.n_bars = len(self.mid_b)
        st.ok = bk.two_sided
        if st.ok:
            b, a, bq, aq = bk.best_bid, bk.best_ask, bk.bid_qty, bk.ask_qty
            st.mid = (b + a) / 2
            st.spread = a - b
            st.imb1 = (bq - aq) / (bq + aq) if bq + aq > 0 else 0.0
            d5b, d5a = bk.depth(1, 5), bk.depth(-1, 5)
            st.imb5 = (d5b - d5a) / (d5b + d5a) if d5b + d5a > 0 else 0.0
            wm = (a * bq + b * aq) / (bq + aq) if bq + aq > 0 else st.mid
            st.micro_bp = 1e4 * (wm - st.mid) / st.mid
        mid = st.mid
        st.vol = math.sqrt(self.vol_var) if self.vol_var == self.vol_var else math.nan
        for L in RET_LAGS_S:
            m0 = self._lag(self.mid_b, L - 0.1) if L > 0.1 else None
            st.ret[L] = 1e4 * math.log(mid / m0) if m0 and mid == mid and m0 == m0 else math.nan
        for w in OFI_WIN_S:
            c0 = self._lag(self.cofi_b, w - 0.1)
            x = (self.cofi - c0) if c0 is not None else math.nan
            st.ofi[w] = x
            v = self.ofi_var[w]
            st.ofi_z[w] = x / math.sqrt(v) if v == v and v > 0 and x == x else math.nan
        for w in TI_WIN_S:
            b0 = self._lag(self.cbuy_b, w - 0.1)
            s0 = self._lag(self.csell_b, w - 0.1)
            if b0 is None:
                b0, s0 = 0, 0
            B, S = self.cbuy - b0, self.csell - s0
            st.vol_win[w] = B + S
            st.ti[w] = (B - S) / (B + S) if B + S > 0 else 0.0
        st.vpin = sum(self.vpin_buckets) / len(self.vpin_buckets) if len(self.vpin_buckets) >= self.vpin_n else math.nan
        st.perp_last = self.perp_p[-1] if self.perp_p else None
        for w in PERP_WIN_S:
            if self.perp_p:
                i = bisect_right(self.perp_t, obs.t - int(w * 1e9))
                p0 = self.perp_p[i - 1] if i > 0 else None
                st.perp_ret[w] = 1e4 * math.log(self.perp_p[-1] / p0) if p0 else math.nan
            else:
                st.perp_ret[w] = math.nan
            m0 = self._lag(self.mid_b, w - 0.1) if w > 0.1 else (self.mid_b[-1] if self.mid_b else None)
            st.spot_ret[w] = 1e4 * math.log(mid / m0) if m0 and mid == mid and m0 == m0 else math.nan
        if len(self.aq_b) >= 100:
            st.aq_med10 = _median(self.aq_b[-100:])
            st.bq_med10 = _median(self.bq_b[-100:])
        sec = obs.t // 1_000_000_000                      # diagnostics only (no strategy reads them): 1 sample / s
        if sec != self._diag_s:
            self._diag_s = sec
            self._diag_vpin.append(st.vpin)
            self._diag_ti5.append(abs(st.ti.get(5, math.nan)))
        return st

    def diag(self) -> dict:
        """Per-run feature diagnostics (PREREG §9): quantiles of VPIN and |TI_5s| sampled once per second."""
        out = {"n_s": len(self._diag_vpin)}
        for name, xs in (("vpin", self._diag_vpin), ("abs_ti5", self._diag_ti5)):
            f = sorted(x for x in xs if x == x)
            out[f"{name}_frac_defined"] = len(f) / len(xs) if xs else 0.0
            for q in (0.5, 0.8, 0.95, 0.99):
                out[f"{name}_q{int(q * 100)}"] = f[min(len(f) - 1, int(q * len(f)))] if f else None
        return out


def _median(x):
    s = sorted(x)
    n = len(s)
    return s[n // 2] if n % 2 else 0.5 * (s[n // 2 - 1] + s[n // 2])
