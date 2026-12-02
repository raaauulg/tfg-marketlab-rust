"""Swappable execution components of the replay environments (R1, R2 and the R3-shadow replays).

* `Rules`: which market-order model, passive-fill model, latency, depletion and impact an environment uses.
* `MarketStats`: online volatility and volume of the replayed market (same definitions as the R2 calibration).
* `Propagator`: transient own impact D(t) = sum_s G(t - s) * eps_s * Y * sigma * sqrt(q_s / V), two-exponential kernel.
Fees are NOT here: they are applied in accounting (xover.analysis.metrics) for every fee schedule.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field, replace


@dataclass(frozen=True)
class ImpactParams:
    """Parameters of the R2 own-impact propagator (calibrated in xover.calib.impact, frozen in runs/calib)."""
    Y: float = 0.0                 # square-root prefactor (dimensionless)
    w: float = 0.5                 # weight of the short exponential
    tau1_s: float = 1.0
    tau2_s: float = 30.0
    phi: float = 0.0               # permanent fraction (0 = purely transient, main spec)
    delta: float = 0.5             # exponent of q / V
    q_max_over_v_s: float = 600.0  # truncation: q/V beyond the calibrated range is clipped (seconds of volume)

    def scaled(self, k: float) -> "ImpactParams":
        """Same parameters with Y multiplied by `k` (R2lo / R2hi robustness runs)."""
        return replace(self, Y=self.Y * k)


@dataclass(frozen=True)
class Rules:
    """Execution rules of a replay environment (see field comments). R1 = touch/touch, no latency, no impact."""
    name: str
    market: str = "touch"          # "touch": all at the best visible price, unlimited; "walk": walk the levels
    passive: str = "touch"         # "touch": filled when a print touches the price; "queue": queue position model
    queue_k: float = 2.0           # power of the cancellation-allocation function (queue model)
    latency_ns: int = 0            # order entry and report latency (both ways)
    depletion: bool = False        # consumed levels stay consumed until the level's next update or tau_r
    depletion_tau_ns: int = 1_000_000_000
    impact: ImpactParams | None = None


R1 = Rules("R1")


def r2_rules(impact: ImpactParams, latency_ms: float = 2.0, queue_k: float = 2.0) -> Rules:
    """R2 rules: walk the book, queue-position passive fills, order latency `latency_ms`, depletion, transient impact."""
    return Rules("R2", market="walk", passive="queue", queue_k=queue_k, latency_ns=int(latency_ms * 1e6),
                 depletion=True, impact=impact)


class MarketStats:
    """sigma: EWMA std of 1 s mid log returns (bp / sqrt(s)); V: EWMA traded volume (lots / s). Half-life 30 min;
    updated once per 100 ms step from the replayed market. Before 10 min of history the values are provisional."""
    HL_S = 1800.0

    def __init__(self):
        self.a = 1 - 2 ** (-0.1 / self.HL_S)
        self.mids: list = []
        self.var = math.nan
        self.v = math.nan

    def update(self, mid: float, traded_lots: int):
        """Feed one 100 ms step: mid in ticks and lots traded in the step."""
        self.mids.append(mid)
        if len(self.mids) > 11:
            m0 = self.mids[-11]
            if m0 == m0 and mid == mid:
                r = 1e4 * math.log(mid / m0)
                self.var = r * r if self.var != self.var else self.var + self.a * (r * r - self.var)
            self.mids = self.mids[-11:]
        x = traded_lots * 10.0
        self.v = x if self.v != self.v else self.v + self.a * (x - self.v)

    @property
    def sigma(self) -> float:
        return math.sqrt(self.var) if self.var == self.var else math.nan


@dataclass
class Propagator:
    """Own-impact displacement D(t) in bp; `events` holds (t_ns, signed impulse in bp)."""
    p: ImpactParams
    events: list = field(default_factory=list)    # (t_ns, signed impulse bp)

    def impulse_bp(self, q_lots: int, sigma: float, v: float) -> float:
        """Impulse in bp of a market order of `q_lots` given current sigma (bp/sqrt(s)) and V (lots/s); 0 if undefined."""
        if not (sigma == sigma and v == v) or v <= 0 or self.p.Y == 0:
            return 0.0
        x = min(q_lots / v, self.p.q_max_over_v_s)
        return self.p.Y * sigma * x ** self.p.delta

    def kernel(self, dt_s: float) -> float:
        """Two-exponential decay kernel G(dt) in [phi, 1]."""
        p = self.p
        tr = p.w * math.exp(-dt_s / p.tau1_s) + (1 - p.w) * math.exp(-dt_s / p.tau2_s)
        return p.phi + (1 - p.phi) * tr

    def D(self, t_ns: int) -> float:
        """Current displacement in bp (positive = prices pushed up by own buys)."""
        if not self.events:
            return 0.0
        tot = 0.0
        keep = []
        for (t0, a) in self.events:
            g = self.kernel((t_ns - t0) / 1e9)
            tot += a * g
            if self.p.phi > 0 or g > 1e-4:
                keep.append((t0, a))
        self.events = keep
        return tot

    def add(self, t_ns: int, side: int, impulse: float):
        """Record the impulse of an own order (`side` +1/-1, impulse in bp)."""
        if impulse:
            self.events.append((t_ns, side * impulse))
