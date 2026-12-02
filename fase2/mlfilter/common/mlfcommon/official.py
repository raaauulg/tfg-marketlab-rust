"""Official evaluation of frozen tracks on the 83 evaluation windows (16 Oct - 7 Nov 2026), study-1 protocol.

    python -m mlfcommon.official plan TRACKDIR [TRACKDIR...] --batch NAME   checks freezes, writes the job list
    python -m mlfcommon.official launch NAME [--par 8]                      runs it (resumable; STOP on 2nd failure)
    python -m mlfcommon.official status NAME
    python -m mlfcommon.official report TRACKDIR                            tables in runs/official/<track>/report

Track contract: TRACKDIR/PREREG.md, TRACKDIR/FROZEN (sha256 of PREREG.md), TRACKDIR/official.json
{"python": optional interpreter, "entries": {name: {"base", "filter", "size_max"}}}; the sha256 of official.json
must appear in PREREG.md. Every job re-verifies the freeze, the filter module and artifact hashes. If TRACKDIR has no
PREREG.md, the copy under <repo>/docs/fase2/mlfilter/<track>/PREREG.md is used (same bytes, same sha256 check).

Path remapping. The frozen official.json specs record absolute paths of the research machine
(`/data/scratch-operator/mlfilter/...`, `/data/scratch-operator/xover/...`, `.../.venv/bin/python`) and must not be
edited (their sha256 is pinned in PREREG.md). At load time `remap_path` resolves any path under the recorded roots
below the local checkout, and `resolve_python` replaces a recorded interpreter that does not exist:
    MLFILTER_ROOT  local root of the mlfilter tree     (default: <repo>/fase2/mlfilter)
    XOVER_ROOT     local root of the xover tree        (default: <repo>/fase2/xover)
    MLF_PYTHON     interpreter for the jobs            (default: sys.executable)
    MLF_CPU_WRAPPER  optional command prefix for jobs  (default: none; e.g. "nice -n 19")
Only the paths are remapped: the sha256 of every filter module and artifact is still checked, unchanged.

Environments: R1 and R2 on the real tape; R3 (bridge, constant 2 ms latency); R3sh1 / R3sh2 = R1 / R2 rules on the
shadow tape of the same window and seed. The shadow simulation is re-run once per window and must reproduce the
study-1 shadow (log_hash); its tape is shared by all tracks. References: the unfiltered T3/T4/T5 results of study 1
(same code, binary and seeds) and the track0 baseline.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
import traceback
from pathlib import Path

import numpy as np

import xover.env.bridge as XB
from xover.campaign import jobs as XJ
from xover.campaign import study as XS
from xover.env.bridge import BridgeEnv
from xover.features import FeaturePipeline
from xover.sdk import StrategyHost, make_strategy
from xover.tape.sim import read_full
from xover.tape.tape import MarketTape

from . import wrapper  # noqa: F401  (registers MLF)
from .dataset import base_specs
from .devreplay import mlf_spec
from .events import BASES

ROOT = Path(__file__).resolve().parents[1]
MLFILTER_ROOT = Path(os.environ.get("MLFILTER_ROOT") or Path(__file__).resolve().parents[2])
XOVER_ROOT = Path(os.environ.get("XOVER_ROOT") or Path(__file__).resolve().parents[3] / "xover")
REPO_ROOT = Path(__file__).resolve().parents[4]
# Roots recorded in the frozen official.json specs (research machine) -> local roots.
RECORDED_ROOTS = (("/data/scratch-operator/mlfilter", MLFILTER_ROOT), ("/data/scratch-operator/xover", XOVER_ROOT))
DRY = bool(os.environ.get("MLF_OFFICIAL_DRY"))     # pipeline test on 2 pilot (development) windows, separate output
OUT = ROOT / "runs" / ("official_dry" if DRY else "official")
SCR = ROOT / "scratch" / "official"
XB.SCRATCH = ROOT / "scratch" / "bridge"          # sockets / work dirs outside the xover tree (xover is read-only)
X_EVAL = XS.ROOT / "runs" / "eval"                 # study-1 results (references, shadow hashes), read-only
DUR = 21600
THREAD_VARS = ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS", "RAYON_NUM_THREADS",
               "TORCH_NUM_THREADS", "TF_NUM_INTRAOP_THREADS", "TF_NUM_INTEROP_THREADS")
B, SEED = 10000, 20261111


def sha(p) -> str:
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def remap_path(p: str) -> str:
    """Resolve a path recorded in a frozen spec under the local MLFILTER_ROOT / XOVER_ROOT (see module docstring).
    Paths outside the recorded roots are returned unchanged."""
    for rec, local in RECORDED_ROOTS:
        if p == rec or p.startswith(rec + "/"):
            return str(local / p[len(rec):].lstrip("/"))
    return p


def remap_entries(obj):
    """Recursively apply `remap_path` to the `module` and artifact `path` strings of an entries dict (copy)."""
    if isinstance(obj, dict):
        return {k: (remap_path(v) if k in ("module", "path") and isinstance(v, str) else remap_entries(v))
                for k, v in obj.items()}
    if isinstance(obj, list):
        return [remap_entries(v) for v in obj]
    return obj


def resolve_python(recorded: str | None = None) -> str:
    """Interpreter for jobs: the recorded one if it exists, else MLF_PYTHON, else the current interpreter."""
    if recorded and Path(recorded).exists():
        return recorded
    return os.environ.get("MLF_PYTHON") or sys.executable


def track_cfg(tdir: Path) -> dict:
    """Verify the freeze and return the track's official config."""
    tdir = Path(tdir).resolve()
    fz = (tdir / "FROZEN").read_text().split()[0].strip()
    pr = tdir / "PREREG.md"
    if not pr.exists():
        pr = REPO_ROOT / "docs" / "fase2" / "mlfilter" / tdir.name / "PREREG.md"
    if sha(pr) != fz:
        raise RuntimeError(f"{tdir.name}: PREREG.md sha256 {sha(pr)} != FROZEN {fz}")
    oj = tdir / "official.json"
    h = sha(oj)
    if h not in pr.read_text():
        raise RuntimeError(f"{tdir.name}: sha256 of official.json ({h}) is not in PREREG.md")
    cfg = json.loads(oj.read_text())
    py = cfg.get("python") or (str(tdir / ".venv/bin/python") if (tdir / ".venv/bin/python").exists() else None)
    return {"track": tdir.name, "dir": str(tdir), "prereg_sha256": fz, "official_sha256": h,
            "python": resolve_python(py), "entries": remap_entries(cfg["entries"])}


