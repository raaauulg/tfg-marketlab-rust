"""Evaluation campaign (docs/fase2/PREREG.md): job list; one job = one process (optionally under XOVER_CPU_WRAPPER).

    python -m xover.campaign.run plan                              # write the job list (runs/eval/jobs.json)
    python -m xover.campaign.run job KIND ARGS...                  # run one job (what `launch` spawns)
    python -m xover.campaign.run preflight                         # check frozen calibration, binary, tapes, disk
    python -m xover.campaign.run launch [--par 8]                  # run every pending job, shadows first; resumable
    python -m xover.campaign.run status                            # done/total jobs per kind
Run from the package root (fase2/xover) or set XOVER_ROOT. Environment: XOVER_ROOT, XOVER_DATA, XOVER_R3_BIN,
XOVER_CPU_WRAPPER, XOVER_PYTHON (interpreter for spawned jobs; default: the current one), XOVER_FROZEN_MD (override of
the file whose text must contain the sha256 of runs/calib/frozen.json).

Job kinds (outputs under runs/eval/<kind>/...; a job whose output exists is skipped):
  real   TOKEN         R1, R2, R2lo, R2hi on the real tape: main entries, P0, execution, M2fa per fee, P sensitivity
  shadow TOKEN         R3-shadow run + R3sh1 / R3sh2 replays of the same set (+ tiny entries on the R3-tiny windows)
  r3     TOKEN ENTRY   one R3 session (main entries, P0, execution, M2fa per fee, tiny entries, PING)
  annex  TOKEN ENTRY GRID   R3 at 1 / 10 / 50 ms with 1 ms constant latency (exploratory)
An R3 session runs the simulator inside the job's own process budget (lock-step: only one of the two processes is
active at a time).
"""
from __future__ import annotations

import argparse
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

from ..env.bridge import BridgeEnv
from ..features import FeaturePipeline
from ..tape.sim import read_full
from ..tape.tape import MarketTape
from . import jobs as J
from . import study as S

OUT = S.ROOT / "runs" / "eval"
EXEC_DUR_S = 600 + 1800 + 300
ANNEX = {"entries": ["M1", "M3a", "T5", "T4", "P1b"], "grids": [50, 10, 1], "windows": 4}
TINY_N = 20
PING_N = 10


def entry_sets(st, wi: int, token: str) -> dict:
    """All entries of one evaluation window, by group."""
    main = dict(S.frozen_specs(st))
    main["P0"] = {"name": "P0", "params": st["exploratory"]["P0"]["params"]}
    ex = {}
    side = 1 if wi % 2 == 0 else -1
    for e, cfg in st["execution"]["algos"].items():
        for b in st["execution"]["sizes_btc"]:
            ex[f"{e}_{b}"] = {"name": cfg["cls"], "params": {**cfg.get("params", {}), "X_lots": int(b * 100_000),
                                                           "side": side, "T_s": st["execution"]["T_s"]}}
    fa = {f"M2fa[{k}]": {"name": "M2fa", "params": {**main["M2"]["params"], "fee_maker_bp": v["maker_bp"]}}
          for k, v in S.fees(st).items()}
    sens = {}
    for n in ("P1a", "P1b", "P2"):
        grid = st["strategies"][n]["sensitivity"]
        import itertools
        keys = list(grid)
        for combo in itertools.product(*(grid[k] for k in keys)):
            p = {**main[n]["params"], **dict(zip(keys, combo))}
            if p != main[n]["params"]:
                sens[f"{n}~" + ",".join(f"{k}={v}" for k, v in zip(keys, combo))] = {"name": main[n]["name"], "params": p}
    tiny = {}
    if wi < TINY_N:
        for n in st["headline"]:
            tiny[f"{n}@tiny"] = S.scaled(main[n], st["r3_tiny"]["clip_lots"])
    ping = {"PING": {"name": "PING", "params": st["exploratory"]["PING"]["params"]}} if wi < PING_N else {}
    return {"main": main, "exec": ex, "m2fa": fa, "sens": sens, "tiny": tiny, "ping": ping}


