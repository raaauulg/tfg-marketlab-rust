#!/bin/bash
# Optional CPU throttle for long campaign jobs: runs a command at the lowest scheduling priority with one thread per
# BLAS/OpenMP/Rayon pool, and (optionally) limits how many wrapped commands run concurrently on the machine.
#
# Usage:   tools/cpu_wrapper.sh <command...>
#   XOVER_SLOTS=N   at most N concurrent wrapped commands (file locks under $XOVER_ROOT/.cpu.slots); default: no limit
# Use it through the Python tooling with:   export XOVER_CPU_WRAPPER=$PWD/tools/cpu_wrapper.sh
set -u
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 RAYON_NUM_THREADS=1 \
       CARGO_BUILD_JOBS=1
N=${XOVER_SLOTS:-0}
if [ "$N" -le 0 ]; then
  exec nice -n 19 "$@"
fi
HERE=${XOVER_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}
D=$HERE/.cpu.slots; mkdir -p "$D"
while true; do
  for i in $(seq 0 $((N-1))); do
    exec {fd}>"$D/slot$i"
    if flock -n $fd; then
      nice -n 19 "$@"; rc=$?
      flock -u $fd; exec {fd}>&-
      exit $rc
    fi
    exec {fd}>&-
  done
  sleep 2
done
