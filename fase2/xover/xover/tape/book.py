"""Full-depth price-level book (aggregate quantity per price) with ordered access to the best levels."""
from __future__ import annotations

from itertools import islice

from sortedcontainers import SortedList


class LevelBook:
    """Price level -> quantity maps (ticks, lots) with sorted keys; side +1 = bids, -1 = asks."""
    __slots__ = ("bids", "asks", "_bk", "_ak")

    def __init__(self):
        self.bids: dict[int, int] = {}
        self.asks: dict[int, int] = {}
        self._bk = SortedList()
        self._ak = SortedList()

    def clear(self):
        """Remove every level."""
        self.bids.clear()
        self.asks.clear()
        self._bk = SortedList()
        self._ak = SortedList()

    def set(self, side: int, price: int, qty: int):
        """Set the quantity of a level (qty <= 0 removes it)."""
        d, ks = (self.bids, self._bk) if side > 0 else (self.asks, self._ak)
        if qty <= 0:
            if price in d:
                del d[price]
                ks.remove(price)
        else:
            if price not in d:
                ks.add(price)
            d[price] = qty

    def load(self, bids: dict, asks: dict):
        """Replace the whole book from two {price: qty} dicts."""
        self.bids = {p: q for p, q in bids.items() if q > 0}
        self.asks = {p: q for p, q in asks.items() if q > 0}
        self._bk = SortedList(self.bids)
        self._ak = SortedList(self.asks)

    @property
    def best_bid(self):
        return self._bk[-1] if self._bk else None

    @property
    def best_ask(self):
        return self._ak[0] if self._ak else None

    def top(self, side: int, n: int) -> list:
        """Best `n` levels of `side` as [[price, qty], ...], best first."""
        if side > 0:
            return [[p, self.bids[p]] for p in islice(reversed(self._bk), n)]
        return [[p, self.asks[p]] for p in islice(self._ak, n)]

    def iter_side(self, side: int):
        """Levels from the best outwards (side +1 = bids)."""
        if side > 0:
            for p in reversed(self._bk):
                yield p, self.bids[p]
        else:
            for p in self._ak:
                yield p, self.asks[p]

    def qty(self, side: int, price: int) -> int:
        return (self.bids if side > 0 else self.asks).get(price, 0)

    def l1(self):
        """(best bid, bid qty, best ask, ask qty); a missing side gives (None, 0)."""
        b, a = self.best_bid, self.best_ask
        return (b, self.bids[b] if b is not None else 0, a, self.asks[a] if a is not None else 0)
