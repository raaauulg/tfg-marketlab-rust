"""Replay environment R1/R2: touch vs walk fills, latency, queue model, run_many equivalence, liquidation, propagator."""
import numpy as np

from xover.env.models import R1, ImpactParams, Propagator, r2_rules
from xover.env.replay import ReplayEnv
from xover.features import FeaturePipeline
from xover.sdk import Limit, Market, Strategy, StrategyHost, make_strategy

S = 10**9


class OneShot(Strategy):
    name = "oneshot"
    defaults = {"kind": "M", "qty": 1000, "off": 0}

    def on_reset(self):
        self.done = False

    def on_step(self, obs):
        if self.done or not obs.can_trade or not obs.book.two_sided:
            return []
        self.done = True
        if self.p("kind") == "M":
            return [Market("m", 1, self.p("qty"))]
        return [Limit("l", 1, obs.book.best_bid - self.p("off"), self.p("qty"))]


def test_r1_market_fills_at_touch(tape):
    r = ReplayEnv(tape, R1, start_ns=60 * S).run(StrategyHost(OneShot(), liquidate=False))
    assert len(r.fills) == 1
    k = r.fills[0][0] // tape.step_ns
    assert r.fills[0][2] == tape.l1[k, 2]


def test_r2_walk_costs_more_than_r1(tape):
    big = 1_000_000
    a = ReplayEnv(tape, R1, start_ns=60 * S).run(StrategyHost(OneShot(qty=big), liquidate=False))
    b = ReplayEnv(tape, r2_rules(ImpactParams(Y=0.5)), start_ns=60 * S).run(StrategyHost(OneShot(qty=big), liquidate=False))
    va = sum(f[2] * f[3] for f in a.fills) / sum(f[3] for f in a.fills)
    vb = sum(f[2] * f[3] for f in b.fills) / sum(f[3] for f in b.fills)
    assert sum(f[3] for f in b.fills) == big and vb > va


def test_r2_latency_delays_fill(tape):
    r = ReplayEnv(tape, r2_rules(ImpactParams(Y=0.0)), start_ns=60 * S).run(StrategyHost(OneShot(), liquidate=False))
    assert r.fills and r.fills[0][0] >= 60 * S + 2_000_000


def test_passive_queue_fills_no_earlier_than_touch(tape):
    a = ReplayEnv(tape, R1, start_ns=60 * S).run(StrategyHost(OneShot(kind="L"), liquidate=False))
    b = ReplayEnv(tape, r2_rules(ImpactParams(Y=0.0)), start_ns=60 * S).run(StrategyHost(OneShot(kind="L"), liquidate=False))
    if b.fills:
        assert a.fills and a.fills[0][0] <= b.fills[0][0]


def test_run_many_equals_run(tape):
    specs = [{"name": "M1", "params": {}}, {"name": "T3", "params": {}}]
    pipe = FeaturePipeline()
    many = ReplayEnv(tape, R1).run_many([StrategyHost(make_strategy(s), pipeline=pipe) for s in specs])
    for s, m in zip(specs, many):
        one = ReplayEnv(tape, R1).run(StrategyHost(make_strategy(s), pipeline=FeaturePipeline()))
        assert one.fills == m.fills


def test_liquidation_flat(tape):
    for n in ("M1", "T5", "A2", "P1a"):
        r = ReplayEnv(tape, R1).run(StrategyHost(make_strategy({"name": n, "params": {}}), pipeline=FeaturePipeline()))
        assert r.end_pos == 0 and r.perp_pos == 0, n


def test_propagator_decays():
    p = Propagator(ImpactParams(Y=1.0, w=0.5, tau1_s=1, tau2_s=30))
    p.add(0, 1, 2.0)
    d0, d1, d2 = p.D(0), p.D(S), p.D(100 * S)
    assert d0 == 2.0 and d0 > d1 > d2 > 0


class RoundTrip(Strategy):
    name = "rt"
    defaults = {"qty": 2_000_000}

    def on_reset(self):
        self.k = 0

    def on_step(self, obs):
        if not obs.can_trade or not obs.book.two_sided:
            return []
        self.k += 1
        if self.k == 1:
            return [Market("b", 1, self.p("qty"))]
        if self.k == 2:
            return [Market("s", -1, self.p("qty"))]
        return []


def test_r2_round_trip_never_profits_from_own_impact(tape):
    """Buy then sell immediately: switching impact on must never make the round trip cheaper."""
    from xover.env.models import Rules
    rules = Rules("imp", market="walk", impact=ImpactParams(Y=5.0, w=0.5, tau1_s=1, tau2_s=30))
    rules0 = Rules("noimp", market="walk", impact=None)
    out = []
    for r in (rules0, rules):
        res = ReplayEnv(tape, r, start_ns=700 * S).run(StrategyHost(RoundTrip(), liquidate=False))
        out.append(-sum(f[1] * f[2] * f[3] for f in res.fills))
    assert out[1] <= out[0]
