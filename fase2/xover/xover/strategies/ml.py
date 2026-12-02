"""T6: gradient-boosted trees on the shared feature vector, trained on the calibration period only
(xover/calib/t6.py). The artifact (pickle of a fitted sklearn HistGradientBoostingRegressor + metadata) is loaded by
path; its sha256 is checked against the value pinned in the params, so a strategy spec identifies one model."""
from __future__ import annotations

import hashlib
import pickle
from pathlib import Path

from ..features import VECTOR, vector
from ..sdk import register_strategy
from .base import Taker

_CACHE: dict = {}


def load_artifact(path: str, sha256: str | None):
    """Load (and cache) a T6 artifact, verifying its sha256 when pinned. If `path` does not exist (specs frozen on
    another machine record an absolute path) the file of the same name in `runs/calib/` is used; the pinned hash
    guarantees it is the same model."""
    key = (path, sha256)
    if key not in _CACHE:
        if not Path(path).exists():
            path = str(Path(__file__).resolve().parents[2] / "runs" / "calib" / Path(path).name)
        b = Path(path).read_bytes()
        h = hashlib.sha256(b).hexdigest()
        if sha256 and h != sha256:
            raise ValueError(f"model artifact {path}: sha256 {h} != pinned {sha256}")
        art = pickle.loads(b)
        if tuple(art["features"]) != VECTOR:
            raise ValueError("model artifact was trained on another feature vector")
        _CACHE[key] = art
    return _CACHE[key]


@register_strategy("T6")
class GBDT(Taker):
    """Predicts the mid return over H (bp) every decision step; enters sign(yhat) when |yhat| exceeds the calibration
    quantile `q` of |yhat| (stored in the artifact); holds H (the training horizon). It predicts on a 1 s clock
    (t a multiple of 1 s, the training sampling; also bounds the cost of tree inference at 0.7 ms per call)."""
    defaults = {**Taker.defaults, "model": "", "model_sha256": "", "q": "q999", "H_s": 10.0}

    def on_reset(self):
        super().on_reset()
        self.art = load_artifact(self.p("model"), self.p("model_sha256") or None)
        self.thr = self.art["thresholds"][self.p("q")]
        self.model = self.art["model"]

    def signal(self, obs):
        f = obs.features
        if f.n_bars < 3000 or not f.ok or obs.t % 1_000_000_000:
            return 0
        y = float(self.model.predict([vector(f)])[0])
        return 1 if y > self.thr else (-1 if y < -self.thr else 0)
