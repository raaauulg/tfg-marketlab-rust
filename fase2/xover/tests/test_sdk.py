"""Strategy SDK: wire format, parameter validation, registry, order tracker, spec hash and seeded RNG."""
import pytest

from xover.sdk import (Cancel, CancelAll, Limit, Market, PerpMarket, Report, StrategyHost, Strategy, from_wire,
                       make_strategy, to_wire, OrderTracker, STRATEGIES, SessionInfo)


def test_wire_roundtrip():
    for a in (Limit("c1", 1, 100, 5), Market("c2", -1, 7), PerpMarket("p", 1, 3), Cancel("c1"), CancelAll()):
        assert from_wire(to_wire(a)) == a


def test_unknown_param_rejected():
    with pytest.raises(ValueError):
        make_strategy({"name": "M1", "params": {"nope": 1}})


def test_registry_has_all():
    import xover.strategies  # noqa: F401
    for n in ["M1", "M2", "M2fa", "M3", "M4", "M5", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "A0", "A1", "A2",
              "PING", "E1", "E2", "E3", "E4", "E5", "P0", "P1a", "P1b", "P2"]:
        assert n in STRATEGIES


def test_tracker_fills_and_position():
    tr = OrderTracker()
    tr.on_submit(["L", "a", 1, 100, 10])
    tr.on_report(Report("a", "ACCEPTED", 1, 10, 0, None, False, None))
    f = tr.on_report(Report("a", "PARTIAL", 2, 6, 4, 100, True, None))
    assert f.qty == 4 and tr.pos == 4 and "a" in tr.open
    tr.on_report(Report("a", "FILLED", 3, 0, 6, 100, True, None))
    assert tr.pos == 10 and "a" not in tr.open


def test_spec_hash_and_seeded_rng_deterministic():
    a, b = make_strategy({"name": "A1", "params": {}}), make_strategy({"name": "A1", "params": {}})
    info = SessionInfo(seed=5, duration_ns=10**12, step_ns=10**8, start_ns=0)
    a.reset(info), b.reset(info)
    assert a.spec_hash == b.spec_hash and a.rng.random() == b.rng.random()


class _Spam(Strategy):
    name = "spam"
    defaults = {}

    def on_step(self, obs):
        return [Market(self.cid(), 1, 1)]


def test_actions_dropped_before_start(tape):
    from xover.env.models import R1
    from xover.env.replay import ReplayEnv
    h = StrategyHost(_Spam(), liquidate=False)
    r = ReplayEnv(tape, R1, start_ns=600 * 10**9).run(h)
    assert all(f[0] >= 600 * 10**9 for f in r.fills)
    assert h.n_dropped > 0
