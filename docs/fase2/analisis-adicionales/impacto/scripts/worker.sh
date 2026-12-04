#!/bin/bash
# Campaign worker. Run it THROUGH the machine-wide semaphore, at most two at a time:
#   /data/scratch-operator/rustport/marketlab/rust/tools/cpu.sh scripts/worker.sh &      (x2)
# Once it holds a slot it processes the job queue in file-name order (claim = mkdir lock), so the slot is not
# re-contended between jobs. Job kinds: NNNN.json = list of r3_driver plans; NNNN.rep = arguments of replay_r1r2.py.
# Jobs whose name starts with "h" (held) wait until the file _raw/GO exists (written after the protocol is frozen).
# Stop: touch _raw/STOP (the current job finishes first). Exits when no unclaimed job is left and _raw/END exists.
HERE=$(cd "$(dirname "$0")/.." && pwd)
PY=/data/scratch-operator/xover/.venv/bin/python
J=$HERE/_raw/jobs
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1
while true; do
  [ -e $HERE/_raw/STOP ] && exit 0
  took=0
  for f in $(ls $J/ 2>/dev/null | grep -E '\.(json|rep)$' | sort); do
    f=$J/$f
    [ -e "$f.claim" ] && continue
    case $(basename $f) in h*) [ -e $HERE/_raw/GO ] || continue;; esac
    mkdir "$f.claim" 2>/dev/null || continue
    took=1
    echo "$(date -u +%FT%TZ) $$ start $(basename $f)"
    for try in 1 2; do
      if [[ $f == *.json ]]; then $PY -I $HERE/scripts/r3_driver.py "$f"; rc=$?
      else $PY -B $HERE/scripts/replay_r1r2.py $(cat "$f"); rc=$?; fi
      [ $rc -eq 0 ] && break
      echo "$(date -u +%FT%TZ) $$ retry $(basename $f) rc=$rc"
    done
    if [ $rc -eq 0 ]; then touch "$f.done"; echo "$(date -u +%FT%TZ) $$ done $(basename $f)"
    else echo "$(date -u +%FT%TZ) $$ FAILED $(basename $f)"; fi
    break
  done
  if [ $took -eq 0 ]; then
    [ -e $HERE/_raw/END ] && exit 0
    sleep 5
  fi
done
