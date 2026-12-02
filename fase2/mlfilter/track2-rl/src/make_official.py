"""Build the frozen deliverables: policy artifacts (fit on all development windows), official.json with pinned sha256
of the filter module and artifacts, and the entries file used by devreplay / r3_mlf for development checks.

    python src/make_official.py --spec runs/final_spec.json

final_spec.json = {"entries": {"t2_T5": {"base": "T5", "tag": "R2", "margin": 1.0}, ...},
                   "artifacts": {"R2": {"path": "runs/dataset/dev_v2.npz"}, "R1": {"path": "runs/dataset/dev_v2_R1.npz"}}}
Writes official.json (track contract of the mlfilter harness) and runs/dev/entries_final.json; prints every sha256.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

PY = os.environ.get("MLF_PYTHON", sys.executable)      # interpreter recorded in official.json ("python")


def sha(p) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec", required=True)
    ap.add_argument("--no-fit", action="store_true", help="reuse existing artifacts")
    a = ap.parse_args()
    spec = json.loads(Path(a.spec).read_text())
    arts = {}
    for tag, cfg in spec["artifacts"].items():
        out = C.ARTIFACTS / f"policy_{tag}.npz"
        if not a.no_fit or not out.exists():
            cmd = [PY, str(C.TRACK / "src" / "export_policy.py"), "--tag", tag, "--path", str(C.TRACK / cfg["path"]),
                   "--mode", cfg.get("mode", "policy"), "--margin", str(cfg.get("margin", 0.0))]
            print(subprocess.run(cmd, capture_output=True, text=True, check=True).stdout.strip()[:300])
        arts[tag] = {"path": str(out), "sha256": sha(out)}
    mod = C.TRACK / "filter.py"
    entries = {}
    for name, e in spec["entries"].items():
        entries[name] = {"base": e["base"], "size_max": 1.0,
                         "filter": {"module": str(mod), "sha256": sha(mod), "class": "RLFilter",
                                    "params": {"margin": float(e["margin"])},
                                    "artifacts": {"policy": arts[e["tag"]]}}}
    official = {"python": PY, "entries": entries}
    (C.TRACK / "official.json").write_text(json.dumps(official, indent=1, sort_keys=True) + "\n")
    (C.RUNS / "dev" / "entries_final.json").write_text(json.dumps(entries, indent=1, sort_keys=True) + "\n")
    print(json.dumps({"official.json": sha(C.TRACK / "official.json"), "filter.py": sha(mod),
                      "artifacts": arts}, indent=1))


if __name__ == "__main__":
    main()