def windows(st) -> list:
    """Windows of the run: the 83 evaluation windows (or 2 pilot windows with MLF_OFFICIAL_DRY set)."""
    if DRY:
        return st["windows"]["pilot"][:2]
    return st["windows"]["evaluation"]


def _seed(st, tok):
    return {w["token"]: w["seed"] for w in windows(st)}[tok]


def _dst(kind, args) -> Path:
    if kind == "shadow":
        return OUT / "_shadow" / f"{args[0]}.json"
    if kind == "replay":
        return OUT / args[0] / "replay" / f"{args[1]}.jsonl"
    return OUT / args[0] / "r3" / args[1] / f"{args[2]}.json"


# ---------------------------------------------------------------- jobs
def _replay(st, tp, tok, seed, envs, specs, tag=""):
    """Like xover.campaign.jobs.replay_tape, also keeping the wrapper's event / acceptance counters."""
    fees = XS.fees(st)
    mid = tp.mid()
    mkt_vol = float(tp.tr_q.sum())
    pl = float(tp.pp_p[-1]) if len(tp.pp_p) else None
    rows = []
    for env in envs:
        e = XS.replay_env(st, env, tp, seed)
        pipe = FeaturePipeline()
        names = list(specs)
        hosts = [StrategyHost(make_strategy(specs[n]), pipeline=pipe) for n in names]
        t0 = time.time()
        res = e.run_many(hosts)
        for n, h, r in zip(names, hosts, res):
            m = XJ._metrics(r, mid, fees, mkt_vol, pl)
            rows.append({"env": env + tag, "entry": n, "window": tok, "seed": seed, "spec": r.strategy,
                         "counters": r.counters, "host": r.host, "metrics": m, "pass_s": time.time() - t0,
                         "filter": getattr(h.strategy, "summary", None), "fills": r.fills})
    return rows


