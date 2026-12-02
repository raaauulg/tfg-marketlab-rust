"""The GPU shim must reproduce the real harness: constants, bars/context/ctx_matrix from bars.parquet, folds and
policy_pnl.   python -m tests.test_shim

Needs the development data export (events.parquet + bars.parquet) in MLF_EXPORT_DIR (default
`<MLFILTER_ROOT>/common/data/export`); skips cleanly when it is absent (market data is not redistributed)."""
from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
SHIM = ROOT / "code" / "gpu" / "shim" / "mlfcommon"
MLF_ROOT = Path(os.environ.get("MLFILTER_ROOT", ROOT.parent))
EXPORT = Path(os.environ.get("MLF_EXPORT_DIR", MLF_ROOT / "common" / "data" / "export"))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def main():
    if not (EXPORT / "events.parquet").exists():
        print(f"SKIP: development data export not found at {EXPORT}")
        return False
    import mlfcommon.cv as RCV
    import mlfcommon.data as RD
    import mlfcommon.events as RE
    pkg = load("shim_mlfcommon", SHIM / "__init__.py")
    sys.modules["shim_mlfcommon"] = pkg
    SE = load("shim_mlfcommon.events", SHIM / "events.py")
    SD = load("shim_mlfcommon.data", SHIM / "data.py")
    SCV = load("shim_mlfcommon.cv", SHIM / "cv.py")
    assert tuple(SE.FEATURES) == tuple(RE.FEATURES) and SE.CTX_F64 == RE.CTX_F64 and SE.CTX_F32 == RE.CTX_F32
    assert tuple(SD.CTX_CHANNELS) == tuple(RD.CTX_CHANNELS)
    SD.DEV = EXPORT
    os.environ["MLF_BARS_CACHE"] = str(ROOT / "scratch" / "bars_cache_test")
    w = "20260930T06Z"
    rb, sb = RD.bars(w), SD.bars(w)
    for k in rb:
        assert np.allclose(rb[k], sb[k], equal_nan=True), k
    for k in (5, 123456, 215949):
        a = RD.ctx_matrix(RD.context(w, k, 30.0))
        b = SD.ctx_matrix(SD.context(w, k, 30.0))
        assert np.allclose(a, b, atol=1e-6), k
    df = RD.load_events(bases=["T3"], periods=["calibration"])
    df2 = SD.load_events(EXPORT / "events.parquet", bases=["T3"], periods=["calibration"])
    assert len(df) == len(df2) and (df["t_ns"].to_numpy() == df2["t_ns"].to_numpy()).all()
    f1, f2 = RCV.purged_day_folds(df, 5, 1.0, 60.0), SCV.purged_day_folds(df2, 5, 1.0, 60.0)
    for (a1, b1), (a2, b2) in zip(f1, f2):
        assert np.array_equal(a1, a2) and np.array_equal(b1, b2)
    rng = np.random.default_rng(0)
    size = (rng.random(len(df)) < 0.01).astype(float)
    t1, t2 = RCV.policy_pnl(df, size), SCV.policy_pnl(df2, size)
    assert np.allclose(t1["pnl_vip9"].to_numpy(), t2["pnl_vip9"].to_numpy())
    assert list(t1.columns) == list(t2.columns)
    print("shim == harness: constants, bars, context, events, folds, policy_pnl OK")
    return True


def test_shim():
    import pytest
    if main() is False:
        pytest.skip(f"development data export not found at {EXPORT}")


if __name__ == "__main__":
    main()
