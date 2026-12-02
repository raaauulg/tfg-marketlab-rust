"""Common constants, paths and guards of track2-rl.

Evaluation discipline (docs/fase2/mlfilter/track2-rl/PREREG.md): while developing, only the 97 development windows
(calibration + pilot, 21 Sep - 15 Oct 2026) may be loaded. `dev_windows()` returns them and `check_dev(token)` raises
on anything else (evaluation windows 16 Oct - 7 Nov are sealed). Heavy jobs run with one thread (`one_thread()`).

Locations (environment overrides):
  XOVER_ROOT    xover package root with configs/windows.json and runs/calib/frozen.json (default: `fase2/xover`);
  XOVER_DATA    market tapes (real tapes in $XOVER_DATA/tapes/real; default: $XOVER_ROOT/cache);
  MLF_DATA_DIR  development data of the mlfilter harness holding events.parquet (default:
                `<MLFILTER_ROOT>/common/data/dev`, MLFILTER_ROOT defaulting to `fase2/mlfilter`).
Output directories: runs/ and artifacts/ next to this track.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
TRACK = HERE.parent
MLFILTER = Path(os.environ.get("MLFILTER_ROOT") or TRACK.parent)
XOVER = Path(os.environ.get("XOVER_ROOT") or MLFILTER.parent / "xover")
XOVER_DATA = Path(os.environ.get("XOVER_DATA") or XOVER / "cache")
TAPES = XOVER_DATA / "tapes" / "real"
WINDOWS_JSON = XOVER / "configs" / "windows.json"
FROZEN_JSON = XOVER / "runs" / "calib" / "frozen.json"
EVENTS_PARQUET = Path(os.environ.get("MLF_DATA_DIR") or MLFILTER / "common" / "data" / "dev") / "events.parquet"
RUNS = TRACK / "runs"
ARTIFACTS = TRACK / "artifacts"

# fee schedules (bp per side), identical to xover configs/study.yaml (accounting only)
FEES = {
    "retail": {"maker_bp": 10.0, "taker_bp": 10.0},
    "vip9": {"maker_bp": 1.1, "taker_bp": 2.3},
    "lp_rebate": {"maker_bp": -0.8, "taker_bp": 2.3},
    "zero": {"maker_bp": 0.0, "taker_bp": 0.0},
}
RT_FEE_BP = {k: 2 * v["taker_bp"] for k, v in FEES.items()}      # round trip of two market orders
SIGNALS = ("T3", "T4", "T5")
DEV_FROM, DEV_TO = "20260921", "20261015"


def one_thread():
    for k in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        os.environ.setdefault(k, "1")


def _windows():
    return json.loads(WINDOWS_JSON.read_text())


def dev_windows() -> list[dict]:
    """[{token, seed, period}] for calibration + pilot, chronological."""
    w = _windows()
    out = [dict(x, period="calibration") for x in w["calibration"]] + [dict(x, period="pilot") for x in w["pilot"]]
    for x in out:
        check_dev(x["token"])
    return out


def check_dev(token: str) -> str:
    day = token[:8]
    if not (DEV_FROM <= day <= DEV_TO):
        raise PermissionError(f"window {token} is outside the development period {DEV_FROM}-{DEV_TO}: refused")
    return token


def day_of(token: str) -> str:
    return token[:8]


def frozen_spec(name: str) -> dict:
    return json.loads(FROZEN_JSON.read_text())["specs"][name]


def frozen_impact() -> dict:
    return json.loads(FROZEN_JSON.read_text())["impact"]


def tape_path(token: str) -> Path:
    check_dev(token)
    return TAPES / f"{token}.npz"


# full fee schedules with the perp legs (needed by xover.analysis.metrics.run_metrics)
FEES_FULL = {
    "retail": {"maker_bp": 10.0, "taker_bp": 10.0, "perp_maker_bp": 2.0, "perp_taker_bp": 5.0},
    "vip9": {"maker_bp": 1.1, "taker_bp": 2.3, "perp_maker_bp": 0.0, "perp_taker_bp": 1.7},
    "lp_rebate": {"maker_bp": -0.8, "taker_bp": 2.3, "perp_maker_bp": -0.5, "perp_taker_bp": 1.7},
    "zero": {"maker_bp": 0.0, "taker_bp": 0.0, "perp_maker_bp": 0.0, "perp_taker_bp": 0.0},
}