def plan(st, out: Path) -> list:
    wins = st["windows"]["evaluation"]
    jl = []
    for wi, w in enumerate(wins):
        jl.append(["shadow", w["token"]])
    for wi, w in enumerate(wins):
        jl.append(["real", w["token"]])
        es = entry_sets(st, wi, w["token"])
        for grp in ("main", "exec", "m2fa", "tiny", "ping"):
            for n in es[grp]:
                jl.append(["r3", w["token"], n])
    for w in wins[: ANNEX["windows"]]:
        for n in ANNEX["entries"]:
            for g in ANNEX["grids"]:
                jl.append(["annex", w["token"], n, str(g)])
    out.mkdir(parents=True, exist_ok=True)
    (out / "jobs.json").write_text(json.dumps(jl))
    return jl


def _dst(kind, args) -> Path:
    safe = lambda s: s.replace("[", "_").replace("]", "").replace("~", "-").replace(",", "_").replace("=", "")
    if kind in ("real", "shadow"):
        return OUT / kind / f"{args[0]}.jsonl"
    if kind == "r3":
        return OUT / "r3" / args[0] / f"{safe(args[1])}.json"
    return OUT / "annex" / args[0] / f"{safe(args[1])}_{args[2]}ms.json"


def _window(st, token):
    for wi, w in enumerate(st["windows"]["evaluation"]):
        if w["token"] == token:
            return wi, w["seed"]
    raise KeyError(token)


def _replay_set(es, include_tiny):
    d = {**es["main"], **es["exec"], **es["m2fa"], **es["sens"], **es["ping"]}
    if include_tiny:
        d.update(es["tiny"])
    return d


