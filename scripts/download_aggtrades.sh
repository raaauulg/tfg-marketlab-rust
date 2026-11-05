#!/usr/bin/env bash
# Download Binance USD-M futures daily aggTrades files from the public archive (data.binance.vision) into
# data/replay/binance-um-aggtrades/, verifying each zip against the published .CHECKSUM file.
#
# Usage: scripts/download_aggtrades.sh [-s SYMBOL] [-o OUT_DIR] YYYY-MM-DD [YYYY-MM-DD ...]
#   -s SYMBOL   futures symbol (default BTCUSDT)
#   -o OUT_DIR  destination directory (default data/replay/binance-um-aggtrades)
#
# The files are public market data subject to the terms of use of the archive; they are never committed
# (data/replay/ is git-ignored). Downloads are sequential with a pause between files. After the download the
# script prints the sha256 of every file: copy it into `fundamental.replay.files[].sha256` of the configuration
# (the simulator refuses a file whose digest differs from the configured one).
set -euo pipefail

BASE_URL="https://data.binance.vision/data/futures/um/daily/aggTrades"
SYMBOL="BTCUSDT"
OUT_DIR="data/replay/binance-um-aggtrades"
PAUSE_S=2

while getopts "s:o:h" opt; do
  case "$opt" in
    s) SYMBOL="$OPTARG" ;;
    o) OUT_DIR="$OPTARG" ;;
    h|*) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
  esac
done
shift $((OPTIND - 1))
[ "$#" -ge 1 ] || { echo "error: give at least one date (YYYY-MM-DD)" >&2; exit 2; }

mkdir -p "$OUT_DIR"
for day in "$@"; do
  [[ "$day" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || { echo "error: bad date '$day'" >&2; exit 2; }
  name="${SYMBOL}-aggTrades-${day}.zip"
  zip="$OUT_DIR/$name"
  sum="$zip.CHECKSUM"
  if [ -f "$zip" ] && [ -f "$sum" ] && (cd "$OUT_DIR" && sha256sum --status -c "$name.CHECKSUM" 2>/dev/null); then
    echo "ok (already present): $name"
  else
    tmp_zip="$zip.partial"
    tmp_sum="$sum.partial"
    curl --fail --silent --show-error --location --retry 3 --retry-delay 5 -o "$tmp_zip" "$BASE_URL/$SYMBOL/$name"
    curl --fail --silent --show-error --location --retry 3 --retry-delay 5 -o "$tmp_sum" "$BASE_URL/$SYMBOL/$name.CHECKSUM"
    expected="$(awk '{print $1}' "$tmp_sum")"
    actual="$(sha256sum "$tmp_zip" | awk '{print $1}')"
    if [ "$expected" != "$actual" ]; then
      rm -f "$tmp_zip" "$tmp_sum"
      echo "error: checksum mismatch for $name (expected $expected, got $actual)" >&2
      exit 1
    fi
    mv "$tmp_zip" "$zip"
    mv "$tmp_sum" "$sum"
    echo "downloaded and verified: $name"
    sleep "$PAUSE_S"
  fi
  echo "  sha256 $(sha256sum "$zip" | awk '{print $1}')  $name"
done
