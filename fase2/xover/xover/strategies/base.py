"""Reusable strategy skeletons: a two-sided quoter (market makers) and a one-position taker."""
from __future__ import annotations

import math

from ..sdk import BUY, SELL, Cancel, Limit, Market, Strategy

S = 1_000_000_000


class Quoter(Strategy):
    """Keeps at most `levels` post-only quotes per side. Subclasses implement `targets(obs) -> (bids, asks)`, lists of
    prices (best first) or None for a side that must not quote. A live quote is replaced when its target moved by at
    least `requote_ticks` (per level), at most once per `t_refresh_s` per side."""
    defaults = {"clip_lots": 10_000, "Q": 10, "t_refresh_s": 1.0, "requote_bp": 0.1}

    def on_reset(self):
        self.q = {BUY: {}, SELL: {}}          # side -> {level: (cid, price)}
        self.dying = set()
        self.last_place = {BUY: -10**18, SELL: -10**18}
        self.mid_prev = None

    def requote_ticks(self, mid):
        """Requote threshold in ticks for a mid price in ticks."""
        return max(1, int(self.p("requote_bp") * 1e-4 * mid))

    def cap_lots(self):
        """Maximum absolute inventory in lots (Q clips)."""
        return self.p("Q") * self.p("clip_lots")

    def on_step(self, obs):
        acts = []
        for f in obs.fills:          # a filled quote leaves its slot
            for side in (BUY, SELL):
                for lv, (cid, _) in list(self.q[side].items()):
                    if cid == f.cid and cid not in obs.open_orders:
                        del self.q[side][lv]
        for side in (BUY, SELL):     # drop slots whose order is gone (cancelled / rejected / filled)
            for lv, (cid, _) in list(self.q[side].items()):
                if cid not in obs.open_orders:
                    del self.q[side][lv]
        if not obs.book.two_sided or not obs.valid or not obs.can_trade:
            return acts
        tgt = self.targets(obs)
        mid = obs.book.mid
        thr = self.requote_ticks(mid)
        clip = self.p("clip_lots")
        cap = self.cap_lots()
        for side, prices in ((BUY, tgt[0]), (SELL, tgt[1])):
            cur = self.q[side]
            room = cap - side * obs.pos                       # lots this side may still add
            n_allowed = max(0, room // clip) if prices is not None else 0
            prices = list(prices[:n_allowed]) if prices is not None else []
            for lv in [lv for lv in cur if lv >= len(prices)]:
                acts.append(Cancel(cur.pop(lv)[0]))
            can_refresh = obs.t - self.last_place[side] >= self.p("t_refresh_s") * S
            placed = False
            for lv, px in enumerate(prices):
                old = cur.get(lv)
                if old is not None:
                    if abs(old[1] - px) < thr or not can_refresh:
                        continue
                    acts.append(Cancel(old[0]))
                cid = self.cid("b" if side > 0 else "a")
                acts.append(Limit(cid, side, int(px), clip))
                cur[lv] = (cid, int(px))
                placed = True
            if placed:
                self.last_place[side] = obs.t
        return acts

    def targets(self, obs):
        raise NotImplementedError


class Taker(Strategy):
    """One position at a time: `signal(obs)` -> +1 / -1 / 0 opens `clip_lots` with a market order; the position is
    closed after `H_s`, or earlier when `exit_now(obs, side)` is true; then `lockout_s` without entries."""
    defaults = {"clip_lots": 10_000, "H_s": 10.0, "lockout_s": 1.0}

    def on_reset(self):
        self.side = 0
        self.t_in = 0
        self.t_free = 0
        self.exiting = False

    def on_step(self, obs):
        if not obs.valid or not obs.can_trade:
            return []
        busy = any(o.price is None for o in obs.open_orders.values())
        if self.side != 0:
            if busy:
                return []
            if obs.pos == 0 and self.exiting:
                self.side, self.exiting = 0, False
                self.t_free = obs.t + int(self.p("lockout_s") * S)
                return []
            if obs.pos != 0 and (obs.t - self.t_in >= self.p("H_s") * S or self.exit_now(obs, self.side)):
                self.exiting = True
                return [Market(self.cid("x"), -1 if obs.pos > 0 else 1, abs(obs.pos))]
            if obs.pos == 0 and not self.exiting and obs.t - self.t_in > 5 * S:
                self.side = 0          # entry never filled (book invalid or empty): give up
            return []
        if busy or obs.t < self.t_free or obs.pos != 0:
            return []
        d = self.signal(obs)
        if d:
            self.side, self.t_in = d, obs.t
            return [Market(self.cid("e"), d, self.p("clip_lots"))]
        return []

    def signal(self, obs) -> int:
        raise NotImplementedError

    def exit_now(self, obs, side) -> bool:
        return False


def finite(*xs) -> bool:
    """True if every argument is a finite number (not None, nan or inf)."""
    return all(x is not None and x == x and not math.isinf(x) for x in xs)
