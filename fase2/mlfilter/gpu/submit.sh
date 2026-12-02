#!/bin/bash
# Submit one GPU training job to Vertex AI (spot; the machine is released when the command ends).
# Usage: submit.sh NAME 'shell command to run inside the job'
#   env (required): GCP_PROJECT GCP_REGION GCS_BUCKET GCP_ACCOUNT        (see gpu/README.md)
#   env (optional): ACCEL=T4 (default) | L4      HOURS=6 (maximum run time)
# Layout inside the job (development data only, read-only):
#   /workspace/repo/fase2/{xover/xover, xover/configs, mlfilter/common/mlfcommon, mlfilter/track1-deep/code}  code snapshot
#   $MLFILTER_ROOT/common/data/export   harness export (events.parquet, bars.parquet; dev 21 Sep - 15 Oct), from gs://BUCKET/dev/export
#   $XOVER_DATA/tapes/real              real development tapes (tokens <= 20261015T18Z), from gs://BUCKET/dev/tapes-real
# MLFILTER_ROOT, XOVER_ROOT, XOVER_DATA and PYTHONPATH are set; the working directory is track1-deep/code.
# Outputs: write to $OUT (= /workspace/out/NAME, mounted from gs://BUCKET/runs/NAME); fetch them with fetch.sh NAME.
set -euo pipefail
. "$(dirname "$0")/_env.sh"
NAME=${1:?name}; CMD=${2:?command}
[[ $NAME =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]] || { echo "NAME must be lowercase [a-z0-9-]"; exit 2; }
ACCEL=${ACCEL:-T4}; HOURS=${HOURS:-6}
B=$GCS_BUCKET; R=$GCP_REGION
W=/workspace/repo/fase2; MR=$W/mlfilter; XR=$W/xover; XD=/workspace/data/xover; OUTD=/workspace/out/$NAME
case $ACCEL in
  T4) MT=n1-standard-8; AT=NVIDIA_TESLA_T4 ;;
  L4) MT=g2-standard-8; AT=NVIDIA_L4 ;;
  *) echo "ACCEL must be T4 or L4"; exit 2 ;;
esac
TMP=$(mktemp -d); trap 'rm -rf $TMP' EXIT
# Code snapshot: small source trees only. Refuse anything that looks like data or evaluation/sealed material.
tar -C "$REPO" -czf $TMP/code.tgz --exclude=__pycache__ --exclude='*.npz' --exclude='*.parquet' --exclude='*.pt' \
  fase2/xover/xover fase2/xover/configs fase2/mlfilter/common/mlfcommon fase2/mlfilter/track1-deep/code
if tar -tzf $TMP/code.tgz | grep -Eiq '20261(0(1[6-9]|2[0-9]|3[01])|1[0-9]{2})|ethusdt'; then
  echo "REFUSED: code snapshot contains evaluation/sealed-looking file names"; exit 3; fi
[ $(stat -c %s $TMP/code.tgz) -lt 50000000 ] || { echo "REFUSED: code snapshot > 50 MB"; exit 3; }
gcloud storage cp -q $TMP/code.tgz gs://$B/code/$NAME/code.tgz $GC_ACCT
cat > $TMP/job.yaml <<YAML
workerPoolSpecs:
- machineSpec: {machineType: $MT, acceleratorType: $AT, acceleratorCount: 1}
  replicaCount: 1
  containerSpec:
    imageUri: docker.io/pytorch/pytorch:2.9.1-cuda12.6-cudnn9-runtime
    command: ["bash", "-c"]
    args:
    - |
      set -e
      G=/gcs/$B
      pip install -q --no-cache-dir --root-user-action=ignore "numpy>=2.3,<2.5" "scikit-learn>=1.7" "scipy>=1.15" "pyarrow>=21" pyyaml sortedcontainers==2.4.0  # image is Python 3.11: numpy 2.5 needs 3.12
      python -c "import numpy,sklearn,scipy,pyarrow;print(\"versions\",numpy.__version__,sklearn.__version__,scipy.__version__,pyarrow.__version__)"
      mkdir -p /workspace/repo /workspace/out $MR/common/data $XD/tapes \$G/runs/$NAME
      tar -C /workspace/repo -xzf \$G/code/$NAME/code.tgz
      ln -s \$G/dev/export $MR/common/data/export
      ln -s \$G/dev/tapes-real $XD/tapes/real
      ln -s \$G/runs/$NAME $OUTD
      export OUT=$OUTD MLFILTER_ROOT=$MR XOVER_ROOT=$XR XOVER_DATA=$XD PYTHONPATH=$XR:$MR/common:$MR/track1-deep/code
      cd $MR/track1-deep/code
      nvidia-smi --query-gpu=name,memory.total --format=csv | tee \$OUT/gpu.txt
      python -c 'import torch;print("torch",torch.__version__,"cuda",torch.cuda.is_available())' | tee -a \$OUT/gpu.txt
      ( $CMD ) 2>&1 | tee \$OUT/job.log
      exit \${PIPESTATUS[0]}
scheduling: {strategy: SPOT, timeout: $((HOURS*3600))s}
YAML
OUTC=$(gcloud ai custom-jobs create --region=$R --display-name=mlf-$NAME --labels=track=track1-deep,run=$NAME --config=$TMP/job.yaml $GC_ACCT 2>&1) || { echo "$OUTC" | grep -iE "message|quota|exhaust" | head -8; exit 4; }; echo "$OUTC" \
  | grep -oE "customJobs/[0-9]+" | head -1 | sed "s#^#$NAME #" | tee -a "$JOBS_LOG"
