"""track2-rl filter for the mlfilter harness (interface v2).

Direct-method contextual policy: for every deployable arm (entry execution, exit execution, hold) a linear model
predicts the NET reward at the training fee from the event features; the filter executes the arm with the highest
prediction when it exceeds a margin, otherwise it abstains (0). The artifact (npz, sha256 pinned in the spec) holds
the per-base weights, the feature standardisation, the arm list and the decision parameters. Everything is
deterministic and needs no randomness; inference is one (A x d) matrix product per event (microseconds).

Artifact keys: features (names, in the order built by `_features`), arms (names), per base B in {T3, T4, T5}:
  W_<B> (A, d+1) weights incl. intercept, mu_<B> (d,), sd_<B> (d,), ok_<B> (A,) arm available for the base;
  margin, shrink (A,) optional additive pessimism per arm; mode ("policy" | "never" | "fixed:<arm>").
"""
from __future__ import annotations

import math

import numpy as np

from mlfcommon.actions import Decision
from mlfcommon.events import FEATURES
from mlfcommon.filter import SignalFilter

DIRECTIONAL = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60",
               "ret300", "gap03", "gap1", "sig", "ofi_z05", "ti1", "ti900", "ret900", "gap05", "gap2")
NONDIR = ("vol", "spread", "vpin", "imb1_abs", "aq_rel", "bq_rel", "depth5_bid", "depth5_ask", "n_bars", "t_s")
_IDX_DIR = [FEATURES.index(c) for c in DIRECTIONAL]
_IDX_NON = [FEATURES.index(c) for c in NONDIR]
_I_BQ, _I_AQ = FEATURES.index("bq_rel"), FEATURES.index("aq_rel")
_I_DB, _I_DA = FEATURES.index("depth5_bid"), FEATURES.index("depth5_ask")
_I_SIG = FEATURES.index("sig")
EXIT_TTL_S = 5.0


def _features(x: np.ndarray, side: int, base: str) -> np.ndarray:
    """Same transform as src/dataset_v2.py: directional features oriented by the signal side, plus own/opposite
    queue and depth, |sig| and the base indicator."""
    xd = x[_IDX_DIR] * side
    xn = x[_IDX_NON]
    own_q, opp_q = (x[_I_BQ], x[_I_AQ]) if side > 0 else (x[_I_AQ], x[_I_BQ])
    own_d, opp_d = (x[_I_DB], x[_I_DA]) if side > 0 else (x[_I_DA], x[_I_DB])
    ex = np.array([own_q, opp_q, math.log1p(own_d) if own_d >= 0 else math.nan,
                   math.log1p(opp_d) if opp_d >= 0 else math.nan, abs(x[_I_SIG]),
                   float(base == "T3"), float(base == "T4"), float(base == "T5")])
    return np.concatenate([xd, xn, ex])


def arm_decision(name: str) -> Decision:
    """Arm name 'E-XH' (E in M, P1, P5, P10; X in M, Mrev, P; H seconds) -> harness Decision."""
    e, rest = name.split("-")
    if rest.startswith("Mrev"):
        x, h = "Mrev", float(rest[4:])
    elif rest.startswith("M"):
        x, h = "M", float(rest[1:])
    else:
        x, h = "P", float(rest[1:])
    kw = {"size": 1.0, "hold_s": h, "exit": "base" if x == "Mrev" else "time"}
    if e != "M":
        kw.update(entry="passive", entry_ttl_s=float(e[1:]), entry_expiry="cancel")
    if x == "P":
        kw.update(exit_exec="passive", exit_ttl_s=EXIT_TTL_S)
    return Decision(**kw).validate()


class RLFilter(SignalFilter):
    name = "track2_rl_direct"

    def __init__(self, params, artifacts, rng):
        super().__init__(params, artifacts, rng)
        z = np.load(self.artifacts["policy"], allow_pickle=False)
        self.arms = [str(a) for a in z["arms"]]
        self.mode = str(z["mode"]) if "mode" in z.files else "policy"
        self.margin = float(self.params.get("margin", float(z["margin"]) if "margin" in z.files else 0.0))
        self.shrink = z["shrink"].astype(np.float64) if "shrink" in z.files else np.zeros(len(self.arms))
        self.W, self.mu, self.sd, self.ok = {}, {}, {}, {}
        for b in ("T3", "T4", "T5"):
            if f"W_{b}" in z.files:
                self.W[b] = z[f"W_{b}"].astype(np.float64)
                self.mu[b] = z[f"mu_{b}"].astype(np.float64)
                self.sd[b] = z[f"sd_{b}"].astype(np.float64)
                self.ok[b] = z[f"ok_{b}"].astype(bool)
        self.decisions = []
        for a in self.arms:                       # arms the harness cannot execute (hold not in HOLD_SET) are disabled
            try:
                self.decisions.append(arm_decision(a))
            except ValueError:
                self.decisions.append(None)
        dep = np.array([d is not None for d in self.decisions])
        for b in self.ok:
            self.ok[b] &= dep
        self.fixed = None
        if self.mode.startswith("fixed:"):
            self.fixed = self.arms.index(self.mode.split(":", 1)[1])
            if self.decisions[self.fixed] is None:
                raise ValueError(f"fixed arm {self.mode} is not deployable")

    def reset(self, session):
        self.base = session.get("base")
        self.n = 0

    def decide(self, ev):
        self.n += 1
        if self.mode == "never":
            return 0.0
        if self.fixed is not None:
            return self.decisions[self.fixed]
        b = ev.base
        if b not in self.W:
            return 0.0
        f = _features(ev.x, int(ev.side), b)
        f = np.where(np.isfinite(f), f, self.mu[b])        # missing features -> training mean (standardised 0)
        zf = np.append((f - self.mu[b]) / self.sd[b], 1.0)
        pred = self.W[b] @ zf - self.shrink
        pred[~self.ok[b]] = -np.inf
        a = int(np.argmax(pred))
        if pred[a] > self.margin:
            return self.decisions[a]
        return 0.0
