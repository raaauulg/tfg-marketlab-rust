"""Shared perp venue emulator (ADR-0009). ONE implementation used identically in R1, R2, R3 and the R3-shadow
replays: it lives in the StrategyHost, not in any environment, and is driven only by the perp prints the host
receives (the recorded aggTrades of the window, visible at stamp + perp feed latency in every environment).

Rules (declared, docs/fase2/PREREG.md §2.6):
* market (taker) orders only; an order sent at t arrives at t + ORDER_LATENCY_NS (fixed, 10 ms);
* it fills in full at the price of the first recorded aggressor print of the SAME side (buy order <- buy-aggressor
  print, which trades at the ask) with stamp >= arrival; no partial fills, no impact, no queue;
* the fill is reported to the strategy at the step at which that print becomes visible (stamp + feed latency);
* fees: perp maker/taker table of configs/study.yaml (accounting only); funding ignored (not in the archive;
  positions are short-lived and the omission is identical in every environment).
Because every environment feeds the same prints with the same visibility rule, the perp leg's fills are a
function of the strategy's perp orders only; control P0 (perp only, clock rule) must have identical PnL in R1, R2
and R3 (integration test of environment leaks).
"""
from __future__ import annotations

ORDER_LATENCY_NS = 10_000_000


class PerpVenue:
    """Perp leg emulator (rules in the module docstring). Prices in ticks, quantities in lots."""
    def __init__(self, order_latency_ns: int = ORDER_LATENCY_NS):
        self.lat = order_latency_ns
        self.pending: list = []         # [cid, side, qty, t_arrive]
        self.pos = 0
        self.fills: list = []           # [t_stamp, side, price, qty, 0, cid]
        self.last_price = None
        self.n_orders = 0

    def submit(self, cid: str, side: int, qty: int, t: int):
        """Queue a taker order sent at time `t` (ns); it arrives after the venue's order latency."""
        if qty <= 0:
            return
        self.pending.append([cid, int(side), int(qty), t + self.lat])
        self.n_orders += 1

    def on_prints(self, prints) -> list:
        """prints: newly visible [(stamp, price, aggressor)] in stamp order. Returns new fills."""
        new = []
        for (ts, p, s) in prints:
            self.last_price = p
            if not self.pending:
                continue
            keep = []
            for o in self.pending:
                if o[1] == s and ts >= o[3]:
                    f = [int(ts), o[1], int(p), o[2], 0, o[0]]
                    self.pos += o[1] * o[2]
                    self.fills.append(f)
                    new.append(f)
                else:
                    keep.append(o)
            self.pending = keep
        return new

    @property
    def in_flight(self) -> int:
        return sum(o[1] * o[2] for o in self.pending)
