#!/bin/bash
# Copy a finished job's outputs from the bucket to track1-deep/runs-gpu/NAME (plus a SHA256SUMS file).
# Usage: fetch.sh NAME          (env: GCP_PROJECT GCP_REGION GCS_BUCKET GCP_ACCOUNT; MLFILTER_ROOT optional)
set -euo pipefail
. "$(dirname "$0")/_env.sh"
N=${1:?name}; D=${MLFILTER_ROOT:-$MLF_DIR}/track1-deep/runs-gpu/$N; mkdir -p "$D"
gcloud storage rsync -r "gs://$GCS_BUCKET/runs/$N" "$D" $GC_ACCT
(cd "$D" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS); echo "fetched to $D"