def job(kind: str, args: list):
    """Run one job ("shadow" TOKEN | "replay" TRACK TOKEN | "r3" TRACK TOKEN ENTRY); returns "ok" or "skip" if its
    output exists."""
    st = XS.load()
    dst = _dst(kind, args)
    if dst.exists():
        return "skip"
    dst.parent.mkdir(parents=True, exist_ok=True)
    if kind == "shadow":
        tok = args[0]
        seed = _seed(st, tok)
        work = SCR / f"shadow_{tok}"
        shutil.rmtree(work, ignore_errors=True)
        be = BridgeEnv(tok, seed, work=work, use_cpu_semaphore=False)
        t0 = time.time()
        rd = be.run_shadow()
        man = json.loads((rd / "manifest.json").read_text())
        xb = json.loads((rd / "xover_bridge.json").read_text())
        tp = read_full(rd, tok, seed, DUR * 10**9)
        rf = X_EVAL / "shadow" / f"{tok}.jsonl"
        ref = [json.loads(l) for l in rf.read_text().splitlines()[:1]] if rf.exists() else []
        ref_hash = ref[0]["shadow"]["log_hash"] if ref else None
        if ref_hash and man.get("log_hash") != ref_hash:
            raise RuntimeError(f"shadow {tok}: log_hash {man.get('log_hash')} != study-1 {ref_hash}")
        tp.save(OUT / "_shadow" / f"{tok}.npz")
        shutil.rmtree(work, ignore_errors=True)
        _atomic(dst, {"window": tok, "seed": seed, "log_hash": man.get("log_hash"), "study1_log_hash": ref_hash,
                      "perp_late": xb.get("counters", {}).get("perp_late", 0), "wall_s": time.time() - t0})
        return "ok"
    cfg = track_cfg(Path(os.environ["MLF_TRACKDIR"]) if "MLF_TRACKDIR" in os.environ else _trackdir(args[0]))
    specs_b = base_specs(st)
    specs = {n: mlf_spec(e, specs_b) for n, e in cfg["entries"].items()}
    if kind == "replay":
        tok = args[1]
        seed = _seed(st, tok)
        real = MarketTape.load(XS.TAPES / f"{tok}.npz")
        rows = _replay(st, real, tok, seed, ["R1", "R2"], specs)
        del real
        sh = MarketTape.load(OUT / "_shadow" / f"{tok}.npz")
        rr = _replay(st, sh, tok, seed, ["R1", "R2"], specs, tag="sh")
        for r in rr:
            r["env"] = r["env"].replace("R1sh", "R3sh1").replace("R2sh", "R3sh2")
        rows += rr
        tmp = dst.with_suffix(".tmp")
        tmp.write_text("".join(json.dumps(r, default=str) + "\n" for r in rows))
        tmp.rename(dst)
        return "ok"
    if kind == "r3":
        tok, n = args[1], args[2]
        seed = _seed(st, tok)
        work = SCR / f"r3_{args[0]}_{tok}_{n}"
        shutil.rmtree(work, ignore_errors=True)
        be = BridgeEnv(tok, seed, work=work, use_cpu_semaphore=False, latency_ms=2.0)
        h = StrategyHost(make_strategy(specs[n]), pipeline=FeaturePipeline())
        t0 = time.time()
        res = be.run(h)
        L = np.load(res.market["light"])
        l1 = L["l1"]
        mid = np.full(DUR * 10 + 1, np.nan)
        ok = (l1[:, 1] >= 0) & (l1[:, 3] >= 0) & (l1[:, 0] < len(mid))
        mid[l1[ok, 0]] = (l1[ok, 1] + l1[ok, 3]) / 2.0
        sh = MarketTape.load(OUT / "_shadow" / f"{tok}.npz")
        pl = float(sh.pp_p[sh.pp_t < DUR * 10**9][-1])
        div = XJ._divergence(sh.mid()[: len(mid)], mid, res.fills)
        m = XJ._metrics(res, mid, XS.fees(st), float(L["mkt_volume"]), pl)
        _atomic(dst, {"env": "R3", "entry": n, "window": tok, "seed": seed, "spec": res.strategy,
                      "counters": res.counters, "host": res.host,
                      "market": {k: v for k, v in res.market.items() if k != "light"}, "metrics": m,
                      "divergence": div, "wall_s": time.time() - t0, "filter": h.strategy.summary,
                      "fills": res.fills})
        shutil.rmtree(work, ignore_errors=True)
        return "ok"
    raise ValueError(kind)


