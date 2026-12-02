"""Extended filter decision (interface v2): size + exit rule + execution style of each leg.

`SignalFilter.decide(ev)` may return
  * a number: the size (v1 contract). 0 = abstain; the base trade is executed unchanged (market in, base exit rule);
  * a `Decision` (or a dict with its fields): size, exit rule and execution of entry and exit.

A `Decision` equal to the default (`Decision(size=s)`) is executed by the base strategy itself, exactly as the v1
number `s`; anything else is executed by the wrapper's managed-trade machine (mlfcommon.wrapper.ManagedTrade).

Exit rules (`exit`):
  "base"     hold `hold_s` (default: the base H_s) or until the base exit condition (T4/T5), as the base does;
  "time"     hold exactly `hold_s` (no base condition);
  "barrier"  take profit `tp_bp` / stop `sl_bp` / trailing stop `trail_bp` on the mid return since the entry vwap
             (bp, in the trade's direction), vertical barrier `hold_s`;
  "model"    the filter's `on_position(pv)` is called every step while the position is open and closes it when it
             returns True; vertical barrier `hold_s` (always enforced).
`tp_bp` / `sl_bp` / `trail_bp` may be combined with "base", "time" and "model" too (they are checked first).

Execution (`entry`, `exit_exec`):
  "market"   market order (taker);
  "passive"  post-only limit order joining the touch (`offset` ticks inside it, clamped so that it never crosses:
             with BTCUSDT's 1-tick spread an inside order is the touch), alive `ttl_s`; on expiry the rest is
             cancelled and then either dropped (`entry_expiry="cancel"`, the trade is skipped or kept with the
             partial fill) or sent as a market order (`"market"`). A passive exit always converts to market on
             expiry (the position must close).
Fills of passive orders follow each environment's own rules (R1 touch, R2 queue model, R3 matching engine): the
wrapper only sends orders.
"""
from __future__ import annotations

from dataclasses import dataclass, fields

HOLD_SET = (0.5, 1.0, 2.0, 5.0, 10.0, 30.0, 60.0)     # allowed vertical barriers (s)
TTL_MAX_S = 10.0
EXITS = ("base", "time", "barrier", "model")
EXECS = ("market", "passive")
EXPIRY = ("cancel", "market")


@dataclass(frozen=True)
class Decision:
    size: float = 1.0
    hold_s: float | None = None          # None = the base H_s; otherwise one of HOLD_SET
    exit: str = "base"
    tp_bp: float | None = None
    sl_bp: float | None = None
    trail_bp: float | None = None
    entry: str = "market"
    entry_offset: int = 0
    entry_ttl_s: float = 1.0
    entry_expiry: str = "cancel"
    exit_exec: str = "market"
    exit_offset: int = 0
    exit_ttl_s: float = 1.0

    def validate(self) -> "Decision":
        if self.hold_s is not None and float(self.hold_s) not in HOLD_SET:
            raise ValueError(f"hold_s {self.hold_s} not in {HOLD_SET}")
        if self.exit not in EXITS or self.entry not in EXECS or self.exit_exec not in EXECS:
            raise ValueError(f"bad exit/entry/exit_exec: {self.exit}/{self.entry}/{self.exit_exec}")
        if self.entry_expiry not in EXPIRY:
            raise ValueError(f"entry_expiry must be one of {EXPIRY}")
        for k in ("entry_ttl_s", "exit_ttl_s"):
            v = float(getattr(self, k))
            if not 0.1 <= v <= TTL_MAX_S:
                raise ValueError(f"{k} must be in [0.1, {TTL_MAX_S}] s")
        if self.entry_offset < 0 or self.exit_offset < 0:
            raise ValueError("offsets are >= 0 ticks (inside the touch)")
        for k in ("tp_bp", "sl_bp", "trail_bp"):
            v = getattr(self, k)
            if v is not None and not v > 0:
                raise ValueError(f"{k} must be > 0 bp")
        if self.exit == "barrier" and self.tp_bp is None and self.sl_bp is None and self.trail_bp is None:
            raise ValueError("exit='barrier' needs tp_bp, sl_bp or trail_bp")
        return self

    @property
    def is_default(self) -> bool:
        """True when the base strategy can execute it unchanged (market in, base exit, base H_s)."""
        d = Decision(size=self.size)
        return all(getattr(self, f.name) == getattr(d, f.name) for f in fields(self))


def as_decision(out) -> Decision | None:
    """Filter output -> Decision (None for a plain number: the v1 path)."""
    if isinstance(out, Decision):
        return out.validate()
    if isinstance(out, dict):
        return Decision(**out).validate()
    return None


@dataclass
class PositionView:
    """What `on_position` sees while a managed position is open (no date, no environment)."""
    base: str
    event_id: int
    side: int
    qty_lots: int
    t_ns: int                 # now, ns since window start
    t_entry_ns: int
    entry_px: float           # entry vwap (ticks)
    ret_bp: float             # mid return since entry, in the trade's direction (bp)
    peak_bp: float            # max ret_bp so far
    book: object
    _feat: object = None      # callable -> FEATURES vector now (computed lazily)

    def features(self):
        return self._feat()
