#!/bin/bash
# Assemble the self-contained GPU bundle gpu/bundle/track1_gpu{,.tar.gz}: track code (mlf1/), harness shim
# (shim/mlfcommon/), entry script (gpu_job.py), run configs (configs/*.json), requirements and SHA256SUMS, plus the
# tarball and its checksum. Upload the tarball together with the development data export to the batch service;
# see README.md ("GPU job flow").
#
# Usage: gpu/make_bundle.sh        (from anywhere; writes under track1-deep/gpu/bundle/)
set -e
T="$(cd "$(dirname "$0")/.." && pwd)"
B=$T/gpu/bundle/track1_gpu
rm -rf "$B" && mkdir -p "$B/mlf1" "$B/shim" "$B/configs"
rsync -a --exclude __pycache__ "$T/code/mlf1/" "$B/mlf1/"
rsync -a --exclude __pycache__ "$T/code/gpu/shim/" "$B/shim/"
cp "$T/code/gpu/gpu_job.py" "$B/"
cp "$T"/code/gpu/configs/*.json "$B/configs/"
cp "$T/README.md" "$B/README.md"
cat > "$B/requirements.txt" <<'REQ'
torch>=2.9
numpy>=2.0
pandas>=2.2
pyarrow>=16
scikit-learn>=1.5
scipy>=1.13
REQ
(cd "$B" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
(cd "$T/gpu/bundle" && tar czf track1_gpu.tar.gz track1_gpu && sha256sum track1_gpu.tar.gz > track1_gpu.tar.gz.sha256)
echo "bundle: $T/gpu/bundle/track1_gpu.tar.gz"; cat "$T/gpu/bundle/track1_gpu.tar.gz.sha256"