def _atomic(dst: Path, obj):
    tmp = dst.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj, default=str))
    tmp.rename(dst)


def _trackdir(name: str) -> Path:
    return ROOT.parent / name


# ---------------------------------------------------------------- plan / launch / status
# ---- "never trades" shortcut (must be declared in the track's PREREG) -----------------
# An entry whose frozen filter is literally {"builtin": "reject_all"} sends no order: its R3 session is the shadow
# simulation (same log_hash) and its PnL is 0 by construction. R1/R2/R3sh run on all windows; R3 runs only on the
# verification windows (every 17th evaluation window: indices 0, 17, 34, 51, 68). If every verification window has
# log_hash == shadow log_hash and PnL exactly 0 with no fills, the other R3 windows are substituted by 0; if any
# differs, the launcher automatically adds the full R3 run of that entry.
VERIFY_EVERY = 17


def is_never(entry: dict) -> bool:
    return entry.get("filter") == {"builtin": "reject_all"}


def verify_windows(toks: list) -> list:
    return toks[::VERIFY_EVERY]


def never_check(track: str, tok: str, n: str):
    """None (not run yet) or (ok, detail) for a never-trading entry's R3 verification window."""
    p = OUT / track / "r3" / tok / f"{n}.json"
    if not p.exists():
        return None
    r = json.loads(p.read_text())
    sh = json.loads((OUT / "_shadow" / f"{tok}.json").read_text())
    pnl0 = all(v == 0 for k, v in r["metrics"].items() if k.startswith("net_bp["))
    ok = r["market"].get("log_hash") == sh["log_hash"] and pnl0 and not r.get("fills")
    return ok, {"log_hash": r["market"].get("log_hash"), "shadow": sh["log_hash"], "pnl_zero": pnl0,
                "n_fills": len(r.get("fills") or [])}


def _never_fallback(jl: list) -> list:
    """Extra R3 jobs for never-trading entries whose verification failed (automatic fallback to all windows)."""
    toks = [w["token"] for w in windows(XS.load())]
    have = {(j["kind"], tuple(j["args"])) for j in jl}
    extra = []
    for j in jl:
        if j["kind"] != "r3" or not j.get("never"):
            continue
        track, tok, n = j["args"]
        c = never_check(track, tok, n)
        if c is not None and not c[0]:
            for t in toks:
                k = ("r3", (track, t, n))
                if k not in have:
                    have.add(k)
                    extra.append({**j, "args": [track, t, n], "never": False, "fallback": True})
    return extra


