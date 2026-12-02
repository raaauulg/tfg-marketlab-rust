#!/bin/bash
# Shared settings of the GPU job scripts (sourced, not run). Requires four environment variables, with no defaults:
#   GCP_PROJECT   Google Cloud project id            GCP_REGION   Vertex AI region (e.g. us-central1)
#   GCS_BUCKET    bucket name (without gs://)        GCP_ACCOUNT  account used by gcloud
# Expected bucket layout:  dev/export (harness export), dev/tapes-real (development tapes), code/<NAME>/, runs/<NAME>/.
for v in GCP_PROJECT GCP_REGION GCS_BUCKET GCP_ACCOUNT; do
  [ -n "${!v:-}" ] || { echo "error: environment variable $v is required (see gpu/README.md)" >&2; exit 2; }
done
GPU_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MLF_DIR=$(cd "$GPU_DIR/.." && pwd)                       # fase2/mlfilter
REPO=$(cd "$MLF_DIR/../.." && pwd)                       # repository root
GC_ACCT="--project=$GCP_PROJECT --account=$GCP_ACCOUNT"
GC="$GC_ACCT --region=$GCP_REGION"
JOBS_LOG=${JOBS_LOG:-$GPU_DIR/jobs.log}                  # one line per submission: NAME customJobs/ID
