"""Perp venue emulator: same-side fills after latency, and control P0 identical across environments."""
from xover.env.models import R1, ImpactParams, r2_rules
from xover.env.perp import PerpVenue
from xover.env.replay import ReplayEnv
from xover.features import FeaturePipeline
from xover.sdk import StrategyHost, make_strategy


def test_venue_same_side_after_latency():
    v = PerpVenue(order_latency_ns=10)
    v.submit("a", 1, 5, t=100)
    assert v.on_prints([(105, 50, 1), (111, 60, -1)]) == []
    f = v.on_prints([(112, 70, 1)])
    assert f == [[112, 1, 70, 5, 0, "a"]] and v.pos == 5 and v.in_flight == 0


def test_p0_identical_across_envs(tape):
    out = []
    for rules in (R1, r2_rules(ImpactParams(Y=0.7))):
        r = ReplayEnv(tape, rules).run(StrategyHost(make_strategy({"name": "P0", "params": {}}), pipeline=FeaturePipeline()))
        out.append(r.perp_fills)
    assert out[0] and out[0] == out[1]
