"""Strategy base class (lock-step): the environment advances one decision step, the host builds an `Obs`,
`on_step` returns actions. Deterministic: any randomness must come from `self.rng` (seeded from the session seed)."""
from __future__ import annotations

import hashlib
import json
import random

from .types import Obs, SessionInfo

# Wake mask bits (docs/fase2/PROTOCOL.md): a strategy that sets `self.sleep_ns` > 0 is not called again until that
# time has passed, unless an event in `self.wake_mask` happens. Only matters for sub-100 ms grids in R3.
WAKE_TRADES, WAKE_REPORTS, WAKE_L1, WAKE_BOOK, WAKE_PERP = 1, 2, 4, 8, 16


class Strategy:
    """Base class. Subclasses set `defaults` (the only accepted params; unknown ones raise), may set `needs_perp`, and
    implement `on_reset` / `on_step`. `spec` = {name, params} identifies a strategy; `spec_hash` pins it in logs.
    Optional pacing for sub-100 ms grids (R3): set `sleep_ns` and `wake_mask` inside `on_step`."""
    name = "base"
    family = ""
    defaults: dict = {}
    needs_perp = False

    def __init__(self, **params):
        unknown = set(params) - set(self.defaults)
        if unknown:
            raise ValueError(f"{self.name}: unknown params {sorted(unknown)}; accepted {sorted(self.defaults)}")
        self.params = {**self.defaults, **params}
        self.info: SessionInfo | None = None
        self.rng = random.Random(0)
        self._n = 0
        self.sleep_ns = 0
        self.wake_mask = 0

    # ---- identity ------------------------------------------------------------------------------------------
    @property
    def spec(self) -> dict:
        """{"name", "params"} of this instance (what is stored in results and session logs)."""
        return {"name": self.name, "params": self.params}

    @property
    def spec_hash(self) -> str:
        """First 16 hex digits of the sha256 of the canonical JSON of `spec`; also seeds `self.rng` together with the session seed."""
        return hashlib.sha256(json.dumps(self.spec, sort_keys=True).encode()).hexdigest()[:16]

    # ---- lifecycle -----------------------------------------------------------------------------------------
    def reset(self, info: SessionInfo) -> None:
        """Start a session: stores `info`, reseeds `self.rng` from (session seed, spec hash), clears pacing, calls `on_reset`."""
        self.info = info
        self.rng = random.Random((info.seed * 1_000_003) ^ int(self.spec_hash, 16))
        self._n = 0
        self.sleep_ns = 0
        self.wake_mask = 0
        self.on_reset()

    def on_reset(self) -> None:
        """Override: initialise per-session state."""

    def on_step(self, obs: Obs) -> list:
        """Called once per decision step; returns a list of actions (`xover.sdk.types`). Must not read anything but `obs`."""
        raise NotImplementedError

    def cid(self, tag: str = "o") -> str:
        """Fresh client order id `<tag><n>` (unique within the session)."""
        self._n += 1
        return f"{tag}{self._n}"

    def p(self, k):
        """Parameter value by name."""
        return self.params[k]
