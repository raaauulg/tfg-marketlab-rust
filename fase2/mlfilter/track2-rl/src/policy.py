"""Policy interface of the RL filter and the strategy that hosts it in every environment.

A `Policy` is a pure function of what the strategy can know at a signal event (shared feature vector, signal id and
side, signal strength, session clock) and returns a `Decision`: skip, or execute `clips` clips with horizon `H_s`
seconds and optionally the base reversal exit. It never sees dates, environments or future data.

`FilteredTaker` re-implements the frozen T3/T4/T5 entry logic in free-run mode (same lockout after a skip as after an
exit, one position at a time) and defers every entry to the policy. With `policy=None` and `base_only=<sig>` it
reproduces the unfiltered base strategy cadence (used as a control).

Policies are serialised as artifacts (pickle + sha256 pinned in the strategy params), like T6 in xover.
"""
from __future__ import annotations

import hashlib
import math
import pickle
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from xover.features import VECTOR, vector
from xover.sdk import Market, Strategy, register_strategy
from xover.strategies.base import Taker, finite
from xover.strategies.taker import OFI, Imbalance, PerpLeadLag

S = 1_000_000_000
SIGNALS = ("T3", "T4", "T5")
BASE_H = {"T3": 5.0, "T4": 1.0, "T5": 1.0}
BASE_REV = {"T3": False, "T4": True, "T5": True}
FROZEN_PARAMS = {    # runs/calib/frozen.json (xover), copied so the strategy does not read files at run time
    "T3": {"D_s": 1, "H_s": 5.0, "clip_lots": 10000, "lockout_s": 1.0, "z": 4.0},
    "T4": {"D_s": 0.3, "H_s": 1.0, "beta": 0.7156019639620923, "clip_lots": 10000, "k": 5.0, "lockout_s": 1.0},
    "T5": {"H_s": 1.0, "clip_lots": 10000, "lockout_s": 1.0, "theta": 0.8},
}


@dataclass(slots=True)
class Decision:
    execute: bool
    clips: int = 1
    H_s: float = 1.0
    reversal: bool = False


class Policy:
    """Base: skip everything (the 0 bp reference)."""
    name = "never"

    def decide(self, sig: str, side: int, x: np.ndarray, strength: float, t_s: float) -> Decision:
        return Decision(False)


class BasePolicy(Policy):
    """Execute every signal with the base rule (unfiltered control)."""
    name = "base"

    def decide(self, sig, side, x, strength, t_s):
        return Decision(True, 1, BASE_H[sig], BASE_REV[sig])


class T4Sig(PerpLeadLag):
    def on_step(self, obs):
        g = self._g(obs)
        bar = obs.t // 100_000_000
        if finite(g) and bar != self.last_bar:
            self.last_bar = bar
            self.var = g * g if self.var != self.var else self.var + self.a * (g * g - self.var)
        self._gnow = g
        return []

    def strength(self):
        g, v = self._gnow, self.var
        return g / math.sqrt(v) if finite(g, v) and v > 0 else float("nan")


_CACHE: dict = {}


def load_policy(path: str, sha256: str | None) -> Policy:
    key = (path, sha256)
    if key not in _CACHE:
        b = Path(path).read_bytes()
        h = hashlib.sha256(b).hexdigest()
        if sha256 and h != sha256:
            raise ValueError(f"policy artifact {path}: sha256 {h} != pinned {sha256}")
        pol = pickle.loads(b)
        if getattr(pol, "features", None) is not None and tuple(pol.features) != VECTOR:
            raise ValueError("policy trained on another feature vector")
        _CACHE[key] = pol
    return _CACHE[key]


