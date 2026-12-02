"""Example filter: logistic score on a few event features, weights from an .npz artifact (pinned sha256).
Shows the whole contract: artifacts by name, per-session reset, decide() -> size, optional on_outcome()."""
import numpy as np

from mlfcommon.events import FEATURES
from mlfcommon.filter import SignalFilter


class LogisticFilter(SignalFilter):
    name = "example_logistic"

    def __init__(self, params, artifacts, rng):
        super().__init__(params, artifacts, rng)
        z = np.load(self.artifacts["weights"])
        self.cols = [FEATURES.index(c) for c in z["features"]]
        self.w, self.b = z["w"], float(z["b"])
        self.thr = float(self.params.get("p_min", 0.5))

    def reset(self, session):
        self.n_out = 0

    def decide(self, ev):
        x = np.nan_to_num(ev.x[self.cols])
        p = 1.0 / (1.0 + np.exp(-(x @ self.w + self.b)))
        return 1.0 if p >= self.thr else 0.0

    def on_outcome(self, out):
        self.n_out += 1
