#!/bin/bash
# Example job chain: replay the development entries file on the 39 pilot windows in the xover environments R1/R2
# (mlfcommon.devreplay), then on the development R3-shadow tapes (scripts/shadow_replay.py).
# Needs an entries JSON in runs/dev/entries_pilot.json (see `scripts/freeze.py entries`), the xover SDK and the
# development tapes (XOVER_ROOT / XOVER_DATA, not redistributed).
#
# Environment: PY (python with torch, xover and the harness on PYTHONPATH, default: python), MLF_CPU_WRAPPER
# (optional command prefix to throttle CPU, e.g. "nice -n 19"; default: none).
set -e
cd "$(dirname "$0")/.."
export PYTHONPATH="code:${PYTHONPATH:-}"
PY=${PY:-python}
W=${MLF_CPU_WRAPPER:-}
$W $PY -m mlfcommon.devreplay runs/dev/entries_pilot.json --windows pilot --envs R1,R2 --out runs/dev/pilot_replay
$W $PY scripts/shadow_replay.py runs/dev/entries_pilot.json --out runs/dev/pilot_shadow --envs R1,R2
echo "chain pilot replays done"
