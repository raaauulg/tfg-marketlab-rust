"""Writes manifest.json: binary, commits, configuration, windows, seeds, input fingerprints and per-run hashes.
Usage: python3 scripts/make_manifest.py   (from experimentos/impacto)"""
import hashlib
import json
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
RAW = HERE / "_raw"
CFG = Path("/data/scratch-operator/val-v1-full/cfg")


def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def git(d, *a):
    return subprocess.run(["git", "-C", d, *a], capture_output=True, text=True).stdout.strip()


d = json.loads((HERE / "design.json").read_text())
m = {
    "experimento": "M1 curva de impacto del modelo de referencia v1.0 (C99H1) en R3",
    "binario": {"ruta": "/data/scratch-operator/xover/rust/target/release/xover-r3",
                "sha256": sha("/data/scratch-operator/xover/rust/target/release/xover-r3"),
                "nota": "binario R3 del estudio 1 (tabla A5 de la memoria: 778ac4d1...5daa52)"},
    "xover_commit": git("/data/scratch-operator/xover", "rev-parse", "HEAD"),
    "xover_vendor_sha256": (Path("/data/scratch-operator/xover/rust/VENDOR.sha256").read_text().split()[0]),
    "a_src": "/data/scratch-operator/rustport/c99h1-work/a-src",
    "replay_dir": "/data/scratch-operator/val-v1-full/replay",
    "puente": {"grid_ms": 100, "start_s": 600, "depth_levels": 20, "trade_latency_ms": 10, "perp_latency_ms": 100,
               "latencia": "constante 2 ms (xb_fixed)", "record": "light"},
    "r2_impacto_congelado": json.loads(Path("/data/scratch-operator/xover/runs/calib/frozen.json").read_text())["impact"],
    "protocolo_sha256": sha(HERE / "PROTOCOLO.md"),
    "design_sha256": sha(HERE / "design.json"),
    "design": d,
    "ventanas": {},
    "scripts_sha256": {p.name: sha(p) for p in sorted((HERE / "scripts").glob("*")) if p.is_file()},
}
for u in d["units"]:
    w = u["token"]
    if w not in m["ventanas"]:
        info = json.loads((CFG / f"cfg_{w}.yaml.info.json").read_text())
        m["ventanas"][w] = {"cfg_sha256": sha(CFG / f"cfg_{w}.yaml"), "ext_sha256": sha(CFG / f"cfg_{w}.yaml.ext.yaml"),
                            "perp_files": info.get("perp_files"), "semillas": []}
    m["ventanas"][w]["semillas"].append(u["seed"])
runs = {}
for j in sorted((RAW / "runs").glob("*/*.json")):
    s = json.loads(j.read_text())
    runs[f"{j.parent.name}/{j.stem}"] = {"log_hash": s["log_hash"], "economic_hash": s["economic_hash"],
                                         "event_count": s["event_count"], "l1_sha256": s["l1_sha256"]}
m["ejecuciones"] = runs
m["piloto"] = {p.stem: json.loads(p.read_text())["log_hash"] for p in sorted((RAW / "pilot").glob("*.json"))
               if p.name not in ("plan1.json", "rep_design.json")}
(HERE / "manifest.json").write_text(json.dumps(m, indent=1, ensure_ascii=False))
print("ejecuciones", len(runs))
