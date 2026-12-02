"""Self-contained batch entry point (Vertex AI custom training or any machine with torch).

  python gpu_job.py --config configs/sweep_T3.json --data-dir /gcs/<bucket>/dev --out-dir /gcs/<bucket>/out/<job>

Config (JSON): {"name": "...", "defaults": {<train.py args>}, "runs": [{"cmd": "cv", "base": "T3", "model": "tcn",
"ctx_s": 10, "seed": 0, "name": "tcn10"}, ...]}. Runs execute sequentially; a run with a DONE marker in the output
directory is skipped, an interrupted run resumes from its fold/epoch checkpoints (train.py). No interactivity.
Writes <out-dir>/job_<name>.json with per-run wall time and total GPU-hours.

The bundle directory holds `mlf1/` (track code) and `shim/mlfcommon/` (stand-in for the harness); this script puts
both on sys.path. Data directory layout: events.parquet, bars.parquet (long format) or bars/<window>.npz.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE / "shim"))
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))                 # track1-deep/code (mlf1 package)


def ensure(pkgs=("pandas", "pyarrow", "scipy", "scikit-learn")):
    """The job image lacks pandas: install missing packages at start (network is available at job start)."""
    import importlib
    import subprocess
    missing = []
    for p in pkgs:
        try:
            importlib.import_module({"scikit-learn": "sklearn"}.get(p, p))
        except ImportError:
            missing.append(p)
    if missing:
        print("installing", missing, flush=True)
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", *missing], check=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--only", default=None, help="comma-separated run names to execute (shard)")
    a = ap.parse_args()
    ensure()
    os.environ["MLF_DATA_DIR"] = a.data_dir
    os.environ.setdefault("MLF_BARS_CACHE", str(Path(a.out_dir) / "_bars_cache"))
    cfg = json.loads(Path(a.config).read_text())
    out = Path(a.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    from mlf1 import train as T                      # after sys.path / env are set
    jobf = out / f"job_{cfg['name']}.json"
    job = json.loads(jobf.read_text()) if jobf.exists() else {"name": cfg["name"], "device": str(T.DEVICE),
                                                               "gpu": None, "runs": {}, "gpu_hours": 0.0}
    import torch
    if torch.cuda.is_available():
        job["gpu"] = torch.cuda.get_device_name(0)
    only = set(a.only.split(",")) if a.only else None
    for r in cfg["runs"]:
        args = {**cfg.get("defaults", {}), **r}
        rname = f"{args['name']}_{args['base']}_s{args.get('seed', 0)}"
        if only and args["name"] not in only and rname not in only:
            continue
        marker = out / ("cv" if args["cmd"] == "cv" else "artifacts") / rname / "DONE"
        if marker.exists():
            print(f"skip {rname} (DONE)", flush=True)
            continue
        ns = T.parser().parse_args([args["cmd"], "--name", args["name"]])
        for k, v in args.items():
            if k in ("cmd", "name"):
                continue
            setattr(ns, k.replace("-", "_"), v)
        ns.out_dir = str(out)
        ns.data_dir = a.data_dir
        t0 = time.time()
        print(f"== run {rname} on {T.DEVICE}", flush=True)
        if args["cmd"] == "cv":
            T.run_cv(ns)
        else:
            T.run_final(ns)
        dt = (time.time() - t0) / 3600
        job["runs"][rname] = {"hours": dt, "finished": time.time()}
        job["gpu_hours"] += dt if torch.cuda.is_available() else 0.0
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(json.dumps({"hours": dt}))
        jobf.write_text(json.dumps(job, indent=1))
    job["completed"] = True
    jobf.write_text(json.dumps(job, indent=1))
    print(json.dumps({"job": cfg["name"], "gpu_hours": job["gpu_hours"], "runs": len(job["runs"])}), flush=True)


if __name__ == "__main__":
    main()
