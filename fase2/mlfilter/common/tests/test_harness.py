"""Harness tests.

    python -m pytest -q fase2/mlfilter/common/tests        (venv from common/tools/mkvenv.sh)

Tests that replay a market tape need the real tape of window 20260922T06Z (not redistributed; $XOVER_DATA/tapes/real,
see fase2/xover) and are skipped when it is absent. The checks cover: MLF + accept_all reproduces the base strategy
exactly; online context bars equal the offline ones; evaluation/sealed windows are refused; sha256 pinning of filter
modules; interface-v2 Decision validation and managed-trade execution (market and passive legs).
"""
import json
import random
from pathlib import Path

import numpy as np
import pytest

from xover.campaign import study as XS
from xover.features import FeaturePipeline
from xover.sdk import StrategyHost, make_strategy
from xover.tape.tape import MarketTape

import mlfcommon  # noqa: F401
from mlfcommon import dataset as D
from mlfcommon.data import ctx_matrix
from mlfcommon.devreplay import mlf_spec
from mlfcommon.filter import SignalFilter, load_filter, sha256_file

TOK = "20260922T06Z"


@pytest.fixture(scope="module")
def tape():
    path = XS.TAPES / f"{TOK}.npz"
    if not path.exists():
        pytest.skip(f"market tape {path} not available (market data is not redistributed)")
    return D.truncate(MarketTape.load(XS.TAPES / f"{TOK}.npz"), 1800)


def _seed():
    return {w["token"]: w["seed"] for w in D.dev_windows()}[TOK]


@pytest.mark.parametrize("base", ["T3", "T4", "T5"])
def test_accept_all_is_the_base(tape, base):
    st = XS.load()
    sp = D.base_specs(st)
    pipe = FeaturePipeline()
    h1 = StrategyHost(make_strategy(sp[base]), pipeline=pipe)
    h2 = StrategyHost(make_strategy(mlf_spec({"base": base, "filter": {"builtin": "accept_all"}}, sp)), pipeline=pipe)
    r1, r2 = XS.replay_env(st, "R2", tape, _seed()).run_many([h1, h2])
    assert [f[:5] for f in r1.fills] == [f[:5] for f in r2.fills]


class Capture(SignalFilter):
    seen = []

    def decide(self, ev):
        if len(Capture.seen) < 50:
            Capture.seen.append((ev.base, ev.t_ns // 100_000_000, ev.context(5.0), ev.x.copy()))
        return 0.0


def test_context_online_equals_offline(tape, tmp_path):
    src = Path(__file__).with_name("_capture_filter.py")
    src.write_text("from mlfcommon.filter import SignalFilter\n"
                   "SEEN = []\n"
                   "class Capture(SignalFilter):\n"
                   "    def decide(self, ev):\n"
                   "        if len(SEEN) < 50:\n"
                   "            SEEN.append((ev.base, ev.t_ns // 100_000_000, ev.context(5.0), ev.x.copy()))\n"
                   "        return 0.0\n")
    spec = {"module": str(src), "sha256": sha256_file(src), "class": "Capture"}
    recs, bars, hosts = D.run_record(tape, _seed(), flt=spec)
    f = hosts[0].strategy.filter
    import sys
    seen = sys.modules[type(f).__module__].SEEN
    assert seen
    for base, k, ctx, x in seen:
        n = 50
        for c, a in ctx.items():
            b = bars[c][k + 1 - n:k + 1]
            assert np.allclose(a, b, equal_nan=True), c
        assert ctx_matrix(ctx).shape == (50, 11)
    r0 = recs[seen[0][0]][0]
    assert np.allclose(r0["x"], seen[0][3], equal_nan=True)
    src.unlink()


def test_guards():
    with pytest.raises(PermissionError):
        D.guard("20261016T00Z")
    with pytest.raises(PermissionError):
        D.guard("20261108T00Z")


def test_sha_pinned(tmp_path):
    m = tmp_path / "f.py"
    m.write_text("from mlfcommon.filter import SignalFilter\nclass F(SignalFilter):\n    def decide(self, ev):\n        return 1\n")
    with pytest.raises(ValueError):
        load_filter({"module": str(m), "sha256": "0" * 64, "class": "F"}, random.Random(0))
    f = load_filter({"module": str(m), "sha256": sha256_file(m), "class": "F"}, random.Random(0))
    assert f.decide(None) == 1


# ---- interface v2 (Decision) ------------------------------------------------------------------------------------
def _decision_filter(tmp_path, body: str, name="Dec"):
    m = tmp_path / f"{name.lower()}_filter.py"
    m.write_text("from mlfcommon.filter import SignalFilter\nfrom mlfcommon.actions import Decision\n"
                 f"class {name}(SignalFilter):\n    def decide(self, ev):\n        return {body}\n")
    return {"module": str(m), "sha256": sha256_file(m), "class": name}


@pytest.mark.parametrize("base", ["T3", "T4", "T5"])
def test_managed_market_equals_base(tape, tmp_path, base):
    """A non-default Decision that reproduces the base rule (market in, base exit, base H_s) runs through the
    managed-trade machine and must give the base's fills exactly."""
    st = XS.load()
    sp = D.base_specs(st)
    H = float(sp[base]["params"]["H_s"])
    flt = _decision_filter(tmp_path, f"Decision(size=1.0, hold_s={H})")
    pipe = FeaturePipeline()
    h1 = StrategyHost(make_strategy(sp[base]), pipeline=pipe)
    h2 = StrategyHost(make_strategy(mlf_spec({"base": base, "filter": flt}, sp)), pipeline=pipe)
    r1, r2 = XS.replay_env(st, "R2", tape, _seed()).run_many([h1, h2])
    assert h2.strategy.summary["managed"] > 0
    assert [f[:5] for f in r1.fills] == [f[:5] for f in r2.fills]


def test_passive_round_trip(tape, tmp_path):
    st = XS.load()
    sp = D.base_specs(st)
    flt = _decision_filter(tmp_path, 'Decision(size=1.0, hold_s=5.0, exit="time", entry="passive", entry_ttl_s=2.0, '
                                     'exit_exec="passive", exit_ttl_s=2.0)', "Pas")
    pipe = FeaturePipeline()
    res = {}
    for env in ("R1", "R2"):
        h = StrategyHost(make_strategy(mlf_spec({"base": "T3", "filter": flt}, sp)), pipeline=pipe)
        r = XS.replay_env(st, env, tape, _seed()).run_many([h])[0]
        s = h.strategy.summary
        assert s["passive_entries"] == s["managed"] > 0
        fills = r.fills
        assert sum(f[1] * f[3] for f in fills) == 0          # flat at the end
        assert any(f[4] for f in fills)                     # some maker fills
        res[env] = s["passive_entry_fill"]
    assert res["R1"] >= res["R2"]                           # touch rule fills at least as often as the queue model


def test_decision_validation():
    from mlfcommon.actions import Decision, as_decision
    with pytest.raises(ValueError):
        as_decision({"hold_s": 7.0})
    with pytest.raises(ValueError):
        as_decision({"exit": "barrier"})
    assert Decision(size=0.5).is_default and not Decision(entry="passive").is_default
