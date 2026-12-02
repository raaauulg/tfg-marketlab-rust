#!/bin/bash
# Example job chain (CPU fallback for the GPU batch config code/gpu/configs/finals.json): trains the final T3/T4
# artifacts, first on the calibration period only (for the single pilot look), then on calibration+pilot (the models
# that are frozen). Outputs go to runs/finals_cpu/artifacts/<name>_<base>_s0/.
#
# Environment: PY (python with torch + the harness on PYTHONPATH, default: python), MLF_CPU_WRAPPER (optional command
# prefix to throttle CPU, e.g. "nice -n 19"; default: none). Requires the development data (not redistributed).
set -e
cd "$(dirname "$0")/.."
export PYTHONPATH="code:${PYTHONPATH:-}"
PY=${PY:-python}
W=${MLF_CPU_WRAPPER:-}
for base in T3 T4; do
  $W $PY -m mlf1.train final --base $base --model tcn --ctx-s 10 --epochs 12 --seed 0 --name tcn10_cal --periods calibration --ts-margin 0.0 --out-dir runs/finals_cpu
  $W $PY -m mlf1.train final --base $base --model tcn --ctx-s 10 --epochs 12 --seed 0 --name tcn10_all --periods calibration,pilot --ts-margin 0.0 --out-dir runs/finals_cpu
done
echo "chain finals (CPU) done"
