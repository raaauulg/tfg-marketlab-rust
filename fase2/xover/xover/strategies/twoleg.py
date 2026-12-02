"""Two-leg spot/perp strategies (docs/fase2/investigacion/06-dos-patas-y-bitstamp.md §A.4, docs/fase2/PREREG.md §3.5). The perp leg goes through the shared
perp venue emulator (xover.env.perp, taker only), identical in every environment; only the spot leg differs.

P0   perp-only control (not ranked): clock rule, buy one clip at minute 10 of every hour of the window and sell it
     at minute 20 (window-relative clock). Its PnL must be identical in R1, R2 and R3 (environment-leak test).
P1a  M2 quoting (same gamma, A, kappa fit, clip) + perp hedge by inventory bands: q_net = spot + perp (+ perp in
     flight); if |q_net| > b, send a perp taker order of -h * q_net.
P1b  P1a with the quote centre shifted by intensity * g, g = r_perp(Delta) - beta * r_spot(Delta) (bp), as M4.
P2   basis reversion: d = b - EMA_tau(b), b = log(P_perp / mid_spot) (bp, 100 ms bars). d > c: post a bid at the
     touch (spot is cheap relative to perp); when it fills, sell the same quantity on the perp (taker). d < -c:
     symmetric. Exit when |d| < c/2 or after T_max: unwind the spot leg passively at the touch, falling back to a
     market order after 5 s, and the perp leg with a taker order. One position at a time.
Fee-blind, like every ranked strategy.
"""
from __future__ import annotations

import math

from ..sdk import BUY, SELL, Cancel, Limit, Market, PerpMarket, Strategy, register_strategy
from .base import S, finite
from .mm import GLFT