def plan(tracks: list, batch: str, shadows: bool = True):
    """shadows=False when another running batch already produces the shared shadow tapes (avoids duplicates)."""
    st = XS.load()
    jl = []
    toks = [w["token"] for w in windows(st)]
    for t in toks if shadows else []:
        jl.append({"kind": "shadow", "args": [t], "python": resolve_python(str(ROOT / ".venv/bin/python")), "track": None})
    for td in tracks:
        cfg = track_cfg(Path(td))
        for t in toks:
            jl.append({"kind": "replay", "args": [cfg["track"], t], "python": cfg["python"], "track": cfg["dir"]})
        ver = set(verify_windows(toks))
        for t in toks:
            for n, e in cfg["entries"].items():
                nv = is_never(e)
                if nv and t not in ver:
                    continue
                jl.append({"kind": "r3", "args": [cfg["track"], t, n], "python": cfg["python"], "track": cfg["dir"],
                           "never": nv})
        (OUT / cfg["track"]).mkdir(parents=True, exist_ok=True)
        (OUT / cfg["track"] / "freeze.json").write_text(json.dumps(cfg, indent=1))
    d = OUT / "_batches" / batch
    d.mkdir(parents=True, exist_ok=True)
    (d / "jobs.json").write_text(json.dumps(jl))
    from collections import Counter
    print(json.dumps({"batch": batch, "jobs": len(jl), "by_kind": Counter(j["kind"] for j in jl)}))


def _prio(j):
    return {"shadow": 0, "r3": 1, "replay": 2}[j["kind"]]


def launch(batch: str, par: int = 8):
    """Run a planned batch with up to `par` parallel jobs (resumable; each job retried once, STOP file on 2nd failure).
    Live control: write N to _batches/<batch>/PAR to change the parallelism."""
    d = OUT / "_batches" / batch
    jl = json.loads((d / "jobs.json").read_text())
    pending = sorted([j for j in jl if not _dst(j["kind"], j["args"]).exists()], key=_prio)
    running, retries = [], {}
    log = open(d / "launch.log", "a")
    stop = d / "STOP"
    wrapper_cmd = shlex.split(os.environ.get("MLF_CPU_WRAPPER", ""))     # optional, e.g. "nice -n 19"
    while True:
        if not pending and not running:
            extra = _never_fallback(jl)
            if not extra or stop.exists():
                break
            jl += extra
            (d / "jobs.json").write_text(json.dumps(jl))
            log.write(json.dumps({"never_fallback": [j["args"] for j in extra][:5], "n": len(extra)}) + "\n")
            pending = sorted(extra, key=_prio)
        for p, j, t0 in list(running):
            rc = p.poll()
            if rc is None and time.time() - t0 > 6 * 3600:
                p.kill()
                rc = p.wait()
            if rc is not None:
                running.remove((p, j, t0))
                log.write(json.dumps({"job": j["kind"], "args": j["args"], "rc": rc, "s": round(time.time() - t0, 1),
                                      "t": time.time()}) + "\n")
                log.flush()
                if rc != 0 or not _dst(j["kind"], j["args"]).exists():
                    k = json.dumps([j["kind"], j["args"]])
                    if retries.get(k, 0) < 1:
                        retries[k] = 1
                        pending.insert(0, j)
                    else:
                        stop.write_text("job failed twice: " + k)
        if stop.exists():
            if not running:
                break
            time.sleep(5)
            continue
        pf = d / "PAR"                                   # live slot control: echo N > _batches/<batch>/PAR
        if pf.exists():
            try:
                par = max(0, min(8, int(pf.read_text().strip())))
            except ValueError:
                pass
        while pending and len(running) < par:
            pick = None
            for i, j in enumerate(pending):
                if j["kind"] != "shadow" and not _dst("shadow", [j["args"][1]]).exists():
                    continue                                   # needs the window's shadow tape
                pick = i
                break
            if pick is None:
                break
            j = pending.pop(pick)
            env = {**os.environ, **{v: "1" for v in THREAD_VARS}}          # one core per job
            if j["track"]:
                env["MLF_TRACKDIR"] = j["track"]
            elog = open(d / "jobs.log", "a")
            p = subprocess.Popen([*wrapper_cmd, j["python"], "-m", "mlfcommon.official", "job", j["kind"], *j["args"]],
                                 cwd=str(ROOT), env=env, stdout=elog, stderr=subprocess.STDOUT)
            running.append((p, j, time.time()))
        time.sleep(2)
    log.write(json.dumps({"done": not pending, "stopped": stop.exists(), "t": time.time()}) + "\n")
    log.close()


