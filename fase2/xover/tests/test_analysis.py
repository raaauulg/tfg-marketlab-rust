"""Ranking statistics, metrics round trip, bootstrap/reliability and the confirmatory analysis (synthetic inputs)."""
import numpy as np

from xover.analysis import ranking as R
from xover.analysis.metrics import run_metrics

FEES = {"z": {"maker_bp": 0, "taker_bp": 0}, "t": {"maker_bp": 1, "taker_bp": 2, "perp_taker_bp": 1.7}}


def test_metrics_round_trip_pnl():
    mid = np.full(1000, 1_000_000.0)
    res = {"fills": [[10**9, 1, 1_000_000, 10_000, 0, "a"], [2 * 10**9, -1, 1_000_100, 10_000, 1, "b"]], "end_pos": 0,
           "strategy": {"name": "x", "params": {"clip_lots": 10_000}}}
    m = run_metrics(res, mid, FEES, 0)
    assert abs(m["gross_bp"] - 1.0) < 1e-9
    assert abs(m["net_bp[t]"] - (1.0 - 2 - 1.0001)) < 1e-3


def test_spearman_kendall_and_holm():
    a = np.arange(10.0)
    assert abs(R.spearman(a, a) - 1) < 1e-12 and abs(R.kendall(a, -a) + 1) < 1e-12 and R.inversions(a, -a) == 45
    h = R.holm_adjust({"a": 0.01, "b": 0.04, "c": 0.03})
    assert abs(h["a"] - 0.03) < 1e-12 and abs(h["c"] - 0.06) < 1e-12 and abs(h["b"] - 0.06) < 1e-12


def _study(seed=0, S=17, W=40, noise=1.0):
    rng = np.random.default_rng(seed)
    true = rng.normal(0, 1, S)
    wins = [f"202610{16 + w // 4:02d}T{6 * (w % 4):02d}Z" for w in range(W)]
    envs = {e: true[:, None] + rng.normal(0, noise, (S, W)) for e in ("R1", "R2", "R3", "R3sh2")}
    names = [f"s{i}" for i in range(S)]
    return R.Study(envs, names, wins, names)


def test_confirmatory_runs_and_decomposition_exact():
    st = _study()
    out = R.confirmatory(st, B=200)
    assert set(out["p"]) == {"H1", "H2", "H3", "H4"} and 0 <= out["p_holm"]["H1"] <= 1
    d = R.decomposition(st)
    for s in st.strategies:
        assert abs(d["cost"][s] + d["fidelity"][s] + d["endogenous"][s] - d["total"][s]) < 1e-9


def test_reliability_high_when_noise_low():
    st = _study(noise=0.1)
    assert R.split_half(st.envs["R1"], st.windows)["spearman_brown"] > 0.9


def test_romano_wolf_detects_negative():
    rng = np.random.default_rng(1)
    D = rng.normal(0, 1, (5, 80))
    D[0] -= 1.0
    blocks = R.day_blocks([f"202610{16 + w // 4:02d}T00Z" for w in range(80)])
    rw = R.romano_wolf(D, R.bootstrap_indices(blocks, 500, 0))
    assert rw["reject"][0] and sum(rw["reject"]) <= 2
