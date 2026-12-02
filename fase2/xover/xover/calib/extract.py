"""Feature extraction on real calibration tapes: one pass of the shared FeaturePipeline per window (through the replay
environment, so features are computed exactly as strategies see them), sampled every second.
Outputs per window: t, feature vector (features.VECTOR), imb1, vpin, mid, and also the HY coefficient inputs.
Used for: T6 training set, M3 kI slope, T2 VPIN quantiles, T4 beta (Hayashi-Yoshida), turnover statistics."""
from __future__ import annotations

import math

import numpy as np

from ..env.models import R1
from ..env.replay import ReplayEnv
from ..features import VECTOR, FeaturePipeline, vector
from ..sdk import Strategy, StrategyHost
from ..tape.tape import MarketTape


class Recorder(Strategy):
    """Strategy that records the feature vector every `every` steps (no orders); used to extract calibration data."""
    name = "recorder"
    defaults = {"every": 10}

    def on_reset(self):
        self.rows, self.t, self.aux = [], [], []

    def on_step(self, obs):
        if obs.step % self.p("every") == 0 and obs.features is not None and obs.features.ok and obs.valid:
            f = obs.features
            self.rows.append(vector(f))
            self.t.append(obs.t)
            self.aux.append([f.imb1, f.vpin, f.mid])
        return []


def extract(tp: MarketTape, vpin_bucket_lots: int) -> dict:
    """One replay (R1) of `tp` through the shared FeaturePipeline: {t ns, X (n x len(VECTOR)), aux [imb1, vpin, mid], features}."""
    rec = Recorder()
    h = StrategyHost(rec, pipeline=FeaturePipeline(vpin_bucket_lots=vpin_bucket_lots), liquidate=False)
    ReplayEnv(tp, R1, start_ns=0).run(h)
    return {"t": np.array(rec.t, dtype=np.int64), "X": np.array(rec.rows, dtype=np.float64),
            "aux": np.array(rec.aux, dtype=np.float64), "features": list(VECTOR)}


def hy_beta_terms(tp: MarketTape, D_s: float = 1.0):
    """Hayashi-Yoshida covariance of perp log-price increments (asynchronous prints) with spot-mid increments on a D-second
    grid, and the spot realised variance on the same grid. beta = cov / var_spot (summed over windows)."""
    mid = tp.mid()
    st = int(D_s * 1e9 // tp.step_ns)
    ks = np.arange(0, tp.n_steps + 1, st)
    m = mid[ks]
    ok = np.isfinite(m[1:]) & np.isfinite(m[:-1])
    ds = np.where(ok, np.log(np.where(ok, m[1:], 1) / np.where(ok, m[:-1], 1)), 0.0)
    pt, pp = tp.pp_t, np.log(tp.pp_p.astype(float))
    if len(pt) < 10:
        return 0.0, 0.0, 0.0
    t0 = ks[:-1] * tp.step_ns
    t1 = ks[1:] * tp.step_ns
    i0 = np.searchsorted(pt, t0, side="right") - 1        # last print <= start of the spot interval
    i1 = np.searchsorted(pt, t1, side="left")             # first print >= end
    good = ok & (i0 >= 0) & (i1 < len(pt))
    dp = np.where(good, pp[np.clip(i1, 0, len(pt) - 1)] - pp[np.clip(i0, 0, len(pt) - 1)], 0.0)
    return float(np.sum(dp * ds * good)), float(np.sum(ds * ds * good)), float(np.sum(dp * dp * good))


def kI_slope(ex: list) -> float:
    """OLS slope of the 1 s forward mid move (bp) on imb1 (samples every second)."""
    xs, ys = [], []
    for e in ex:
        aux = e["aux"]
        if len(aux) < 3:
            continue
        mid = aux[:, 2]
        fwd = 1e4 * (mid[1:] - mid[:-1]) / mid[:-1]
        xs.append(aux[:-1, 0])
        ys.append(fwd)
    x, y = np.concatenate(xs), np.concatenate(ys)
    g = np.isfinite(x) & np.isfinite(y)
    x, y = x[g], y[g]
    return float(np.sum((x - x.mean()) * (y - y.mean())) / np.sum((x - x.mean()) ** 2))


def vpin_quantiles(ex: list, qs=(50, 80, 95)) -> dict:
    """Quantiles (percentiles `qs`) of VPIN pooled over the calibration windows, as {"p50": ...}."""
    v = np.concatenate([e["aux"][:, 1] for e in ex])
    v = v[np.isfinite(v)]
    return {f"p{q}": float(np.percentile(v, q)) for q in qs} if len(v) else {}


def _nan(x):
    return x if x == x else math.nan