def status(batch: str):
    from collections import Counter
    jl = json.loads((OUT / "_batches" / batch / "jobs.json").read_text())
    tot = Counter(j["kind"] for j in jl)
    done = Counter(j["kind"] for j in jl if _dst(j["kind"], j["args"]).exists())
    stop = OUT / "_batches" / batch / "STOP"
    print(json.dumps({k: f"{done[k]}/{tot[k]}" for k in tot} | {"stop": stop.read_text() if stop.exists() else None}))


# ---------------------------------------------------------------- report
ENVS = ("R1", "R2", "R3sh1", "R3sh2", "R3")


def load_track(track: str) -> list:
    rows = []
    for p in sorted((OUT / track / "replay").glob("*.jsonl")):
        rows += [json.loads(l) for l in p.read_text().splitlines()]
    for p in sorted((OUT / track / "r3").glob("*/*.json")):
        rows.append(json.loads(p.read_text()))
    for r in rows:
        r.pop("fills", None)
        r["track"] = track
    return rows


def load_unfiltered() -> list:
    """Study-1 results of the unfiltered bases (identical code / binary / seeds), as reference entries."""
    rows = []
    if DRY:                                   # dry run on pilot windows: study-1 pilot runs (R1/R2 only)
        for tok in [w["token"] for w in windows(XS.load())]:
            p = XS.ROOT / "runs" / "pilot" / f"{tok}.jsonl"
            for l in (p.read_text().splitlines() if p.exists() else []):
                r = json.loads(l)
                if r["entry"] in BASES and r["env"] in ENVS:
                    rows.append({k: r[k] for k in ("env", "entry", "window", "metrics")} | {"track": "unfiltered"})
        return rows
    for kind in ("real", "shadow"):
        for p in sorted((X_EVAL / kind).glob("*.jsonl")):
            for l in p.read_text().splitlines():
                r = json.loads(l)
                if r["entry"] in BASES and r["env"] in ENVS:
                    rows.append({k: r[k] for k in ("env", "entry", "window", "metrics")})
    for b in BASES:
        for p in sorted((X_EVAL / "r3").glob(f"*/{b}.json")):
            r = json.loads(p.read_text())
            rows.append({k: r[k] for k in ("env", "entry", "window", "metrics")})
    for r in rows:
        r["track"] = "unfiltered"
    return rows