@register_strategy("RLF")
class FilteredTaker(Strategy):
    """Signals T3/T4/T5 (subset in `signals`), filtered by a policy artifact. One position at a time.
    params: policy (path, '' = never), policy_sha256, signals (comma list), base_only ('' or a signal name:
    unfiltered base rule for that signal only), clip_lots."""
    defaults = {"policy": "", "policy_sha256": "", "signals": "T3,T4,T5", "base_only": "", "clip_lots": 10_000,
                "lockout_s": 1.0, "max_clips": 1}

    def on_reset(self):
        self.sigs = [s for s in self.p("signals").split(",") if s]
        self.gen = {"T3": OFI(**FROZEN_PARAMS["T3"]), "T4": T4Sig(**FROZEN_PARAMS["T4"]),
                    "T5": Imbalance(**FROZEN_PARAMS["T5"])}
        for g in self.gen.values():
            g.reset(self.info)
        if self.p("base_only"):
            self.policy = BasePolicy()
            self.sigs = [self.p("base_only")]
        elif self.p("policy"):
            self.policy = load_policy(self.p("policy"), self.p("policy_sha256") or None)
        else:
            self.policy = Policy()
        self.t_free = {s: 0 for s in self.sigs}
        self.side = 0
        self.t_in = 0
        self.exiting = False
        self.cur = None            # (sig, Decision)
        self.lat = []              # policy latency per call (s)
        self.n_dec = {"events": 0, "executed": 0}
        self.cnt = {s: {"events": 0, "executed": 0} for s in self.sigs}

    def _exit_now(self, obs):
        sig, d = self.cur
        if not d.reversal:
            return False
        if sig == "T5":
            return obs.features.imb1 * self.side < 0
        if sig == "T4":
            g = self.gen["T4"]._gnow
            return finite(g) and g * self.side < 0
        return False

    def on_step(self, obs):
        self.gen["T4"].on_step(obs)                 # variance state, every step
        if not obs.valid or not obs.can_trade:
            return []
        busy = any(o.price is None for o in obs.open_orders.values())
        if self.side != 0:
            if busy:
                return []
            if obs.pos == 0 and self.exiting:
                self.side, self.exiting, self.cur = 0, False, None
                for s in self.sigs:
                    self.t_free[s] = max(self.t_free[s], obs.t + int(self.p("lockout_s") * S))
                return []
            if obs.pos != 0 and (obs.t - self.t_in >= self.cur[1].H_s * S or self._exit_now(obs)):
                self.exiting = True
                return [Market(self.cid("x"), -1 if obs.pos > 0 else 1, abs(obs.pos))]
            if obs.pos == 0 and not self.exiting and obs.t - self.t_in > 5 * S:
                self.side, self.cur = 0, None
            return []
        if busy or obs.pos != 0:
            return []
        f = obs.features
        if f is None or not f.ok:
            return []
        for sig in self.sigs:
            if obs.t < self.t_free[sig]:
                continue
            d = self.gen[sig].signal(obs)
            if not d:
                continue
            self.t_free[sig] = obs.t + int(self.p("lockout_s") * S)
            if sig == "T3":
                st = f.ofi_z.get(1, float("nan"))
            elif sig == "T4":
                st = self.gen["T4"].strength()
            else:
                st = f.imb1
            x = np.asarray(vector(f), dtype=np.float64)
            t0 = time.perf_counter()
            dec = self.policy.decide(sig, d, x, float(st), obs.t / S)
            self.lat.append(time.perf_counter() - t0)
            self.n_dec["events"] += 1
            self.cnt[sig]["events"] += 1
            if dec.execute and dec.clips > 0:
                self.n_dec["executed"] += 1
                self.cnt[sig]["executed"] += 1
                clips = min(int(dec.clips), int(self.p("max_clips")))
                self.side, self.t_in, self.cur = d, obs.t, (sig, dec)
                return [Market(self.cid("e"), d, clips * self.p("clip_lots"))]
        return []

    def stats(self) -> dict:
        lat = np.array(self.lat) if self.lat else np.zeros(1)
        return {"decisions": self.n_dec, "per_signal": self.cnt,
                "policy_latency_ms": {"mean": float(lat.mean() * 1e3), "p99": float(np.quantile(lat, 0.99) * 1e3),
                                      "max": float(lat.max() * 1e3), "n": int(len(self.lat))}}
