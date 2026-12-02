"""Resume-from-checkpoint test for train_torch (preemption safety):
train 1 epoch with a checkpoint path, then call again with epochs=2 and the same path -> must resume at epoch 1 and
the first history entry must be identical.   python -m tests.test_resume"""
from __future__ import annotations

import shutil
from pathlib import Path

import numpy as np

from mlf1 import data as D
from mlf1 import train as T

ROOT = Path(__file__).resolve().parents[2]


def main():
    import mlfcommon.data as MD
    if not (MD.DEV / "events.parquet").exists():
        print(f"SKIP: development events not found at {MD.DEV} (market data is not redistributed)")
        return False
    out = ROOT / "scratch" / "resume_test"
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    args = T.parser().parse_args(["cv", "--name", "r", "--base", "T3", "--model", "tcn", "--ctx-s", "5",
                                  "--epochs", "1", "--max-train", "2000", "--patience", "5"])
    df = D.load(["T3"], ["calibration"])
    df = df[df["day"] <= "20260924"].reset_index(drop=True)
    arr = D.arrays(df)
    store = D.BarStore().load(np.unique(arr["window"]))
    idx = np.flatnonzero(np.isfinite(arr["gross"]))
    tr, va = D.inner_split(df, idx, 0.3)
    ck = out / "f.ckpt"
    m1, _, bt1, h1 = T.train_torch(args, arr, store, tr, va, 7, None, ck)
    assert ck.exists() and len(h1) == 1
    args.epochs = 2
    m2, _, bt2, h2 = T.train_torch(args, arr, store, tr, va, 7, None, ck)
    assert len(h2) == 2 and h2[0] == h1[0], (h1, h2)
    # a fresh 2-epoch run with the same seed must match the resumed one (deterministic resume)
    ck2 = out / "g.ckpt"
    m3, _, bt3, h3 = T.train_torch(args, arr, store, tr, va, 7, None, ck2)
    d = max(abs(h2[i]["val_loss"] - h3[i]["val_loss"]) for i in range(2))
    print(f"resume OK: epochs {len(h2)}; val-loss difference resumed vs fresh = {d:.2e}")
    assert d < 1e-3
    shutil.rmtree(out, ignore_errors=True)
    return True


def test_resume():
    import pytest
    import mlfcommon.data as MD
    if main() is False:
        pytest.skip(f"development events not found at {MD.DEV}")


if __name__ == "__main__":
    main()
