"""Market makers M1-M5 (docs/fase2/PREREG.md §3.1). Fee-blind: no fee enters any quote (PREREG §2.3), except the
explicitly fee-aware variant `M2fa` (exploratory, outside the main ranking)."""
from __future__ import annotations

import math
from collections import deque

from ..sdk import BUY, SELL, Market, register_strategy
from .base import S, Quoter, finite


@register_strategy("M1")
class TouchMM(Quoter):
    """Join the best bid and the best ask with one clip each; a side stops when |pos| would exceed Q clips; optional
    taker unload when |pos| >= 2 Q clips."""
    defaults = {**Quoter.defaults, "Q": 3, "t_refresh_s": 1.0, "requote_bp": 0.0, "unload": False}

    def targets(self, obs):
        return [obs.book.best_bid], [obs.book.best_ask]

    def on_step(self, obs):
        acts = super().on_step(obs)
        if self.p("unload") and obs.can_trade and abs(obs.pos) >= 2 * self.cap_lots() and \
                not any(o.price is None for o in obs.open_orders.values()):
            acts.append(Market(self.cid("u"), -1 if obs.pos > 0 else 1, abs(obs.pos) - self.cap_lots()))
        return acts


class GLFT(Quoter):
    """Gueant-Lehalle-Fernandez-Tapia closed form (Gueant 2017, model A with Delta = 1, xi = gamma):
    c1 = (1/g) ln(1 + g/k); c2 = sqrt(sigma^2 g / (2 A k) * (1 + g/k)^(1 + k/g));
    delta_b(q) = c1 + c2 (2q + 1)/2, delta_a(q) = c1 - c2 (2q - 1)/2 (bp from the reference price r, q in clips).
    A, k: every 60 s, least squares of log lambda(delta) = log A - k delta over the last 30 min of public prints,
    delta = distance of the print to the mid of the previous step (bp). sigma = pipeline vol (bp / sqrt(s))."""
    defaults = {**Quoter.defaults, "gamma": 0.1, "Q": 10, "t_refresh_s": 1.0, "requote_bp": 0.1, "fee_maker_bp": 0.0}
    DGRID = (0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1.0, 2.0)
    FIT_EVERY = 60 * S
    FIT_WIN = 1800 * S

    def on_reset(self):
        super().on_reset()
        self.prints = deque()
        self.A, self.k = 1.0, 10.0
        self.next_fit = 0
        self.prev_mid = None

    def _collect(self, obs):
        if self.prev_mid:
            for (t, p, q, s) in obs.trades:
                self.prints.append((t, 1e4 * abs(p - self.prev_mid) / self.prev_mid))
        while self.prints and self.prints[0][0] < obs.t - self.FIT_WIN:
            self.prints.popleft()
        if obs.t >= self.next_fit and len(self.prints) > 50:
            self.next_fit = obs.t + self.FIT_EVERY
            T = min(self.FIT_WIN, max(obs.t, 1)) / S
            ds = [d for _, d in self.prints]
            xs, ys = [], []
            for g in self.DGRID:
                n = sum(1 for d in ds if d >= g)
                if n >= 5:
                    xs.append(g)
                    ys.append(math.log(n / T))
            if len(xs) >= 3:
                mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
                sxx = sum((x - mx) ** 2 for x in xs)
                slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx
                if slope < 0:
                    self.k = -slope
                    self.A = math.exp(my - slope * mx)
        if obs.book.two_sided:
            self.prev_mid = obs.book.mid

    def deltas(self, obs, q):
        g, k, A = self.p("gamma"), self.k, self.A
        sig = obs.features.vol if obs.features is not None else float("nan")
        if not finite(sig) or sig <= 0:
            sig = 1.0
        c1 = (1 / g) * math.log(1 + g / k)
        c2 = math.sqrt(sig * sig * g / (2 * A * k) * (1 + g / k) ** (1 + k / g))
        f = self.p("fee_maker_bp")
        return c1 + c2 * (2 * q + 1) / 2 + f, c1 - c2 * (2 * q - 1) / 2 + f

    def skew_bp(self, obs) -> float:
        return 0.0

    def pull(self, obs):
        """(pull_bid, pull_ask)"""
        return False, False

    def quote_prices(self, obs, extra_levels=0, gap_bp=0.0):
        bk = obs.book
        mid = bk.mid
        r = mid * (1 + self.skew_bp(obs) / 1e4)
        q = obs.pos / self.p("clip_lots")
        db, da = self.deltas(obs, q)
        bids, asks = [], []
        for lv in range(1 + extra_levels):
            b = math.floor(r * (1 - (db + lv * gap_bp) / 1e4))
            a = math.ceil(r * (1 + (da + lv * gap_bp) / 1e4))
            bids.append(min(b, bk.best_ask - 1))
            asks.append(max(a, bk.best_bid + 1))
        pb, pa = self.pull(obs)
        return (None if pb else bids), (None if pa else asks)

    def on_step(self, obs):
        self._collect(obs)
        return super().on_step(obs)

    def targets(self, obs):
        return self.quote_prices(obs)


@register_strategy("M2")
class GLFTInventory(GLFT):
    pass


@register_strategy("M2fa")
class GLFTFeeAware(GLFT):
    """Exploratory only: the maker fee (bp) is added to both half-spreads (docs/fase2/investigacion/01-market-making.md §1.2). Not in the main ranking."""


@register_strategy("M3")
class GLFTImbalance(GLFT):
    """GLFT around r = mid * (1 + beta * kI * imb1 / 1e4); kI = calibrated slope of the 1 s mid move (bp) on imb1.
    The side the imbalance will consume is withdrawn: ask when I > theta, bid when I < 1 - theta (I = (imb1+1)/2).
    M3a = beta 1, M3b = beta 2."""
    defaults = {**GLFT.defaults, "beta": 1.0, "kI_bp": 0.0, "theta": 0.85}

    def skew_bp(self, obs):
        return self.p("beta") * self.p("kI_bp") * obs.features.imb1

    def pull(self, obs):
        I = (obs.features.imb1 + 1) / 2
        th = self.p("theta")
        return I < 1 - th, I > th


@register_strategy("M4")
class GLFTLeadLag(GLFT):
    """GLFT around r = mid * (1 + beta_p * gap / 1e4), gap = perp return - spot return over tau (bp); the exposed side
    is withdrawn when |gap| > kappa_p (ask when perp leads up, bid when down)."""
    needs_perp = True
    defaults = {**GLFT.defaults, "gamma": 0.2, "Q": 10, "tau_s": 0.5, "beta_p": 0.5, "kappa_p": 2.0}

    def _gap(self, obs):
        f = obs.features
        g = f.perp_ret.get(self.p("tau_s"), float("nan")) - f.spot_ret.get(self.p("tau_s"), float("nan"))
        return g if finite(g) else 0.0

    def skew_bp(self, obs):
        return self.p("beta_p") * self._gap(obs)

    def pull(self, obs):
        g, kp = self._gap(obs), self.p("kappa_p")
        return g < -kp, g > kp


@register_strategy("M5")
class GLFTLadder(GLFT):
    """N levels per side at delta_k = delta_GLFT + (k - 1) g (one clip each)."""
    defaults = {**GLFT.defaults, "gamma": 0.5, "Q": 30, "N": 3, "gap_bp": 1.0}

    def targets(self, obs):
        return self.quote_prices(obs, extra_levels=self.p("N") - 1, gap_bp=self.p("gap_bp"))