def job(kind, args):
    st = S.load()
    dst = _dst(kind, args)
    if dst.exists():
        return "skip"
    token = args[0]
    wi, seed = _window(st, token)
    es = entry_sets(st, wi, token)
    dst.parent.mkdir(parents=True, exist_ok=True)
    if kind == "real":
        tp = MarketTape.load(S.TAPES / f"{token}.npz")
        rows, fills = J.replay_tape(st, tp, token, seed, ["R1", "R2"], _replay_set(es, False))
        r2, f2 = J.replay_tape(st, tp, token, seed, ["R2lo", "R2hi"], es["main"])   # impact robustness: main only
        fills.update(f2)
        J._write(dst, rows + r2, fills)
    elif kind == "shadow":
        work = S.ROOT / "scratch" / "eval" / f"shadow_{token}"
        shutil.rmtree(work, ignore_errors=True)            # a retry must not read a stale partial run dir
        be = BridgeEnv(token, seed, work=work, use_cpu_wrapper=False)
        t0 = time.time()
        rd = be.run_shadow()
        wall = time.time() - t0
        man = json.loads((rd / "manifest.json").read_text())
        xb = json.loads((rd / "xover_bridge.json").read_text())
        tp = read_full(rd, token, seed, 21600 * 10**9)
        shutil.rmtree(work, ignore_errors=True)
        np.savez_compressed(OUT / "shadow" / f"{token}.mid.npz", mid=tp.mid().astype(np.float64),
                            pp_t=tp.pp_t, pp_p=tp.pp_p, pp_s=tp.pp_s)
        rows, fills = J.replay_tape(st, tp, token, seed, ["R1", "R2"], _replay_set(es, True), tag="sh")
        for r in rows:
            r["env"] = r["env"].replace("R1sh", "R3sh1").replace("R2sh", "R3sh2")
            r["shadow"] = {"log_hash": man.get("log_hash"), "economic_hash": man.get("economic_hash"), "wall_s": wall,
                           "perp_late": xb.get("counters", {}).get("perp_late", 0),
                           "mkt_volume_lots": float(np.asarray(tp.tr_q, dtype=np.float64).sum()), "n_trades": int(len(tp.tr_q))}
        J._write(dst, rows, {k.replace("R1sh", "R3sh1").replace("R2sh", "R3sh2"): v for k, v in fills.items()})
    elif kind in ("r3", "annex"):
        n = args[1]
        spec = None
        for grp in es.values():
            if n in grp:
                spec = grp[n]
        assert spec is not None, n
        is_exec = J._is_exec(spec)
        grid = int(args[2]) if kind == "annex" else 100
        dur = EXEC_DUR_S if is_exec else 21600
        work = S.ROOT / "scratch" / "eval" / f"{kind}_{token}_{dst.stem}"
        shutil.rmtree(work, ignore_errors=True)
        be = BridgeEnv(token, seed, duration_s=dur, grid_ms=grid, work=work, use_cpu_wrapper=False,
                       latency_ms=1.0 if kind == "annex" else 2.0)
        pipe = FeaturePipeline()
        h = J._host(spec, liquidate=not is_exec, pipe=pipe)
        t0 = time.time()
        res = be.run(h)
        wall = time.time() - t0
        L = np.load(res.market["light"])
        l1 = L["l1"]
        mid = np.full(dur * 10 + 1, np.nan)
        ok = (l1[:, 1] >= 0) & (l1[:, 3] >= 0) & (l1[:, 0] < len(mid))
        mid[l1[ok, 0]] = (l1[ok, 1] + l1[ok, 3]) / 2.0
        shf = OUT / "shadow" / f"{token}.mid.npz"
        pl = None
        div = None
        if shf.exists():
            sh = np.load(shf)
            pl = float(sh["pp_p"][sh["pp_t"] < dur * 10**9][-1])
            div = J._divergence(sh["mid"][: len(mid)], mid, res.fills)
        m = J._metrics(res, mid, S.fees(st), float(L["mkt_volume"]), pl)
        row = {"env": "R3" if kind == "r3" else f"R3@{grid}ms", "entry": n, "window": token, "seed": seed,
               "spec": res.strategy, "counters": res.counters, "host": res.host,
               "market": {k: v for k, v in res.market.items() if k != "light"}, "metrics": m, "divergence": div,
               "wall_s": wall, "fills": res.fills, "perp_fills": res.perp_fills, "feat_diag": pipe.diag()}
        np.savez_compressed(dst.with_suffix(".mid.npz"), mid=mid.astype(np.float32))
        tmp = dst.with_suffix(".tmp")
        tmp.write_text(json.dumps(row, default=str))
        tmp.rename(dst)
        shutil.rmtree(work, ignore_errors=True)
    return "ok"


def integrity(token: str) -> list:
    """PREREG §2.6 stop rule, checked after every finished job of a window: perp_late == 0 in every R3 run and shadow,
    and P0's perp leg (gross USDT, number of fills) bit-identical across R1, R2, R3sh1, R3sh2 and R3."""
    bad, p0 = [], {}
    for kind in ("real", "shadow"):
        f = _dst(kind, [token])
        if f.exists():
            for l in f.read_text().splitlines():
                r = json.loads(l)
                if kind == "shadow" and r.get("shadow", {}).get("perp_late", 0):
                    bad.append(f"shadow perp_late={r['shadow']['perp_late']} {token}")
                if r["entry"] == "P0":
                    p0[r["env"]] = (r["metrics"].get("perp_gross_usdt"), r["metrics"].get("perp_n_fills"))
    for sub in ("r3", "annex"):
        d = OUT / sub / token
        if d.exists():
            for f in d.glob("*.json"):
                r = json.loads(f.read_text())
                if r.get("counters", {}).get("perp_late", 0):
                    bad.append(f"perp_late={r['counters']['perp_late']} {sub} {token} {r['entry']}")
                if sub == "r3" and r["entry"] == "P0":
                    p0["R3"] = (r["metrics"].get("perp_gross_usdt"), r["metrics"].get("perp_n_fills"))
    if len(set(p0.values())) > 1:
        bad.append(f"P0 not identical {token}: {p0}")
    return bad


