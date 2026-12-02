"""Session log for exact replay (docs/fase2/PROTOCOL.md §6).

Gzipped JSON lines: one header (protocol, session info, strategy spec + spec hash, environment descriptor), one line
per step at which the host sent actions or injections ({"k", "t", "a", "inj"}), runtime events (load/unload), and a
close line with the step count and the sha256 of the action stream. Because environments and strategies are
deterministic given (environment descriptor, seed, spec), re-running the descriptor reproduces the action stream;
`verify` checks it. A log can also be *played back* without the strategy (`Playback`) to drive an environment with
the recorded actions (used to check that an environment is deterministic under a fixed action stream)."""
from __future__ import annotations

import gzip
import hashlib
import json
from dataclasses import asdict
from pathlib import Path

from ..sdk import Strategy
from ..sdk.types import from_wire

PROTOCOL = 1


class SessionLog:
    """Writer of the gzipped JSON-lines session log (header, step, event, close lines)."""
    def __init__(self, path: Path, env: dict | None = None):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.f = gzip.open(self.path, "wt")
        self.env = env or {}
        self.h = hashlib.sha256()

    def _w(self, d):
        self.f.write(json.dumps(d, separators=(",", ":")) + "\n")

    def header(self, info, spec):
        self._w({"type": "header", "protocol": PROTOCOL, "info": asdict(info), "strategy": spec, "env": self.env})

    def step(self, k, t, wire, inj=None):
        d = {"type": "step", "k": k, "t": t, "a": wire}
        if inj:
            d["inj"] = inj
        self.h.update(json.dumps([k, wire, inj or []], separators=(",", ":")).encode())
        self._w(d)

    def event(self, t, kind, payload):
        self._w({"type": "event", "t": t, "kind": kind, "payload": payload})

    def close(self, n_steps):
        self._w({"type": "close", "steps": n_steps, "actions_sha256": self.h.hexdigest()})
        self.f.close()


def read(path: Path):
    """All lines of a session log as dicts."""
    with gzip.open(path, "rt") as f:
        return [json.loads(x) for x in f]


def action_hash(path: Path) -> str:
    """sha256 of the action stream recorded in the close line of a log."""
    return read(path)[-1]["actions_sha256"]


class Playback(Strategy):
    """Re-sends the recorded actions at the recorded steps (strategy logic not needed). Run its host with
    liquidate=False: the recorded stream already contains the liquidation orders."""
    name = "playback"
    defaults = {"log": ""}

    def on_reset(self):
        self.by_k = {r["k"]: r["a"] for r in read(Path(self.p("log"))) if r["type"] == "step"}

    def on_step(self, obs):
        return [from_wire(w) for w in self.by_k.get(obs.step, [])]


def verify(path: Path, rerun) -> dict:
    """rerun(header) -> path of a new log produced from the header's env descriptor, seed and spec."""
    rows = read(path)
    new = rerun(rows[0])
    a, b = rows[-1]["actions_sha256"], action_hash(new)
    return {"original": a, "replayed": b, "identical": a == b}
