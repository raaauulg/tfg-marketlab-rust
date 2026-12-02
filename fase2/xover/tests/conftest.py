"""Shared fixtures: a 15-minute synthetic tape (seeded random walk; no market data needed).

Run from fase2/xover with `PYTHONPATH=. python -m pytest`."""
import pytest

from xover.tape.synth import make_tape


@pytest.fixture(scope="session")
def tape():
    return make_tape(seed=1, minutes=15)
