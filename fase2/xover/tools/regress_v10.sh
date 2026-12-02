#!/bin/bash
# Hash regression: the bridge binary (bridge agent registered, no bridge group in the config) must reproduce the frozen
# MarketLab v1.0 reference run: window 2026-09-26T00Z, seed 101, 10 min -> log_hash 083b9541d0be8007...,
# economic_hash d3204e8b6f2f6dbb...
#
# Usage: tools/regress_v10.sh [BIN]
#   BIN                      bridge binary (default: $XOVER_R3_BIN or <repo>/target/release/xover-r3)
#   V10_CFG_DIR              directory with the v1.0 window config cfg_20260926T00Z.yaml and its .yaml.ext.yaml sidecar;
#                            default: $XOVER_CFG_DIR, else <repo>/release/v1.0/configs. The sidecar must use the public
#                            schema (`schema: marketlab-behaviours/1`, see configs/c99h1/); research-format sidecars
#                            declaring `lane-a-ext/1` differ only in that line and are rejected by the public crates.
#   MARKETLAB_REPLAY_DIR     reference perp feed directory used by the simulator (default: $XOVER_REPLAY_DIR)
#   XOVER_SIM_CWD             working directory of the run (default: the repository root)
#   XOVER_CPU_WRAPPER        optional command prefix (e.g. `nice -n 19`)
# Prints one JSON line with both hashes and `match_v10`; exit status 0 iff they match.
set -euo pipefail
X=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(cd "$X/../.." && pwd)
BIN=${1:-${XOVER_R3_BIN:-$REPO/target/release/xover-r3}}
V=${V10_CFG_DIR:-${XOVER_CFG_DIR:-$REPO/release/v1.0/configs}}
CFG=$V/cfg_20260926T00Z.yaml
[ -x "$BIN" ] || { echo "binary not found: $BIN (cargo build --release, or set XOVER_R3_BIN)" >&2; exit 2; }
[ -f "$CFG" ] || { echo "v1.0 config not found: $CFG (set V10_CFG_DIR)" >&2; exit 2; }
export MARKETLAB_REPLAY_DIR=${MARKETLAB_REPLAY_DIR:-${XOVER_REPLAY_DIR:-}}
unset MARKETLAB_EXT
OUT=$(mktemp -d)
trap 'rm -rf "$OUT" "$OUT.log"' EXIT
cd "${XOVER_SIM_CWD:-$REPO}"
# shellcheck disable=SC2086
${XOVER_CPU_WRAPPER:-} "$BIN" sim run --config "$CFG" --seed 101 --duration 10m --out "$OUT" --event-log hash-only > "$OUT.log" 2>&1
M=$(ls -d "$OUT"/*/manifest.json)
python3 -I -c "
import json,sys; m=json.load(open('$M')); lh, eh = m['log_hash'], m['economic_hash']
ok = lh.startswith('083b9541d0be8007') and eh.startswith('d3204e8b6f2f6dbb')
print(json.dumps({'log_hash': lh, 'economic_hash': eh, 'event_count': m.get('event_count'), 'match_v10': ok}))
sys.exit(0 if ok else 1)"
