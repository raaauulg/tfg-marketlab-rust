"""Execution algorithms E1-E5 (separate ranking, docs/fase2/PREREG.md §3.4). Parent order X lots on side `side`, started at
the first tradable step, deadline T. Children are market orders; whatever remains at T is sent at once."""
from __future__ import annotations

import math

from ..sdk import Market, Strategy, register_strategy

S = 1_000_000_000


class Exec(Strategy):
    """Base of the execution algorithms: subclasses define `schedule(obs, elapsed_s)`, the target cumulative lots.
    Children are market orders sent when the target exceeds filled + in-flight; the remainder goes out at T_s."""
    defaults = {"X_lots": 1_000_000, "side": 1, "T_s": 1800, "child_s": 10}

    def on_reset(self):
        self.t0 = None
        self.done_lots = 0          # sent and confirmed or in flight
        self.sent = 0
        self.finished = False
        self.arrival_mid = None

    def schedule(self, obs, elapsed_s) -> int:
        """Target cumulative lots by `elapsed_s`."""
        raise NotImplementedError

    def on_step(self, obs):
        if self.finished or not obs.can_trade or not obs.valid or not obs.book.two_sided:
            return []
        if self.t0 is None:
            self.t0 = obs.t
            self.arrival_mid = obs.book.mid
        X, side = self.p("X_lots"), self.p("side")
        filled = abs(obs.pos)
        in_flight = sum(o.rem for o in obs.open_orders.values() if o.price is None)
        el = (obs.t - self.t0) / S
        if el >= self.p("T_s"):
            rest = X - filled - in_flight
            self.finished = True
            return [Market(self.cid("f"), side, rest)] if rest > 0 else []
        tgt = min(X, max(0, int(self.schedule(obs, el))))
        q = tgt - filled - in_flight
        if q > 0:
            return [Market(self.cid("c"), side, q)]
        return []


def _grid(el, child):
    return math.floor(el / child) * child


@register_strategy("E1")
class TWAP(Exec):
    """E1: equal children every `child_s` over T_s."""
    def schedule(self, obs, el):
        T, c = self.p("T_s"), self.p("child_s")
        return self.p("X_lots") * min(1.0, (_grid(el, c) + c) / T)


@register_strategy("E2")
class POV(Exec):
    """Every second, buys rate x (market volume of the last second, own excluded) of what remains; catch-up at T."""
    defaults = {**Exec.defaults, "rate": 0.10}

    def on_reset(self):
        super().on_reset()
        self.acc = 0.0
        self.last_s = -1

    def schedule(self, obs, el):
        s = int(el)
        if s != self.last_s:
            self.last_s = s
            self.acc += self.p("rate") * obs.features.vol_win[1]
        return self.acc


@register_strategy("E3")
class AlmgrenChriss(Exec):
    """x(t) = X sinh(kappa (T - t)) / sinh(kappa T), kappa T fixed (urgency); children every child_s."""
    defaults = {**Exec.defaults, "kappaT": 2.0}

    def schedule(self, obs, el):
        T, c, kT = self.p("T_s"), self.p("child_s"), self.p("kappaT")
        t = min(T, _grid(el, c) + c)
        rem = math.sinh(kT * (T - t) / T) / math.sinh(kT)
        return self.p("X_lots") * (1 - rem)


@register_strategy("E4")
class TWAPImbalance(TWAP):
    """TWAP whose child is x1.5 when the L1 imbalance pushes against us (side * imb1 > 0.3: price likely to move away)
    and x0.5 when it favours waiting (side * imb1 < -0.3); the deadline keeps the total."""
    def on_reset(self):
        super().on_reset()
        self.extra = 0.0
        self.last_c = -1

    def schedule(self, obs, el):
        base = super().schedule(obs, el)
        c = int(el // self.p("child_s"))
        if c != self.last_c:
            self.last_c = c
            child = self.p("X_lots") * self.p("child_s") / self.p("T_s")
            x = self.p("side") * obs.features.imb1
            self.extra += 0.5 * child if x > 0.3 else (-0.5 * child if x < -0.3 else 0.0)
        return base + self.extra


@register_strategy("E5")
class AllAtOnce(Exec):
    """E5: the whole parent order at once (benchmark)."""
    def schedule(self, obs, el):
        return self.p("X_lots")
