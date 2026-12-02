"""Filter interface and loader.

A filter is a Python class in a module file. The wrapper (mlfcommon.wrapper) asks it about every signal event of the
base strategy and executes the base trade only if the returned size is > 0. The module file and every artifact are
loaded by path with a pinned sha256 (as xover's T6 does), so one spec identifies one frozen filter.

    class MyFilter(SignalFilter):
        def __init__(self, params, artifacts, rng): ...          # artifacts: name -> pathlib.Path (verified)
        def reset(self, session): ...                            # session: {"seed", "duration_s", "base", "fees"}
        def decide(self, ev: SignalEvent) -> float | Decision: ... # 0 = abstain; 1 = base size; (0, size_max]
        def on_outcome(self, out: TradeOutcome) -> None: ...     # optional: realised result of an accepted event
        def on_position(self, pv: PositionView) -> bool: ...     # optional (exit="model"): True closes the position

v2: `decide` may return a `mlfcommon.actions.Decision` (exit rule and market/passive execution); see actions.py.
"""
from __future__ import annotations

import hashlib
import importlib.util
import random
import sys
from pathlib import Path

from .events import SignalEvent, TradeOutcome


class SignalFilter:
    name = "filter"

    def __init__(self, params: dict | None = None, artifacts: dict | None = None, rng: random.Random | None = None):
        self.params = dict(params or {})
        self.artifacts = dict(artifacts or {})
        self.rng = rng or random.Random(0)

    def reset(self, session: dict) -> None:
        """Called once per session (window) before the first event. Must reset any per-session state."""

    def decide(self, ev: SignalEvent) -> float:
        raise NotImplementedError

    def on_outcome(self, out: TradeOutcome) -> None:
        """Optional feedback for stateful/online filters (contextual bandits). Default: ignore."""

    def on_position(self, pv) -> bool:
        """Called every step while a position opened with Decision(exit="model") is open. True = close now."""
        return False


class AcceptAll(SignalFilter):
    name = "accept_all"

    def decide(self, ev):
        return 1.0


class RejectAll(SignalFilter):
    name = "reject_all"

    def decide(self, ev):
        return 0.0


class ThresholdFilter(SignalFilter):
    """Accept when |feature| >= thr (a simple reference / test filter). params: {"feature": "sig", "thr": 1.0}."""
    name = "threshold"

    def decide(self, ev):
        v = ev.feature(self.params.get("feature", "sig"))
        return 1.0 if v == v and abs(v) >= float(self.params.get("thr", 0.0)) else 0.0


BUILTINS = {"accept_all": AcceptAll, "reject_all": RejectAll, "threshold": ThresholdFilter}


def sha256_file(p) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def verify(path, sha256: str | None, what: str) -> Path:
    p = Path(path)
    if not p.is_absolute():
        raise ValueError(f"{what}: path must be absolute ({path})")
    h = sha256_file(p)
    if sha256 and h != sha256:
        raise ValueError(f"{what} {p}: sha256 {h} != pinned {sha256}")
    if not sha256:
        raise ValueError(f"{what} {p}: no pinned sha256 (development: pass the value printed by `mlf sha {p}`)")
    return p


_MODCACHE: dict = {}


def load_filter(spec: dict, rng: random.Random) -> SignalFilter:
    """spec = {"builtin": "accept_all"} or
    {"module": "/abs/filter.py", "sha256": "...", "class": "Name", "params": {...},
     "artifacts": {"model": {"path": "/abs/model.pkl", "sha256": "..."}}}"""
    if "builtin" in spec:
        return BUILTINS[spec["builtin"]](spec.get("params", {}), {}, rng)
    mp = verify(spec["module"], spec.get("sha256"), "filter module")
    key = (str(mp), spec.get("sha256"))
    if key not in _MODCACHE:
        name = f"mlf_filter_{spec['sha256'][:12]}"
        sp = importlib.util.spec_from_file_location(name, mp)
        mod = importlib.util.module_from_spec(sp)
        sys.modules[name] = mod
        sp.loader.exec_module(mod)
        _MODCACHE[key] = mod
    cls = getattr(_MODCACHE[key], spec["class"])
    arts = {k: verify(a["path"], a.get("sha256"), f"artifact {k}") for k, a in spec.get("artifacts", {}).items()}
    f = cls(spec.get("params", {}), arts, rng)
    if not isinstance(f, SignalFilter):
        raise TypeError(f"{spec['class']} is not a mlfcommon.SignalFilter")
    return f
