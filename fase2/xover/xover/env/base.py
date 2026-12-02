"""Environment interface. Every environment drives one or more StrategyHost objects in lock-step with the same wire
format (docs/fase2/PROTOCOL.md). Two ways to use it:

* `run(host)` / `run_many(hosts)`: whole session, returns RunResult(s);
* `reset(host)` then `step()` repeatedly (one decision step per call; used by the gym wrapper and a dashboard).
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field


@dataclass
class RunResult:
    """Outcome of one session. fills rows: [t_ns, side, price, qty, maker, cid]; prices in ticks, quantities in lots."""
    env: str
    window: str
    seed: int
    strategy: dict
    fills: list                    # [t_ns, side, price, qty, maker(0/1), cid]
    end_pos: int
    counters: dict = field(default_factory=dict)
    market: dict = field(default_factory=dict)     # tape hash / log_hash / economic_hash / run dir
    host: dict = field(default_factory=dict)       # steps, dropped actions, rejects
    inj_results: list = field(default_factory=list)
    perp_fills: list = field(default_factory=list)  # shared perp venue (host-side): [t, side, price, qty, 0, cid]
    perp_pos: int = 0

    def to_json(self) -> dict:
        """Plain dict of the result fields."""
        return dict(self.__dict__)


class Environment(ABC):
    """Interface of R1/R2 (replay) and R3 (bridge): `run(host)` plus optional `run_many` and `inject`."""
    name = "base"

    @abstractmethod
    def run(self, host) -> RunResult:
        """Run one whole session driving `host`; returns its RunResult."""
        ...

    def run_many(self, hosts) -> list:
        """Default: one session per host. Replay environments override it with a shared single pass."""
        return [self.run(h) for h in hosts]

    def inject(self, event: dict) -> dict:
        """Queue a market event (docs/fase2/PROTOCOL.md §injection). Default: not supported."""
        return {"kind": event.get("kind"), "ok": False, "reason": f"not supported by {self.name}"}
