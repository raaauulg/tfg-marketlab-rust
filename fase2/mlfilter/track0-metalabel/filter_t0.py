"""track0 filter: meta-labelling with LightGBM (one regressor per action on the expected net bp at the target fee).

params:    {"theta": float | "inf", "actions": [...]}   (the action menu, see code/actions.py)
artifacts: {"model_<action>": LightGBM text model, ...}  (sha256-pinned by the harness)
decide: a* = argmax_a pred_a; abstain if pred_a* < theta; otherwise the action as a size (v1, action "base") or an
interface-v2 Decision (market / passive entry, time exit at market).
"""
import math

import numpy as np

from mlfcommon.actions import Decision
from mlfcommon.events import FEATURES
from mlfcommon.filter import SignalFilter

DIRN = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ofi_z05", "ti1", "ti5", "ti30", "ti300", "ti900",
        "ret1", "ret10", "ret60", "ret300", "ret900", "gap03", "gap05", "gap1", "gap2", "sig")
DROP = ("n_bars", "t_s")
IDX = np.array([FEATURES.index(f) for f in FEATURES if f not in DROP])
DIDX = np.array([FEATURES.index(f) for f in DIRN])


def action_decision(a: str):
    """Action name of the menu (code/actions.py) -> filter output: 1.0 for "base" (v1 size), else a Decision."""
    if a == "base":
        return 1.0
    if a.startswith("m_H"):
        return Decision(size=1.0, hold_s=float(a[3:]), exit="time")
    pp = a.startswith("pp")
    tau, h = a[2 if pp else 1:].split("_H")
    return Decision(size=1.0, hold_s=float(h), exit="time", entry="passive", entry_ttl_s=float(tau),
                    entry_expiry="cancel", exit_exec="passive" if pp else "market", exit_ttl_s=1.0)


class MetaLabelGBM(SignalFilter):
    """Meta-labelling filter: per event, predict the net bp of every action and take the best if >= theta.
    theta = "inf" (or None) loads no model and abstains always (the frozen entries of study 2 use the equivalent
    builtin reject_all)."""
    name = "track0_metalabel"

    def __init__(self, params, artifacts, rng):
        super().__init__(params, artifacts, rng)
        th = self.params.get("theta", "inf")
        self.theta = math.inf if th in ("inf", None) else float(th)
        self.actions = list(self.params["actions"])
        self.models = []
        if self.theta < math.inf:
            import lightgbm as lgb
            for a in self.actions:
                self.models.append(lgb.Booster(model_file=str(self.artifacts[f"model_{a}"])))
        self.dec = [action_decision(a) for a in self.actions]

    def decide(self, ev):
        if not self.models:
            return 0.0
        x = ev.x
        row = np.concatenate([x[IDX], x[DIDX] * ev.side, [float(ev.side)]])[None, :]
        p = np.array([m.predict(row, num_threads=1)[0] for m in self.models])
        j = int(np.argmax(p))
        return self.dec[j] if p[j] >= self.theta else 0.0
