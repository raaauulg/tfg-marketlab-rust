#!/bin/bash
# Freeze the track: verify that PREREG.md pins the current official.json, that official.json pins the current filter
# module and artifacts, then write FROZEN = sha256(PREREG.md).
# Usage: src/freeze.sh     (from anywhere; PREREG.md is the Spanish preregistration copied next to this track;
# PY selects the interpreter, default python). Archival: the frozen record of this track is already written.
set -e
cd "$(dirname "$0")/.."
OFF=$(sha256sum official.json | cut -d' ' -f1)
grep -q "$OFF" PREREG.md || { echo "PREREG.md does not contain the sha256 of official.json ($OFF)"; exit 1; }
grep -q "PENDIENTE\|R3DEV_\|DEVREPLAY_NOTE\|OFFICIAL_SHA" PREREG.md && { echo "PREREG.md still has placeholders"; exit 1; }
"${PY:-python}" - <<'PY'
import json, hashlib, pathlib, sys
sha = lambda p: hashlib.sha256(pathlib.Path(p).read_bytes()).hexdigest()
o = json.load(open('official.json'))
for name, e in o['entries'].items():
    f = e['filter']
    assert sha(f['module']) == f['sha256'], f"{name}: filter module hash changed"
    for k, a in f['artifacts'].items():
        assert sha(a['path']) == a['sha256'], f"{name}: artifact {k} hash changed"
print("official.json pins verified for", len(o['entries']), "entries")
PY
sha256sum PREREG.md | cut -d' ' -f1 > FROZEN
echo "FROZEN = $(cat FROZEN)"
