#!/bin/bash
# Optional CPU wrapper: runs a command at the lowest scheduling priority with every thread pool pinned to one core.
# Usage:  common/tools/cpu.sh <command...>
# To make the official-evaluation launcher use it:  export MLF_CPU_WRAPPER=common/tools/cpu.sh
# (the launcher already pins the thread pools itself; any other prefix, e.g. "nice -n 19", works as well).
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 RAYON_NUM_THREADS=1 \
       TORCH_NUM_THREADS=1 TF_NUM_INTRAOP_THREADS=1 TF_NUM_INTEROP_THREADS=1
exec nice -n 19 "$@"
