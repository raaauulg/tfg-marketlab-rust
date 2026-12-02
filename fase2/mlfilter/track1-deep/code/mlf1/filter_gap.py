"""Mechanistic ablation filter for T4 (no learning): trade only on large perp->spot dislocations in the signal's
direction and hold a fixed time so that the spot can catch up.

    accept iff  side * gap1 > thr_bp      (gap1 = perp 1 s return - spot 1 s return, bp; FEATURES "gap1")
    executed as Decision(size=1, hold_s=hold_s, exit="time", entry="market", exit_exec="market")

Parameters (spec "params"): {"thr_bp": 5.0, "hold_s": 10.0}. Deterministic; no artifacts; identical in every
environment. Its official result tests one falsifiable prediction: the catch-up exists only if the (simulated) spot
follows the real perp feed.
"""
from __future__ import annotations

from mlfcommon.actions import Decision
from mlfcommon.filter import SignalFilter


class GapFilter(SignalFilter):
    name = "gap_rule"

    def __init__(self, params, artifacts, rng):
        super().__init__(params, artifacts, rng)
        self.thr = float(self.params.get("thr_bp", 5.0))
        self.hold = float(self.params.get("hold_s", 10.0))
        self.n_calls = self.n_acc = 0

    def reset(self, session):
        self.n_calls = self.n_acc = 0

    def decide(self, ev):
        self.n_calls += 1
        if ev.base != "T4":
            return 0.0
        g = ev.feature("gap1") * ev.side
        if g == g and g > self.thr:
            self.n_acc += 1
            return Decision(size=1.0, hold_s=self.hold, exit="time", entry="market", exit_exec="market")
        return 0.0
