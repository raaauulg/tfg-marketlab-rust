"""Takers T1-T7 (docs/fase2/PREREG.md §3.2). Fee-blind: fixed thresholds."""
from __future__ import annotations

import math

from ..sdk import register_strategy
from .base import S, Taker, finite


@register_strategy("T1")
class FlowlessReversion(Taker):
    """Mean reversion without flow: r_L = log mid return over L (bp); sigma_L = vol * sqrt(L). Sell if r_L > m sigma_L,
    buy if r_L < -m sigma_L, only when |TI_L| < phi; hold H = L. T1a: L = 300 s; T1b: L = 900 s."""
    defaults = {**Taker.defaults, "L_s": 300, "m": 2.0, "phi": 0.3}

    def on_reset(self):
        super().on_reset()
        self.params["H_s"] = float(self.p("L_s"))

    def signal(self, obs):
        f = obs.features
        L = self.p("L_s")
        r, v = f.ret.get(L), f.vol
        if not finite(r, v) or v <= 0 or f.n_bars < L * 10:
            return 0
        if abs(f.ti[L]) >= self.p("phi"):
            return 0
        s = self.p("m") * v * math.sqrt(L)
        return -1 if r > s else (1 if r < -s else 0)


@register_strategy("T2")
class VPINMomentum(Taker):
    """Flow momentum filtered by VPIN: enter sign(TI_D) if |TI_D| > ti_min and VPIN > vpin_min (the calibration
    quantile named in the params); hold H."""
    defaults = {**Taker.defaults, "D_s": 5, "ti_min": 0.5, "vpin_min": 0.0, "H_s": 30.0}

    def signal(self, obs):
        f = obs.features
        ti = f.ti[self.p("D_s")]
        if not finite(f.vpin) or f.vpin <= self.p("vpin_min") or abs(ti) <= self.p("ti_min"):
            return 0
        return 1 if ti > 0 else -1


@register_strategy("T3")
class OFI(Taker):
    """Cont-Kukanov-Stoikov L1 order-flow imbalance over D (100 ms bars), z-scored by its EWMA std; enter sign(z) when
    |z| > z*; hold H."""
    defaults = {**Taker.defaults, "D_s": 1, "z": 3.0, "H_s": 5.0}

    def signal(self, obs):
        z = obs.features.ofi_z.get(self.p("D_s"), float("nan"))
        if not finite(z) or abs(z) <= self.p("z"):
            return 0
        return 1 if z > 0 else -1


@register_strategy("T4")
class PerpLeadLag(Taker):
    """Perp->spot catch-up: g = r_perp(D) - beta r_spot(D) (bp), beta = Hayashi-Yoshida coefficient estimated on the
    calibration period (a constant); sigma_g = EWMA std of g (half-life 30 min of decision steps). Buy if g > k sigma_g,
    sell if g < -k sigma_g; exit at H or when g changes sign against the position."""
    needs_perp = True
    defaults = {**Taker.defaults, "D_s": 0.3, "k": 3.0, "beta": 1.0, "H_s": 1.0}

    def on_reset(self):
        super().on_reset()
        self.var = float("nan")
        self.a = 1 - 2 ** (-0.1 / 1800.0)
        self.last_bar = -1

    def _g(self, obs):
        f = obs.features
        D = self.p("D_s")
        g = f.perp_ret.get(D, float("nan")) - self.p("beta") * f.spot_ret.get(D, float("nan"))
        return g if finite(g) else float("nan")

    def on_step(self, obs):
        g = self._g(obs)
        bar = obs.t // 100_000_000
        if finite(g) and bar != self.last_bar:     # one variance update per 100 ms bar (grid independent)
            self.last_bar = bar
            self.var = g * g if self.var != self.var else self.var + self.a * (g * g - self.var)
        self._gnow = g
        return super().on_step(obs)

    def signal(self, obs):
        g, v = self._gnow, self.var
        if not finite(g, v) or v <= 0 or obs.features.n_bars < 6000:
            return 0
        s = self.p("k") * math.sqrt(v)
        return 1 if g > s else (-1 if g < -s else 0)

    def exit_now(self, obs, side):
        return finite(self._gnow) and self._gnow * side < 0


@register_strategy("T5")
class Imbalance(Taker):
    """L1 imbalance: buy if imb1 > theta and spread = 1 tick, sell if imb1 < -theta; exit at H or when imb1 changes
    sign against the position."""
    defaults = {**Taker.defaults, "theta": 0.7, "H_s": 1.0}

    def signal(self, obs):
        f = obs.features
        if obs.book.spread != 1:
            return 0
        th = self.p("theta")
        return 1 if f.imb1 > th else (-1 if f.imb1 < -th else 0)

    def exit_now(self, obs, side):
        return obs.features.imb1 * side < 0


@register_strategy("T7")
class QueueDepletion(Taker):
    """Negative control: buy when the L1 ask queue falls below q* x its 10 s median while TI_1s > 0 (sell
    symmetrically); exit at H or after a favourable mid move of n ticks."""
    defaults = {**Taker.defaults, "qstar": 0.1, "H_s": 0.5, "n_ticks": 50}

    def on_reset(self):
        super().on_reset()
        self.mid_in = None

    def signal(self, obs):
        f = obs.features
        if not finite(f.aq_med10, f.bq_med10):
            return 0
        bk = obs.book
        d = 0
        if bk.ask_qty < self.p("qstar") * f.aq_med10 and f.ti[1] > 0:
            d = 1
        elif bk.bid_qty < self.p("qstar") * f.bq_med10 and f.ti[1] < 0:
            d = -1
        if d:
            self.mid_in = bk.mid
        return d

    def exit_now(self, obs, side):
        m = obs.book.mid
        return self.mid_in is not None and m is not None and side * (m - self.mid_in) >= self.p("n_ticks")
