"""Anchors A0-A2 (docs/fase2/PREREG.md §3.3)."""
from __future__ import annotations

from ..sdk import Market, Strategy, register_strategy
from .base import Taker


@register_strategy("A0")
class NoTrade(Strategy):
    """A0: never trades (zero-PnL anchor)."""
    defaults = {}

    def on_step(self, obs):
        return []


@register_strategy("A1")
class RandomTaker(Taker):
    """Enters a random side with probability p_entry per decision step when flat (seeded by the session seed and the
    spec), holds H. p_entry is fixed in the PREREG from the calibration-period rotation of the takers."""
    defaults = {**Taker.defaults, "p_entry": 0.001, "H_s": 30.0}

    def signal(self, obs):
        if self.rng.random() < self.p("p_entry"):
            return 1 if self.rng.random() < 0.5 else -1
        return 0


@register_strategy("A2")
class BuyAndHold(Strategy):
    """Passive inventory: buys one clip at the first tradable step and holds it to the end-of-window liquidation."""
    defaults = {"clip_lots": 10_000}

    def on_reset(self):
        self.done = False

    def on_step(self, obs):
        if self.done or not obs.can_trade or not obs.valid or not obs.book.two_sided:
            return []
        self.done = True
        return [Market(self.cid("e"), 1, self.p("clip_lots"))]


@register_strategy("PING")
class Ping(Strategy):
    """Divergence probe (not ranked): at the first tradable step places one minimal post-only bid far from the touch
    (min_lots, offset_bp below the best bid) and cancels it after life_s. Compared with the shadow run of the same
    seed it measures how far a single own message moves the simulated trajectory."""
    defaults = {"min_lots": 100, "offset_bp": 20.0, "life_s": 1.0}

    def on_reset(self):
        self.state = 0
        self.t0 = 0
        self.c = None

    def on_step(self, obs):
        from ..sdk import Cancel, Limit
        if self.state == 0 and obs.can_trade and obs.book.two_sided:
            self.state, self.t0 = 1, obs.t
            self.c = self.cid("p")
            px = int(obs.book.best_bid * (1 - self.p("offset_bp") / 1e4))
            return [Limit(self.c, 1, px, self.p("min_lots"))]
        if self.state == 1 and obs.t - self.t0 >= self.p("life_s") * 1e9:
            self.state = 2
            return [Cancel(self.c)]
        return []