@register_strategy("P0")
class PerpClock(Strategy):
    needs_perp = True
    defaults = {"clip_lots": 10_000, "buy_min": 10, "sell_min": 20}

    def on_reset(self):
        self.done = set()

    def on_step(self, obs):
        if not obs.can_trade:
            return []
        h, m = divmod(obs.t // (60 * S), 60)
        acts = []
        if m >= self.p("buy_min") and ("b", h) not in self.done:
            self.done.add(("b", h))
            acts.append(PerpMarket(self.cid("pb"), BUY, self.p("clip_lots")))
        if m >= self.p("sell_min") and ("s", h) not in self.done and ("b", h) in self.done:
            self.done.add(("s", h))
            acts.append(PerpMarket(self.cid("ps"), SELL, self.p("clip_lots")))
        return acts


class _Hedged(GLFT):
    needs_perp = True
    defaults = {**GLFT.defaults, "b_lots": 10_000, "h": 1.0}

    def hedge(self, obs):
        if obs.perp_in_flight:
            return []
        net = obs.pos + obs.perp_pos
        if abs(net) <= self.p("b_lots"):
            return []
        q = int(round(self.p("h") * abs(net)))
        return [PerpMarket(self.cid("ph"), -1 if net > 0 else 1, q)] if q > 0 else []

    def on_step(self, obs):
        acts = super().on_step(obs)
        if obs.can_trade:                  # the perp hedge does not depend on the spot book's validity
            acts += self.hedge(obs)
        return acts


@register_strategy("P1a")
class HedgedMM(_Hedged):
    pass


@register_strategy("P1b")
class HedgedSkewMM(_Hedged):
    defaults = {**_Hedged.defaults, "D_s": 0.3, "intensity": 1.0, "beta": 1.0}

    def skew_bp(self, obs):
        f = obs.features
        D = self.p("D_s")
        g = f.perp_ret.get(D, float("nan")) - self.p("beta") * f.spot_ret.get(D, float("nan"))
        return self.p("intensity") * g if finite(g) else 0.0


@register_strategy("P2")
class BasisReversion(Strategy):
    needs_perp = True
    defaults = {"clip_lots": 10_000, "tau_s": 300.0, "c_bp": 1.0, "T_max_s": 30.0, "fallback_s": 5.0}

    def on_reset(self):
        self.perp_px = None
        self.ema = None
        self.last_bar = -1
        self.d = math.nan
        self.state = "flat"           # flat | entering | hedged | exiting
        self.side = 0                 # spot side of the position
        self.oid = None               # live spot limit cid
        self.opx = None
        self.t_state = 0
        self.a = 1 - 2 ** (-0.1 / self.p("tau_s"))

    def _update(self, obs):
        if obs.perp:
            self.perp_px = obs.perp[-1][1]
        bk = obs.book
        bar = obs.t // 100_000_000
        if self.perp_px is None or not bk.two_sided or bar == self.last_bar:
            return
        self.last_bar = bar
        b = 1e4 * math.log(self.perp_px / bk.mid)
        self.ema = b if self.ema is None else self.ema + self.a * (b - self.ema)
        self.d = b - self.ema

    @staticmethod
    def _cancel(obs):
        return [Cancel(o.cid) for o in obs.open_orders.values() if o.price is not None and not o.cancel_sent]

    def _post(self, obs, side, qty):
        """Keep exactly one post-only order (side, touch price, qty). A stale order is cancelled first and the
        replacement waits until the cancel is confirmed, so the position can never overshoot."""
        px = obs.book.best_bid if side > 0 else obs.book.best_ask
        lims = [o for o in obs.open_orders.values() if o.price is not None]
        if lims:
            o = lims[0]
            if o.cid == self.oid and o.price == px and o.side == side:
                return []
            return [] if o.cancel_sent else [Cancel(o.cid)]
        if qty <= 0:
            return []
        self.oid, self.opx = self.cid("s"), px
        return [Limit(self.oid, side, px, qty)]

    def on_step(self, obs):
        self._update(obs)
        if not obs.can_trade:
            return []
        acts = []
        # hedge every new spot fill on the perp (taker, opposite side); independent of the spot book's validity
        for f in obs.fills:
            acts.append(PerpMarket(self.cid("ph"), -f.side, f.qty))
        if not obs.valid or not obs.book.two_sided:
            return acts
        c, d = self.p("c_bp"), self.d
        live = any(o.price is not None for o in obs.open_orders.values())
        busy = any(o.price is None for o in obs.open_orders.values())
        if self.state == "flat":
            if finite(d) and self.ema is not None and obs.t >= self.info.start_ns + int(self.p("tau_s") * S):
                if d > c or d < -c:
                    self.side = BUY if d > c else SELL
                    self.state, self.t_state = "entering", obs.t
                    acts += self._post(obs, self.side, self.p("clip_lots"))
        elif self.state == "entering":
            if obs.pos != 0 and not live:
                self.state, self.t_state = "hedged", obs.t
            elif not finite(d) or abs(d) < c / 2 or (d * self.side) < 0:
                if live:
                    acts += self._cancel(obs)
                if obs.pos != 0:
                    self.state, self.t_state = "hedged", obs.t   # partial fill: manage as a position
                elif not live:
                    self.state = "flat"
            else:
                acts += self._post(obs, self.side, self.p("clip_lots"))
        elif self.state == "hedged":
            if obs.pos == 0:
                self.state = "flat"
            elif (finite(d) and abs(d) < c / 2) or obs.t - self.t_state >= self.p("T_max_s") * S:
                self.state, self.t_state = "exiting", obs.t
                acts += self._post(obs, -1 if obs.pos > 0 else 1, abs(obs.pos))
        elif self.state == "exiting":
            if obs.pos == 0 and not live and not busy:
                self.state = "flat"
                self.oid = None
            elif obs.pos == 0 and live:
                acts += self._cancel(obs)          # cancel the leftover exit order
            elif obs.t - self.t_state >= self.p("fallback_s") * S:
                if live:
                    acts += self._cancel(obs)
                elif obs.pos != 0 and not busy:
                    acts.append(Market(self.cid("x"), -1 if obs.pos > 0 else 1, abs(obs.pos)))
            elif obs.pos != 0:
                acts += self._post(obs, -1 if obs.pos > 0 else 1, abs(obs.pos))
        # residual perp mismatch (e.g. a fill that arrived after a market exit): re-align perp to -spot
        if not obs.perp_in_flight and not any(isinstance(a, PerpMarket) for a in acts):
            gap = obs.pos + obs.perp_pos
            if gap:
                acts.append(PerpMarket(self.cid("pr"), -1 if gap > 0 else 1, abs(gap)))
        return acts
