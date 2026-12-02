"""Gym-style wrapper over any environment (R1/R2 replay or R3 bridge), for ML/RL work (no training in this study).

The environment runs in a worker thread with a host whose strategy blocks until the agent supplies actions, so the
same lock-step protocol and the same rules hold as for SDK strategies (ADR-0001). Observation = the shared feature
vector (xover.features.VECTOR) plus normalised position; action = discrete {0: flat, 1: long one clip, 2: short one
clip} executed with market orders; reward = change in mark-to-market PnL (bp of clip notional) per decision step,
gross of fees (fees are accounting, apply them in evaluation).

    env = XoverGym(lambda host: ReplayEnv(tape, r2_rules(ip)).run(host), clip_lots=10_000, every=10)
    obs, info = env.reset()
    while True:
        obs, r, done, trunc, info = env.step(a)
"""
from __future__ import annotations

import queue
import threading

import numpy as np

from .features import VECTOR, FeaturePipeline, vector
from .sdk import Market, Strategy, StrategyHost


class _Bridge(Strategy):
    name = "gym"
    defaults = {"clip_lots": 10_000, "every": 10}

    def __init__(self, obs_q, act_q, params=None):
        super().__init__(**(params or {}))
        self.obs_q, self.act_q = obs_q, act_q

    def on_reset(self):
        self.cash = 0.0

    def on_step(self, obs):
        for f in obs.fills:                       # every step, not only decision steps
            self.cash -= f.side * f.price * f.qty
        if obs.step % self.p("every") or not obs.can_trade or not obs.valid or obs.features is None or not obs.features.ok:
            return []
        self.obs_q.put(("obs", (obs, self.cash)))
        target = self.act_q.get()
        if target is None:
            raise SystemExit
        want = {0: 0, 1: 1, 2: -1}[int(target)] * self.p("clip_lots")
        in_flight = sum(o.rem * o.side for o in obs.open_orders.values() if o.price is None)
        d = want - obs.pos - in_flight
        return [Market(self.cid("g"), 1 if d > 0 else -1, abs(d))] if d else []


class XoverGym:
    """Gym-style environment (3 discrete actions, see module docstring). `run_fn(host)` runs a whole session with the
    given host; `every` = decision interval in 100 ms steps; `clip_lots` = size of one clip."""
    action_n = 3

    def __init__(self, run_fn, clip_lots: int = 10_000, every: int = 10, pipeline_kw: dict | None = None):
        self.run_fn, self.clip, self.every = run_fn, clip_lots, every
        self.pipeline_kw = pipeline_kw or {}
        self.th = None

    @property
    def observation_names(self):
        return list(VECTOR) + ["pos"]

    def _obs(self, o):
        return np.array(vector(o.features) + [o.pos / self.clip], dtype=np.float64)

    @staticmethod
    def _value(oc):
        o, cash = oc
        return cash + o.features.mid * o.pos

    def reset(self, seed=None):
        """Start an episode in a worker thread; returns (first observation, info)."""
        self.close()
        self.obs_q, self.act_q = queue.Queue(maxsize=1), queue.Queue(maxsize=1)
        strat = _Bridge(self.obs_q, self.act_q, {"clip_lots": self.clip, "every": self.every})
        host = StrategyHost(strat, pipeline=FeaturePipeline(**self.pipeline_kw), liquidate=True)

        def work():
            try:
                self.result = self.run_fn(host)
            except SystemExit:
                self.result = None
            finally:
                self.obs_q.put(("done", None))
        self.th = threading.Thread(target=work, daemon=True)
        self.th.start()
        kind, oc = self.obs_q.get()
        if kind == "done":
            raise RuntimeError("environment ended before the first decision")
        self.last = oc
        self.ref = oc[0].features.mid * self.clip
        return self._obs(oc[0]), {"t": oc[0].t}

    def step(self, action):
        """Apply `action`; returns (obs, reward, terminated, truncated, info). On termination `info["result"]` is the RunResult."""
        prev = self.last
        self.act_q.put(int(action))
        kind, oc = self.obs_q.get()
        if kind == "done":
            self.th.join()
            return self._obs(prev[0]), 0.0, True, False, {"result": self.result}
        self.last = oc
        r = 1e4 * (self._value(oc) - self._value(prev)) / self.ref
        return self._obs(oc[0]), float(r), False, False, {"t": oc[0].t}

    def close(self):
        """Stop the worker thread (if running)."""
        if self.th is not None and self.th.is_alive():
            try:
                self.act_q.put_nowait(None)
            except queue.Full:
                pass
            self.th.join(timeout=5)
        self.th = None
