"""Freeze tooling for track1-deep.

  python scripts/freeze.py finals-config CFG.json --t3 'model=tcn,ctx_s=10,seed=0,ts_margin=1.0' --t4 ... --t5 ...
        -> GPU/CPU batch config that trains the final artifacts on calibration+pilot (all development data)
  python scripts/freeze.py verify ART_DIR [ART_DIR ...]
        -> loads each TorchScript artifact on CPU, checks meta/features/outputs, prints sha256 and latency
  python scripts/freeze.py official --t3 ART_DIR --t4 ART_DIR --t5 ART_DIR [--size-max 1.0]
        -> writes track1-deep/official.json (absolute paths + sha256 of module and artifacts) and prints its sha256
           (the interpreter recorded in official.json is $MLF_PYTHON, default: the running one)
  python scripts/freeze.py entries OUT.json --t3 ART_DIR ... [--policy ts --ts-margin 0.0 --prefix t1dev]
        -> development entries JSON with the same spec structure, for mlfcommon.devreplay / scripts/shadow_replay.py
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "code" / "mlf1" / "filter_deep.py"


def sha(p) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def parse_kv(s: str) -> dict:
    out = {}
    for kv in s.split(","):
        k, v = kv.split("=")
        k = k.strip()
        v = v.strip()
        try:
            v = int(v) if v.lstrip("-").isdigit() else float(v)
        except ValueError:
            pass
        out[k] = v
    return out


def finals_config(a):
    runs = []
    for base, spec in (("T3", a.t3), ("T4", a.t4), ("T5", a.t5)):
        if not spec:
            continue
        kv = parse_kv(spec)
        r = {"cmd": "final", "base": base, "name": kv.pop("name", "final"), "periods": "calibration,pilot",
             "epochs": kv.pop("epochs", 12), "patience": 3, "bs": kv.pop("bs", 1024 if base == "T5" else 512),
             "lr": kv.pop("lr", 1e-3 if base == "T5" else 2e-3)}
        r.update(kv)
        runs.append(r)
    cfg = {"name": a.name, "defaults": {"w_h": 1.0}, "runs": runs}
    Path(a.out).write_text(json.dumps(cfg, indent=1))
    print(json.dumps(cfg, indent=1))


def verify(dirs):
    import torch
    from mlfcommon.events import FEATURES
    torch.set_num_threads(1)
    for d in dirs:
        d = Path(d).resolve()
        meta = json.loads((d / "meta.json").read_text())
        assert tuple(meta["features"]) == tuple(FEATURES), "FEATURES mismatch"
        m = torch.jit.load(str(d / "model.pt"), map_location="cpu").eval()
        n_bars = int(meta["ctx_bars"])
        tab, ctx = torch.zeros(1, 31), torch.zeros(1, max(n_bars, 1), 11)
        with torch.no_grad():
            o = m(tab, ctx)
            for _ in range(20):
                m(tab, ctx)
            t = []
            for _ in range(200):
                t0 = time.perf_counter_ns()
                m(tab, ctx)
                t.append((time.perf_counter_ns() - t0) / 1e6)
        print(json.dumps({"artifact": str(d), "base": meta["base"], "model": meta["model"], "ctx_bars": n_bars,
                          "n_params": meta.get("n_params"), "policy": meta.get("policy"), "ts_margin": meta.get("ts_margin"),
                          "outputs": [tuple(x.shape) for x in o], "model_sha256": sha(d / "model.pt"),
                          "meta_sha256": sha(d / "meta.json"), "forward_ms_p50": round(float(np.percentile(t, 50)), 3),
                          "forward_ms_p99": round(float(np.percentile(t, 99)), 3), "device_trained": meta.get("device"),
                          "versions": meta.get("versions")}, indent=1))


def entries(a):
    """Development entries JSON (same spec structure as official.json) for devreplay / shadow_replay."""
    ents = {}
    for base, d in (("T3", a.t3), ("T4", a.t4), ("T5", a.t5)):
        if not d:
            continue
        d = Path(d).resolve()
        meta = json.loads((d / "meta.json").read_text())
        params = {"policy": a.policy or meta.get("policy", "base"), "size_max": float(a.size_max)}
        params["ts_margin"] = float(a.ts_margin) if a.ts_margin is not None else meta.get("ts_margin")
        spec = {"module": str(MODULE), "sha256": sha(MODULE), "class": "DeepFilter", "params": params,
                "artifacts": {"model": {"path": str(d / "model.pt"), "sha256": sha(d / "model.pt")},
                              "meta": {"path": str(d / "meta.json"), "sha256": sha(d / "meta.json")}}}
        ents[f"{a.prefix}_{base}"] = {"base": base, "filter": spec, "size_max": float(a.size_max)}
    Path(a.out).write_text(json.dumps(ents, indent=1))
    print(f"written {a.out}: {list(ents)}")


def official(a):
    entries = {}
    for base, d in (("T3", a.t3), ("T4", a.t4), ("T5", a.t5)):
        if not d:
            continue
        d = Path(d).resolve()
        meta = json.loads((d / "meta.json").read_text())
        assert meta["base"] == base
        spec = {"module": str(MODULE), "sha256": sha(MODULE), "class": "DeepFilter",
                "params": {"policy": meta.get("policy", "base"), "ts_margin": meta.get("ts_margin"),
                           "size_max": float(a.size_max)},
                "artifacts": {"model": {"path": str(d / "model.pt"), "sha256": sha(d / "model.pt")},
                              "meta": {"path": str(d / "meta.json"), "sha256": sha(d / "meta.json")}}}
        entries[f"t1_{base}"] = {"base": base, "filter": spec, "size_max": float(a.size_max)}
    if a.gap:
        thr, hold = (float(x) for x in a.gap.split(","))
        gmod = ROOT / "code" / "mlf1" / "filter_gap.py"
        entries["t1_T4_gap"] = {"base": "T4", "filter": {"module": str(gmod), "sha256": sha(gmod), "class": "GapFilter",
                                                          "params": {"thr_bp": thr, "hold_s": hold}}, "size_max": 1.0}
    cfg = {"python": os.environ.get("MLF_PYTHON", sys.executable), "entries": entries}
    out = ROOT / "official.json"
    out.write_text(json.dumps(cfg, indent=1))
    print(f"written {out}\nsha256 official.json: {sha(out)}\nsha256 filter module: {sha(MODULE)}")
    for k, e in entries.items():
        arts = e["filter"].get("artifacts", {})
        print(f"  {k}: module {e['filter']['sha256'][:16]}… " + (f"model {arts['model']['sha256'][:16]}… meta "
              f"{arts['meta']['sha256'][:16]}… " if arts else "") + f"params {e['filter']['params']}")


def main():
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="cmd")
    f = sp.add_parser("finals-config")
    f.add_argument("out")
    f.add_argument("--name", default="finals")
    f.add_argument("--t3", default=None)
    f.add_argument("--t4", default=None)
    f.add_argument("--t5", default=None)
    v = sp.add_parser("verify")
    v.add_argument("dirs", nargs="+")
    e = sp.add_parser("entries")
    e.add_argument("out")
    e.add_argument("--t3", default=None)
    e.add_argument("--t4", default=None)
    e.add_argument("--t5", default=None)
    e.add_argument("--policy", default=None)
    e.add_argument("--ts-margin", default=None)
    e.add_argument("--size-max", default=1.0)
    e.add_argument("--prefix", default="t1dev")
    o = sp.add_parser("official")
    o.add_argument("--t3", default=None)
    o.add_argument("--t4", default=None)
    o.add_argument("--t5", default=None)
    o.add_argument("--size-max", default=1.0)
    o.add_argument("--gap", default=None, help="thr_bp,hold_s: add the mechanistic T4 gap ablation entry")
    a = ap.parse_args()
    if a.cmd == "finals-config":
        finals_config(a)
    elif a.cmd == "verify":
        verify(a.dirs)
    elif a.cmd == "entries":
        entries(a)
    elif a.cmd == "official":
        official(a)
    else:
        ap.print_help()


if __name__ == "__main__":
    main()
