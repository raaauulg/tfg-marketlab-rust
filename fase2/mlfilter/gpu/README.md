# GPU training for mlfilter (Vertex AI custom jobs, spot T4)

These scripts run track 1 (deep sequence models) training on a GPU without keeping a GPU machine on. Each job starts a
GPU machine on Vertex AI Custom Training, runs one shell command and is destroyed when the command ends. Inference and
the official evaluation always run on CPU, outside these jobs.

| File | Role |
|---|---|
| `submit.sh` | snapshot the code, upload it, create the job (`submit.sh NAME 'command'`) |
| `status.sh` | list jobs, or show state and log tail of one |
| `fetch.sh` | copy a finished job's outputs to `track1-deep/runs-gpu/NAME` and write `SHA256SUMS` |
| `cancel.sh` | cancel a job |
| `_env.sh` | shared settings (sourced); checks the required variables |
| `image/Dockerfile` | optional prebuilt training image (the jobs themselves use the public PyTorch image and `pip install` at start) |

## Configuration
No project, bucket or account is hard-coded. Export all four before running any script:

```
export GCP_PROJECT=<project id>   GCP_REGION=<e.g. us-central1>
export GCS_BUCKET=<bucket name, no gs://>   GCP_ACCOUNT=<account used by gcloud>
```

The bucket must contain the development data: `dev/export/` (harness export: `events.parquet`, `bars.parquet`,
`DATA_CARD.md`, `SHA256SUMS`, produced by `python -m mlfcommon.dataset export DIR`) and `dev/tapes-real/` (the real
development tapes with token <= 20261015T18Z). Market data is not redistributed with this repository.

## What a job is
- **Hardware:** 1x NVIDIA T4 (16 GB), spot, on an `n1-standard-8`; `ACCEL=L4` selects 1x L4 on a `g2-standard-8`
  (subject to quota). Cost is roughly 0.3-0.4 USD per hour while running.
- **Environment:** image `pytorch/pytorch:2.9.1-cuda12.6-cudnn9-runtime` (Python 3.11). At start numpy (2.3-2.4),
  scikit-learn, scipy, pyarrow, pyyaml and sortedcontainers are installed; exact versions are printed in `job.log`.
  Start-up takes about 1.5 min (up to ~15 min after a long idle period).
- **Spot:** the job can be preempted, so write checkpoints to `$OUT` and make the command resumable.
- **Code and data inside the job** (development data only, read-only):
  - code snapshot of `xover/xover`, `xover/configs`, `mlfilter/common/mlfcommon` and `mlfilter/track1-deep/code`,
    unpacked under `/workspace/repo/fase2`; the working directory is `track1-deep/code`; `MLFILTER_ROOT`, `XOVER_ROOT`,
    `XOVER_DATA` and `PYTHONPATH` are already set;
  - the harness export at `$MLFILTER_ROOT/common/data/export` and the tapes at `$XOVER_DATA/tapes/real`.
- **Outputs:** write to `$OUT` (`/workspace/out/NAME`, backed by `gs://$GCS_BUCKET/runs/NAME`).
- **Nothing else is available** inside the job: no evaluation windows, no BTC data from 8 Nov, no ETH. Submission is
  refused if the snapshot contains files named with dates >= 16 Oct or ETH, `.npz`, `.parquet` or `.pt` files, or is
  larger than 50 MB. Derived tensors, if needed, are built inside the job and stored in `$OUT`.

## Usage
```
cd fase2/mlfilter/gpu
./submit.sh NAME 'python gpu/gpu_job.py --config gpu/configs/sweep_T3.json --data-dir $MLFILTER_ROOT/common/data/export --out-dir $OUT'   # HOURS=6 by default (maximum run time); ACCEL=T4|L4
./status.sh                 # list of jobs with state
./status.sh NAME 40         # state and last 40 lines of the log
./fetch.sh NAME             # outputs -> fase2/mlfilter/track1-deep/runs-gpu/NAME (+ SHA256SUMS)
./cancel.sh NAME
```

Notes
- **Name:** NAME is lowercase and accepts only `[a-z0-9-]`. The command must be a single line.
- **Concurrency:** quota is typically 1 spot GPU at a time, so a second job waits in PENDING.
- **Log:** submissions are appended to `gpu/jobs.log` (override with `JOBS_LOG`).