def preflight(st, out: Path) -> dict:
    """Everything a campaign needs, checked before the first job (resume: delete runs/eval/STOP after fixing)."""
    from ..env.bridge import BIN, sha256_file
    wins = [w["token"] for w in st["windows"]["evaluation"]]
    miss = [t for t in wins if not (S.TAPES / f"{t}.npz").exists()]
    usage = shutil.disk_usage(next(p for p in (S.DATA, S.ROOT, Path("/")) if p.exists()))
    rep = {"frozen": S.FROZEN.exists(), "binary": BIN.exists(), "binary_sha256": sha256_file(BIN) if BIN.exists() else None,
           "missing_eval_tapes": miss, "data_used_frac": usage.used / usage.total,
           "stop_file": (out / "STOP").exists()}
    from ..env.bridge import sha256_file as _sha
    fzf = Path(os.environ.get("XOVER_FROZEN_MD") or S.ROOT.parents[1] / "docs" / "fase2" / "prereg" / "FROZEN.md")
    fz = fzf.read_text() if fzf.exists() else ""
    rep["frozen_sha_matches"] = S.FROZEN.exists() and _sha(S.FROZEN) in fz
    rep["ok"] = rep["frozen_sha_matches"] and rep["frozen"] and rep["binary"] and not miss and rep["data_used_frac"] < 0.75 and not rep["stop_file"]
    return rep


