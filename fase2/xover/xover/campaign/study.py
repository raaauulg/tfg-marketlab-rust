"""Study configuration: loads configs/study.yaml + configs/windows.json, resolves CAL values from the frozen
calibration outputs (runs/calib/frozen.json) and builds strategy specs and environments by name.

Locations (environment overrides):
  XOVER_ROOT  package root holding configs/, runs/, tools/ (default: the directory containing this package);
  XOVER_DATA  market tapes and caches (default: $XOVER_ROOT/cache); real tapes live in $XOVER_DATA/tapes/real.
"""
from __future__ import annotations

import itertools
import json
import os
from pathlib import Path

import numpy as np
import yaml

from dataclasses import replace

from ..env.models import R1, ImpactParams, r2_rules
from ..env.replay import ReplayEnv

ROOT = Path(os.environ.get("XOVER_ROOT") or Path(__file__).resolve().parents[2])
DATA = Path(os.environ.get("XOVER_DATA") or ROOT / "cache")
CFG = ROOT / "configs" / "study.yaml"
WINDOWS = ROOT / "configs" / "windows.json"
FROZEN = ROOT / "runs" / "calib" / "frozen.json"
TAPES = DATA / "tapes" / "real"


def load(frozen: Path | None = FROZEN) -> dict:
    """Study dict: study.yaml + `windows` (windows.json) + `frozen` (frozen calibration, None if absent/disabled)."""
    st = yaml.safe_load(CFG.read_text())
    st["windows"] = json.loads(WINDOWS.read_text())
    st["frozen"] = json.loads(Path(frozen).read_text()) if frozen and Path(frozen).exists() else None
    return st


def windows(st, period: str) -> list:
    return st["windows"][period]


def fees(st) -> dict:
    return st["fees"]["schedules"]


def impact(st, scale: float = 1.0) -> ImpactParams:
    ip = ImpactParams(**st["frozen"]["impact"])
    return ip.scaled(scale) if scale != 1.0 else ip


def rules(st, env: str):
    e = st["environments"][env]
    if e["rules"] == "R1":
        return R1
    r = r2_rules(impact(st, e.get("impact_scale", 1.0)), latency_ms=st["environments"]["R2"]["latency_ms"],
                 queue_k=st["environments"]["R2"]["queue_k"])
    return replace(r, name=env)


def replay_env(st, env: str, tape, seed: int):
    return ReplayEnv(tape, rules(st, env), seed=seed, name=env)


def _resolve(params: dict, cal: dict) -> dict:
    out = {}
    for k, v in params.items():
        if v == "CAL":
            if cal is None or k not in cal:
                raise KeyError(f"param {k} is CAL but not in frozen calibration")
            v = cal[k]
        out[k] = v
    return out


def grid_specs(st, cal_values: dict) -> list:
    """Every calibration-grid variant: [(entry, spec)]; CAL values from cal_values[entry]."""
    out = []
    for name, e in st["strategies"].items():
        if "grid" not in e:
            continue
        base = _resolve(e.get("params", {}), cal_values.get(name))
        keys = list(e["grid"])
        for combo in itertools.product(*(e["grid"][k] for k in keys)):
            out.append((name, {"name": e["cls"], "params": {**base, **dict(zip(keys, combo))}}))
    return out


def frozen_specs(st) -> dict:
    """Entry -> spec for the main ranking (headline + replicas + anchors), from runs/calib/frozen.json."""
    fz = st["frozen"]
    if fz is None:
        raise RuntimeError("runs/calib/frozen.json missing: run the calibration first")
    return {k: v for k, v in fz["specs"].items()}


def scaled(spec: dict, clip_lots: int) -> dict:
    """Same strategy at another clip; size-like params (hedge band b_lots) scale with the clip."""
    p = dict(spec["params"])
    k = clip_lots / p.get("clip_lots", 10_000)
    if "b_lots" in p:
        p["b_lots"] = max(1, int(round(p["b_lots"] * k)))
    p["clip_lots"] = clip_lots
    return {"name": spec["name"], "params": p}


def nan_mean(x):
    x = np.asarray(x, dtype=float)
    return float(np.nanmean(x)) if np.isfinite(x).any() else float("nan")
