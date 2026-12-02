"""Offline/online equivalence checks (run with the track venv):

  python -m tests.test_equiv [PART.parquet]

1. BarStore.gather (offline, batched) == canon_ctx(ctx_matrix(context(...))) (online path) for sampled events.
2. mlf1.data.tab_canonical == filter_deep.canon_tab per event.
3. Exported (traced) forward == model forward on the same inputs.
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd
import torch

import mlfcommon.data as MD
from mlfcommon.events import FEATURES

from mlf1 import data as D
from mlf1 import filter_deep as FD
from mlf1 import models as M


def main(part: str | None):
    """Returns False (skipped) when the development data is not available."""
    if part:
        df = pd.read_parquet(part)
    else:
        if not (MD.DEV / "events.parquet").exists():
            print(f"SKIP: development events not found at {MD.DEV} (market data is not redistributed)")
            return False
        df = pd.read_parquet(MD.DEV / "events.parquet")
        df = df[df["window"] == sorted(df["window"].unique())[10]]
    df = df.sample(n=min(400, len(df)), random_state=0).reset_index(drop=True)
    arr = D.arrays(df)
    n_bars = 100
    store = D.BarStore().load(np.unique(arr["window"]))
    G = store.gather(arr["window"], arr["bar_k"], arr["side"], n_bars)
    worst = 0.0
    for i in range(len(df)):
        M_on = MD.ctx_matrix(MD.context(arr["window"][i], int(arr["bar_k"][i]), n_bars / 10))
        M_on = FD.canon_ctx(M_on, int(arr["side"][i]))
        worst = max(worst, float(np.max(np.abs(M_on - G[i]))))
        x_on = FD.canon_tab(df[[f"f_{f}" for f in FEATURES]].iloc[i].to_numpy(np.float64), int(arr["side"][i]))
        assert np.allclose(np.nan_to_num(x_on), np.nan_to_num(arr["Xtab"][i]), atol=1e-6, equal_nan=True), i
    print(f"context offline/online max abs diff = {worst:.2e} over {len(df)} events; tab canonical OK")
    assert worst < 1e-3
    # traced export == eager
    sc = D.RobustScaler().fit(arr["Xtab"])
    model = M.build("tcn", n_ctx=11, n_tab=31, c=16, k=3, n_blocks=3, d=32, dropout=0.0).eval()
    exp = M.Exported(model, sc.med, sc.scale, sc.clip, 4.6, 0.5, n_bars).eval()
    tab = torch.from_numpy(arr["Xtab"][:8])
    ctx = torch.from_numpy(G[:8])
    with torch.no_grad():
        tr = torch.jit.trace(exp, (tab, ctx))
        a = exp(tab, ctx)
        b = tr(tab, ctx)
        z = torch.from_numpy(sc.transform(arr["Xtab"][:8]))
        c = model(ctx, z)["mu"]
    for u, v in zip(a, b):
        assert torch.allclose(u, v, atol=1e-6)
    assert torch.allclose(a[0], c, atol=1e-5)
    print("traced export == eager model OK; params", M.n_params(model))
    return True


def test_equiv():
    import pytest
    if main(None) is False:
        pytest.skip(f"development events not found at {MD.DEV}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)