def launch(par: int, out: Path):
    """Simple scheduler: up to `par` concurrent `job` subprocesses, each under XOVER_CPU_WRAPPER if set; failures are logged to
    runs/eval/failed.jsonl and stop the launcher (docs: stop the campaign and report)."""
    jl = json.loads((out / "jobs.json").read_text())
    pending = [j for j in jl if not _dst(j[0], j[1:]).exists()]
    # longest first (no tail at the end); a job that needs a shadow not yet done is skipped until it exists
    ann_w = {j[1] for j in jl if j[0] == "annex"}
    def _prio(j):
        k = j[0]
        if k == "shadow":
            return 0 if j[1] in ann_w else 2
        if k == "annex":
            return {"1": 1, "10": 4, "50": 5}.get(j[-1], 5)
        if k == "real":
            return 3
        if k == "r3" and "_1btc" in j[2]:
            return 6
        if k == "r3" and j[2].startswith("E"):
            return 8                                        # execution sessions are 2700 s
        return 7
    pending.sort(key=_prio)                                 # stable: plan order within a class
    # adopt jobs still running from a previous launcher (restart without duplicating work)
    adopted = []
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            argv = (Path("/proc") / pid / "cmdline").read_bytes().split(b"\0")
        except OSError:
            continue
        argv = [x.decode() for x in argv if x]
        if "xover.campaign.run" in argv and "job" in argv and Path(argv[0]).name.startswith("python"):
            j = argv[argv.index("job") + 1:]
            if j in pending:
                pending.remove(j)
                adopted.append((int(pid), j, time.time()))
    # r3 jobs of a window only after its shadow (divergence needs the shadow mid)
    running = []
    retries = {}
    log = open(out / "launch.log", "a")
    fail = out / "failed.jsonl"
    stop = out / "STOP"
    py = os.environ.get("XOVER_PYTHON") or sys.executable
    while pending or running or adopted:
        for pid, j, t0 in list(adopted):
            try:
                os.kill(pid, 0)
                alive = Path(f"/proc/{pid}").exists() and b"xover.campaign.run" in Path(f"/proc/{pid}/cmdline").read_bytes()
            except OSError:
                alive = False
            if not alive:
                adopted.remove((pid, j, t0))
                ok = _dst(j[0], j[1:]).exists()
                log.write(json.dumps({"job": j, "adopted": True, "ok": ok, "t": time.time()}) + "\n")
                log.flush()
                if ok:
                    bad = integrity(j[1])
                    if bad:
                        stop.write_text("integrity: " + "; ".join(bad))
                else:
                    with open(fail, "a") as f:
                        f.write(json.dumps({"job": j, "rc": "adopted-lost", "t": time.time()}) + "\n")
                    retries[tuple(j)] = 1
                    pending.insert(0, j)
        for p, j, t0 in list(running):
            rc = p.poll()
            lim = 12 * 3600 if (j[0] == "annex" and j[-1] == "1") else 6 * 3600
            if rc is None and time.time() - t0 > lim:                # hung job (e.g. bridge socket): counts as failure
                p.kill()
                rc = p.wait()
            if rc is not None:
                running.remove((p, j, t0))
                log.write(json.dumps({"job": j, "rc": rc, "s": round(time.time() - t0, 1), "t": time.time()}) + "\n")
                log.flush()
                if rc == 0:
                    try:
                        bad = integrity(j[1])
                    except Exception as ex:                       # unreadable output = failure, not silence
                        bad = [f"integrity check error {j}: {ex!r}"]
                    if bad:
                        with open(fail, "a") as f:
                            f.write(json.dumps({"job": j, "integrity": bad, "t": time.time()}) + "\n")
                        stop.write_text("integrity: " + "; ".join(bad))
                if rc != 0:
                    with open(fail, "a") as f:
                        f.write(json.dumps({"job": j, "rc": rc, "t": time.time()}) + "\n")
                    if retries.get(tuple(j), 0) < 1:              # one retry (transient socket / kill errors)
                        retries[tuple(j)] = retries.get(tuple(j), 0) + 1
                        pending.insert(0, j)
                    else:
                        stop.write_text("job failed twice: " + json.dumps(j))
        if stop.exists():
            if not running and not adopted:
                break
            time.sleep(5)
            continue
        while pending and len(running) + len(adopted) < par:
            ready = None
            for i, j in enumerate(pending):
                if j[0] in ("r3", "annex") and not _dst("shadow", [j[1]]).exists():
                    if any(r[1][0] == "shadow" and r[1][1] == j[1] for r in running + adopted) or \
                            any(q[0] == "shadow" and q[1] == j[1] for q in pending):
                        continue
                ready = i
                break
            if ready is None:
                break
            j = pending.pop(ready)
            elog = open(out / "jobs.log", "a")
            p = subprocess.Popen([*shlex.split(os.environ.get("XOVER_CPU_WRAPPER", "")), py, "-m", "xover.campaign.run", "job", *j],
                                 cwd=S.ROOT, stdout=elog, stderr=subprocess.STDOUT)
            running.append((p, j, time.time()))
        time.sleep(2)
    log.write(json.dumps({"done": not pending, "stopped": stop.exists(), "t": time.time()}) + "\n")


def status(out: Path):
    jl = json.loads((out / "jobs.json").read_text())
    from collections import Counter
    done = Counter(j[0] for j in jl if _dst(j[0], j[1:]).exists())
    tot = Counter(j[0] for j in jl)
    print(json.dumps({k: f"{done.get(k, 0)}/{v}" for k, v in tot.items()}))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd")
    ap.add_argument("args", nargs="*")
    ap.add_argument("--par", type=int, default=8)
    a = ap.parse_args()
    st = S.load()
    if a.cmd == "plan":
        jl = plan(st, OUT)
        from collections import Counter
        print(json.dumps(Counter(j[0] for j in jl)))
    elif a.cmd == "job":
        try:
            print(json.dumps({"job": a.args, "result": job(a.args[0], a.args[1:])}), flush=True)
        except Exception:
            traceback.print_exc()
            sys.exit(1)
    elif a.cmd == "preflight":
        print(json.dumps(preflight(st, OUT), indent=1))
    elif a.cmd == "launch":
        pf = preflight(st, OUT)
        if not pf["ok"]:
            print(json.dumps(pf, indent=1))
            sys.exit(2)
        launch(a.par, OUT)
    elif a.cmd == "status":
        status(OUT)


if __name__ == "__main__":
    main()