def report(tdir: str):
    import pandas as pd
    from xover.analysis import ranking as R
    st = XS.load()
    fees = list(XS.fees(st))
    toks = [w["token"] for w in windows(st)]
    cfg = track_cfg(Path(tdir))
    track = cfg["track"]
    rows = load_unfiltered() + load_track(track)
    if track != "track0-metalabel" and (OUT / "track0-metalabel" / "replay").exists():
        rows += load_track("track0-metalabel")
    rows = [r for r in rows if r["window"] in toks]
    subst = {}
    for tr in sorted({r["track"] for r in rows} - {"unfiltered"}):
        fz = OUT / tr / "freeze.json"
        ents = cfg["entries"] if tr == track else (json.loads(fz.read_text())["entries"] if fz.exists() else {})
        for n, e in ents.items():
            if not is_never(e):
                continue
            checks = [never_check(tr, t, n) for t in verify_windows(toks)]
            have = {r["window"] for r in rows if r["env"] == "R3" and r["entry"] == n and r["track"] == tr}
            ok = all(c is not None and c[0] for c in checks)
            key = n if tr == track else f"{tr}:{n}"
            subst[key] = {"verification": [c[1] if c else None for c in checks], "all_ok": ok, "substituted": 0}
            if ok:
                for t in toks:
                    if t not in have:
                        rows.append({"env": "R3", "entry": n, "window": t, "track": tr, "substituted": True,
                                     "metrics": {f"net_bp[{f}]": 0.0 for f in fees}})
                        subst[key]["substituted"] += 1
    ent = sorted({(r["track"], r["entry"]) for r in rows})
    names = [f"{t}:{e}" for t, e in ent]
    out = OUT / track / "report"
    out.mkdir(parents=True, exist_ok=True)
    X = {}
    for f in fees:
        for env in ENVS:
            M = np.full((len(ent), len(toks)), np.nan)
            for r in rows:
                if r["env"] == env:
                    M[ent.index((r["track"], r["entry"])), toks.index(r["window"])] = r["metrics"][f"net_bp[{f}]"]
            X[(f, env)] = M
    missing = {f"{f}/{e}": int(np.isnan(M).sum()) for (f, e), M in X.items()}
    blocks = R.day_blocks(toks)
    idx = R.bootstrap_indices(blocks, B, SEED)
    Cm = np.zeros((B, len(toks)))
    for b, I in enumerate(idx):
        np.add.at(Cm[b], I, 1.0)
    Cm /= Cm.sum(1, keepdims=True)
    tab = []
    for (f, env), M in X.items():
        Mz = np.nan_to_num(M)
        bs = Mz @ Cm.T
        for i, n in enumerate(names):
            tab.append({"entry": n, "env": env, "fee": f, "mean_net_bp": float(np.nanmean(M[i])),
                        "ci95_lo": float(np.percentile(bs[i], 2.5)), "ci95_hi": float(np.percentile(bs[i], 97.5)),
                        "windows": int(np.isfinite(M[i]).sum())})
    pd.DataFrame(tab).to_csv(out / "tab_pnl.csv", index=False)
    # paired differences vs the unfiltered base and vs track0 (same base)
    base_of = {("unfiltered", b): b for b in BASES}
    for fj in OUT.glob("*/freeze.json"):
        fc = json.loads(fj.read_text())
        for n, e in fc["entries"].items():
            base_of[(fc["track"], n)] = e["base"]
    dl = []
    for i, (t, e) in enumerate(ent):
        if t == "unfiltered":
            continue
        base = base_of[(t, e)]
        refs = [("unfiltered", base)] + ([("track0-metalabel", e2) for (t2, e2) in ent if t2 == "track0-metalabel"
                                           and base_of.get((t2, e2)) == base and t != "track0-metalabel"])
        for rt, re_ in refs:
            if (rt, re_) not in ent:
                continue
            j = ent.index((rt, re_))
            for (f, env), M in X.items():
                D = M[i] - M[j]
                bs = np.nan_to_num(D) @ Cm.T
                dl.append({"entry": f"{t}:{e}", "vs": f"{rt}:{re_}", "env": env, "fee": f,
                           "mean_diff_bp": float(np.nanmean(D)), "ci95_lo": float(np.percentile(bs, 2.5)),
                           "ci95_hi": float(np.percentile(bs, 97.5)), "p_le_0": float(np.mean(bs <= 0))})
    pd.DataFrame(dl).to_csv(out / "tab_delta.csv", index=False)
    # paired differences between environments for the same entry (transfer hypotheses)
    ed = []
    for i, (t, e) in enumerate(ent):
        if t != track:
            continue
        for a_, b_ in (("R1", "R2"), ("R3", "R2"), ("R2", "R1"), ("R3", "R1"), ("R3", "R3sh2"), ("R3", "R3sh1")):
            for f in fees:
                D = X[(f, a_)][i] - X[(f, b_)][i]
                bs = np.nan_to_num(D) @ Cm.T
                ed.append({"entry": f"{t}:{e}", "diff": f"{a_}-{b_}", "fee": f, "mean_diff_bp": float(np.nanmean(D)),
                           "ci95_lo": float(np.percentile(bs, 2.5)), "ci95_hi": float(np.percentile(bs, 97.5)),
                           "p_le_0": float(np.mean(bs <= 0)), "p_ge_0": float(np.mean(bs >= 0))})
    pd.DataFrame(ed).to_csv(out / "tab_envdiff.csv", index=False)
    # rank agreement across environments over the evaluated entry set
    rho = []
    for f in fees:
        for a, b in (("R1", "R3"), ("R2", "R3"), ("R3sh2", "R3"), ("R3sh1", "R3")):
            A, Bm = X[(f, a)], X[(f, b)]
            ok = np.isfinite(A).all(1) & np.isfinite(Bm).all(1)
            A, Bm = A[ok], Bm[ok]
            if len(A) < 3:
                continue
            ma, mb = A.mean(1), Bm.mean(1)
            rs = [R.spearman(A[:, I].mean(1), Bm[:, I].mean(1)) for I in idx]
            ks = [R.kendall(A[:, I].mean(1), Bm[:, I].mean(1)) for I in idx]
            rho.append({"fee": f, "pair": f"{a}~{b}", "n_entries": int(ok.sum()), "spearman": R.spearman(ma, mb),
                        "spearman_ci95_lo": float(np.nanpercentile(rs, 2.5)),
                        "spearman_ci95_hi": float(np.nanpercentile(rs, 97.5)), "kendall_b": R.kendall(ma, mb),
                        "kendall_ci95_lo": float(np.nanpercentile(ks, 2.5)),
                        "kendall_ci95_hi": float(np.nanpercentile(ks, 97.5))})
    pd.DataFrame(rho).to_csv(out / "tab_rho.csv", index=False)
    acc = [{"entry": f"{r['track']}:{r['entry']}", "env": r["env"], "window": r["window"], **(r.get("filter") or {})}
           for r in rows if r.get("filter")]
    pd.DataFrame(acc).groupby(["entry", "env"]).mean(numeric_only=True).reset_index().to_csv(out / "tab_accept.csv",
                                                                                            index=False)
    meta = {"track": track, "freeze": cfg, "missing": missing, "never_shortcut": subst, "windows": len(toks), "B": B, "seed": SEED,
            "unfiltered_source": str(X_EVAL)}
    (out / "meta.json").write_text(json.dumps(meta, indent=1))
    p = pd.DataFrame(tab)
    md = ["# Official tables: " + track, "", f"PREREG sha256 `{cfg['prereg_sha256']}`; {len(toks)} windows; 95 % day-block "
          f"bootstrap CI (B = {B}, seed {SEED}). References: unfiltered T3/T4/T5 (study 1) and the track0 baseline.", ""]
    for f in fees:
        piv = p[p["fee"] == f].pivot(index="entry", columns="env", values="mean_net_bp")[list(ENVS)]
        md += [f"## Mean net PnL per window (bp), fee {f}", "", piv.round(1).to_markdown(), ""]
    md += ["## Rank agreement across environments (rho)", "", pd.DataFrame(rho).round(3).to_markdown(index=False), ""]
    (out / "RESULTS_tables.md").write_text("\n".join(md))
    print(json.dumps({"report": str(out), "missing": sum(missing.values())}))


def main():
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="cmd")
    a1 = sp.add_parser("plan")
    a1.add_argument("tracks", nargs="+")
    a1.add_argument("--batch", required=True)
    a1.add_argument("--no-shadows", action="store_true")
    a2 = sp.add_parser("launch")
    a2.add_argument("batch")
    a2.add_argument("--par", type=int, default=8)
    a3 = sp.add_parser("status")
    a3.add_argument("batch")
    a4 = sp.add_parser("report")
    a4.add_argument("track")
    a5 = sp.add_parser("job")
    a5.add_argument("kind")
    a5.add_argument("args", nargs="+")
    a = ap.parse_args()
    if a.cmd == "plan":
        plan(a.tracks, a.batch, shadows=not a.no_shadows)
    elif a.cmd == "launch":
        launch(a.batch, min(a.par, 8))
    elif a.cmd == "status":
        status(a.batch)
    elif a.cmd == "report":
        report(a.track)
    elif a.cmd == "job":
        try:
            print(json.dumps({"job": [a.kind, *a.args], "result": job(a.kind, a.args)}))
        except Exception:
            traceback.print_exc()
            sys.exit(1)


if __name__ == "__main__":
    main()
