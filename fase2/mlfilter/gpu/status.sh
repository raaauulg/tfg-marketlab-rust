#!/bin/bash
# List the GPU jobs (state, times), or show state and log tail of one.
# Usage: status.sh [NAME [TAIL_LINES]]       (env: GCP_PROJECT GCP_REGION GCS_BUCKET GCP_ACCOUNT)
set -uo pipefail
. "$(dirname "$0")/_env.sh"
if [ -z "${1:-}" ]; then
  gcloud ai custom-jobs list $GC --filter='displayName~^mlf-' \
    --format='table(displayName,state,createTime.date("%m-%d %H:%M"),endTime.date("%m-%d %H:%M"))' 2>/dev/null
else
  id=$(awk -v n="$1" '$1==n{print $2}' "$JOBS_LOG" | tail -1 | sed 's#customJobs/##')
  gcloud ai custom-jobs describe "$id" $GC --format='value(state,error.message)' 2>/dev/null
  gcloud storage cat "gs://$GCS_BUCKET/runs/$1/job.log" $GC_ACCT 2>/dev/null | tail -"${2:-20}"
fi
