"""MarketTape round trip, L1 consistency and the shared feature vector."""
import numpy as np

from xover.env.models import R1
from xover.env.replay import ReplayEnv
from xover.features import VECTOR, FeaturePipeline, vector
from xover.sdk import Strategy, StrategyHost
from xover.tape.tape import MarketTape, derive_l1


def test_roundtrip(tmp_path, tape):
    p = tmp_path / "t.npz"
    tape.save(p)
    t2 = MarketTape.load(p)
    assert t2.content_hash() == tape.content_hash()


def test_l1_not_crossed(tape):
    l1 = derive_l1(tape)
    ok = (l1[:, 0] >= 0) & (l1[:, 2] >= 0)
    assert np.all(l1[ok, 0] < l1[ok, 2])


class Rec(Strategy):
    name = "rec"
    defaults = {}

    def on_reset(self):
        self.v = {}

    def on_step(self, obs):
        if obs.t % 1_000_000_000 == 0 and obs.features is not None and obs.features.ok:
            self.v[obs.t] = vector(obs.features)
        return []


def test_vector_length(tape):
    r = Rec()
    ReplayEnv(tape, R1).run(StrategyHost(r, pipeline=FeaturePipeline()))
    assert r.v and all(len(x) == len(VECTOR) for x in r.v.values())
