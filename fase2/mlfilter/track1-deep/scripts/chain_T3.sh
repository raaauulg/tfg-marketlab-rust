#!/bin/bash
# Example job chain (kept as documentation of the T3 development workflow, run from any directory).
# Trains a latency-probe artifact, then cross-validates the model families on T3 (calibration period) and writes a
# ranking-diagnostics report. Takes hours on CPU; the same runs are normally executed as a GPU batch job
# (code/gpu/configs/sweep_T3.json via code/gpu/gpu_job.py).
#
# Environment: PY (python with torch + the harness on PYTHONPATH, default: python), MLF_CPU_WRAPPER (optional command
# prefix to throttle CPU, e.g. "nice -n 19"; default: none), MLF_BENCH_WINDOW (window token for the latency bench,
# default: first window of the base). Requires the development data (not redistributed).
set -e
cd "$(dirname "$0")/.."
export PYTHONPATH="code:${PYTHONPATH:-}"
PY=${PY:-python}
W=${MLF_CPU_WRAPPER:-}
mkdir -p runs/cv
$W $PY -m mlf1.train final --base T3 --model tcn --ctx-s 10 --epochs 1 --name lat_tcn10 --seed 0 --periods calibration --margin 1.0
$W $PY -m mlf1.bench_latency artifacts/lat_tcn10_T3_s0 "${MLF_BENCH_WINDOW:-}" 3000
for cfg in "gbdt gbdt_b1 10" "mlp mlp_b2 10" "tcn tcn10 10" "gru gru10 10" "tfm tfm10 10" "tcn tcn30 30"; do
  set -- $cfg
  $W $PY -m mlf1.train cv --base T3 --model $1 --ctx-s $3 --epochs 12 --name $2 --seed 0
done
$W $PY -m mlf1.analyze runs/cv/gbdt_b1_T3_s0 runs/cv/mlp_b2_T3_s0 runs/cv/tcn10_T3_s0 runs/cv/gru10_T3_s0 \
  runs/cv/tfm10_T3_s0 runs/cv/tcn30_T3_s0 > runs/cv/analyze_T3.txt 2>&1
echo "chain T3 done"
