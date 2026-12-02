"""Filtro en línea (interfaz `mlfcommon.filter.SignalFilter`): evalúa un programa-regla sobre los rasgos del evento
más los derivados del contexto de 31 s y el estado de sesión. Carga la regla de un artefacto JSON fijado por sha256.

Artefacto: {"base": "T5", "rule": <rules.to_json>, "features": [...ALL...], "size": 1.0, "version": 1}
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np

# el módulo se carga por ruta (mlfcommon.filter.load_filter); garantizamos que t3d sea importable
_HERE = Path(__file__).resolve().parent
if str(_HERE.parent) not in sys.path:
    sys.path.insert(0, str(_HERE.parent))

from mlfcommon.filter import SignalFilter  # noqa: E402

from t3d.features import ALL, CTX_S, SessionState, derived, full_vector, touch_queues  # noqa: E402
from t3d.rules import evaluate_one, from_json  # noqa: E402

try:                                                   # interfaz v2 (acciones): opcional
    from mlfcommon.actions import Decision
except Exception:                                      # arnés v1
    Decision = None


class RuleFilter(SignalFilter):
    name = "t3d_rule"

    def __init__(self, params, artifacts, rng):
        super().__init__(params, artifacts, rng)
        art = json.loads(Path(self.artifacts["rule"]).read_text())
        if tuple(art["features"]) != ALL:
            raise ValueError("el artefacto se construyó con otro orden de rasgos")
        self.base = art["base"]
        self.rule = from_json(art["rule"])
        self.size = float(art.get("size", 1.0))
        self.action = art.get("action")                 # v2: dict con campos de Decision (sin size) o None
        if self.action and Decision is None:
            raise RuntimeError("el artefacto pide una acción v2 pero el arnés no tiene mlfcommon.actions")
        self.state = SessionState()
        self.probe = [] if self.params.get("probe") else None     # depuración: guarda (eid, t_ns, side, vector, aceptado)
        self.outcomes = [] if self.params.get("probe") else None  # depuración: TradeOutcome de los eventos aceptados

    def reset(self, session):
        if self.base != "*" and session.get("base") not in (None, self.base):
            raise ValueError(f"filtro para {self.base}, base {session.get('base')}")
        self.session_base = session.get("base")
        self.state = SessionState()

    def decide(self, ev) -> float:
        last_s, last_dir_s = self.state.before(ev.t_ns, ev.side)
        self.state.after(ev.t_ns, ev.side)
        qs, qo = touch_queues(ev.book, ev.side)
        der = derived(ev.context(CTX_S), ev.side, ev.x, last_s, last_dir_s, qs, qo)
        v = full_vector(ev.x, der, ev.side)
        ok = evaluate_one(self.rule, v)
        if self.probe is not None:
            self.probe.append((ev.event_id, ev.t_ns, ev.side, v, ok))
        if not ok:
            return 0.0
        if self.action:
            return Decision(size=self.size, **self.action)
        return self.size

    def on_outcome(self, out) -> None:
        if self.outcomes is not None:
            self.outcomes.append(out)
