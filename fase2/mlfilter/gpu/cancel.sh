#!/bin/bash
# Cancel a running GPU job.   Usage: cancel.sh NAME      (env: GCP_PROJECT GCP_REGION GCS_BUCKET GCP_ACCOUNT)
set -euo pipefail
. "$(dirname "$0")/_env.sh"
id=$(awk -v n="${1:?name}" '$1==n{print $2}' "$JOBS_LOG" | tail -1 | sed 's#customJobs/##')
gcloud ai custom-jobs cancel "$id" $GC
