"""Session log playback reproduces the action stream; gym episode runs to the end."""
from xover.env.models import R1
from xover.env.replay import ReplayEnv
from xover.features import FeaturePipeline
from xover.gym import XoverGym
from xover.sdk import StrategyHost, make_strategy
from xover.session.log import Playback, SessionLog, read


def test_log_and_playback_reproduce(tmp_path, tape):
    p = tmp_path / "s.jsonl.gz"
    h = StrategyHost(make_strategy({"name": "T3", "params": {}}), pipeline=FeaturePipeline(), log=SessionLog(p))
    r1 = ReplayEnv(tape, R1).run(h)
    rows = read(p)
    assert rows[0]["type"] == "header" and rows[-1]["type"] == "close"
    h2 = StrategyHost(Playback(log=str(p)), pipeline=FeaturePipeline(), liquidate=False)
    r2 = ReplayEnv(tape, R1).run(h2)
    assert [f[:5] for f in r1.fills] == [f[:5] for f in r2.fills]


def test_gym_episode(tape):
    g = XoverGym(lambda host: ReplayEnv(tape, R1).run(host), every=50)
    obs, info = g.reset()
    n, done = 0, False
    while not done and n < 10_000:
        obs, r, done, trunc, info = g.step(1 if n % 2 else 2)
        n += 1
    assert done and n > 5
