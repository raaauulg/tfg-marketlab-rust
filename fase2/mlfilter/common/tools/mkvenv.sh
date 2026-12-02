#!/bin/bash
# Create a virtual environment that sees the xover library and the mlfcommon harness of this repository.
# Usage:  common/tools/mkvenv.sh [VENV_DIR]          (default: fase2/mlfilter/.venv)
# Then install the third-party dependencies into it, e.g. (study-1 requirements first, then what a track needs):
#   VENV_DIR/bin/pip install numpy pandas pyarrow scipy pyyaml tabulate pytest lightgbm
# xover and mlfcommon are not installed: two .pth files point at fase2/xover and fase2/mlfilter/common.
# If fase2/xover/.venv exists, its site-packages is added too, so its dependencies are reused.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MLF=$(cd "$HERE/../.." && pwd)                       # fase2/mlfilter
XOVER=${XOVER_ROOT:-$(cd "$MLF/../xover" && pwd)}    # fase2/xover
V=${1:-$MLF/.venv}
python3 -m venv "$V"
SP=$("$V/bin/python" -c "import site;print(site.getsitepackages()[0])")
{
  XSP=$(ls -d "$XOVER"/.venv/lib/python*/site-packages 2>/dev/null | head -1 || true)
  [ -n "$XSP" ] && echo "$XSP"
  echo "$XOVER"
} > "$SP/zz_xover.pth"
echo "$MLF/common" > "$SP/zz_mlfcommon.pth"
"$V/bin/python" -c "import mlfcommon; print('ok', mlfcommon.__file__)" \
  || echo "venv created; install the dependencies listed above, then re-check: import xover, mlfcommon"
