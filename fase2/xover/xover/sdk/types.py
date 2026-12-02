"""Strategy SDK data types. Strategies import only `xover.sdk` (and `xover.features`), never an environment.

Every environment (R1, R2, R3, R3-shadow) speaks the same wire format (docs/fase2/PROTOCOL.md): an observation dict per
decision step and a list of wire actions back. `Obs` is the typed view the host builds from that dict.
"""
from __future__ import annotations

from dataclasses import dataclass, field

BUY, SELL = 1, -1


@dataclass(slots=True)
class Book:
    """Top levels of the public book WITHOUT the strategy's own orders. bids best first (descending), asks ascending.
    Each level is (price_ticks, qty_lots)."""
    bids: list = field(default_factory=list)
    asks: list = field(default_factory=list)

    @property
    def best_bid(self):
        return self.bids[0][0] if self.bids else None

    @property
    def best_ask(self):
        return self.asks[0][0] if self.asks else None

    @property
    def bid_qty(self):
        return self.bids[0][1] if self.bids else 0

    @property
    def ask_qty(self):
        return self.asks[0][1] if self.asks else 0

    @property
    def two_sided(self) -> bool:
        return bool(self.bids) and bool(self.asks)

    @property
    def mid(self):
        """Mid in ticks (float) or None."""
        return (self.bids[0][0] + self.asks[0][0]) / 2 if self.bids and self.asks else None

    @property
    def spread(self):
        """Spread in ticks or None."""
        return self.asks[0][0] - self.bids[0][0] if self.bids and self.asks else None

    def depth(self, side: int, n: int) -> int:
        """Total lots in the first `n` levels of `side` (BUY = bids, SELL = asks)."""
        lv = self.bids if side == BUY else self.asks
        return sum(q for _, q in lv[:n])


@dataclass(slots=True)
class Report:
    """Own order report: st in ACCEPTED | PARTIALLY_FILLED | FILLED | CANCELED | EXPIRED | REJECTED."""
    cid: str
    st: str
    t: int
    rem: int = 0
    q: int = 0
    p: int | None = None
    mk: bool = False
    why: str | None = None


@dataclass(slots=True)
class OpenOrder:
    """Own order as tracked from reports. `price` None = market order; `rem` lots still open; `live` once ACCEPTED was seen;
    `cancel_sent` once a cancel was issued for it."""
    cid: str
    side: int
    qty: int
    price: int | None          # None = market
    rem: int
    live: bool = False         # ACCEPTED seen
    cancel_sent: bool = False


@dataclass(slots=True)
class Fill:
    """Own fill: t ns since window start, side +1/-1, price in ticks, qty in lots, maker flag."""
    t: int
    cid: str
    side: int
    price: int
    qty: int
    maker: bool


@dataclass(slots=True)
class Obs:
    """Observation of one decision step, built by the host from the wire dict (t in ns since window start; prices in ticks;
    quantities in lots). Own orders never appear in `book`; own state comes from `pos`, `open_orders`, `reports`, `fills`."""
    step: int
    t: int                       # ns since window start
    can_trade: bool
    valid: bool                  # False while the (real) book is invalid: no actions are accepted
    book: Book
    trades: list                 # [(t_ns, price, qty, aggressor)] newly visible public trades (own excluded)
    perp: list                   # [(t_ns, price, aggressor)] newly visible perp prints
    reports: list                # [Report]
    pos: int                     # position in lots (from own fills)
    open_orders: dict            # cid -> OpenOrder
    fills: list                  # [Fill] new own fills of this step
    features: object = None      # features.FeatureState (shared pipeline output)
    perp_pos: int = 0            # perp position in lots (shared perp venue emulator, xover.env.perp)
    perp_in_flight: int = 0      # signed lots of perp market orders not yet filled
    perp_fills: list = ()        # [[t_stamp, side, price, qty, 0, cid]] new perp fills of this step


# ---- actions -------------------------------------------------------------------------------------------------
@dataclass(frozen=True, slots=True)
class Limit:
    """Post-only limit order (always maker; rejected if it would cross on arrival)."""
    cid: str
    side: int
    price: int
    qty: int


@dataclass(frozen=True, slots=True)
class Market:
    """Market order (taker); fills at the environment's market-order model (R1 touch, R2/R3 walk the book)."""
    cid: str
    side: int
    qty: int


@dataclass(frozen=True, slots=True)
class PerpMarket:
    """Taker order on the perp leg (shared emulator, never sent to the spot environment)."""
    cid: str
    side: int
    qty: int


@dataclass(frozen=True, slots=True)
class Cancel:
    """Cancel the own order with client id `cid`."""
    cid: str


@dataclass(frozen=True, slots=True)
class CancelAll:
    """Cancel every resting own limit order."""
    pass


Action = Limit | Market | PerpMarket | Cancel | CancelAll


def to_wire(a) -> list:
    """Action -> wire list: ["L", cid, side, price, qty] | ["M", cid, side, qty] | ["PM", cid, side, qty] | ["C", cid] | ["X"]."""
    if isinstance(a, Limit):
        return ["L", a.cid, int(a.side), int(a.price), int(a.qty)]
    if isinstance(a, Market):
        return ["M", a.cid, int(a.side), int(a.qty)]
    if isinstance(a, PerpMarket):
        return ["PM", a.cid, int(a.side), int(a.qty)]
    if isinstance(a, Cancel):
        return ["C", a.cid]
    if isinstance(a, CancelAll):
        return ["X"]
    raise TypeError(f"not an action: {a!r}")


def from_wire(w: list):
    """Inverse of `to_wire`."""
    op = w[0]
    if op == "L":
        return Limit(w[1], w[2], w[3], w[4])
    if op == "M":
        return Market(w[1], w[2], w[3])
    if op == "PM":
        return PerpMarket(w[1], w[2], w[3])
    if op == "C":
        return Cancel(w[1])
    if op == "X":
        return CancelAll()
    raise ValueError(f"unknown wire action {w!r}")


@dataclass(slots=True)
class SessionInfo:
    """What a strategy may know about the session (never the date, never the environment)."""
    seed: int
    duration_ns: int
    step_ns: int
    start_ns: int               # first instant at which actions are accepted
    params: dict = field(default_factory=dict)
