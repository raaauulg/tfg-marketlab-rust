"""Campaign jobs. Each job writes one JSON-lines file per (job kind, window) under runs/<campaign>/; a job whose output
exists is skipped, so a campaign can be resumed. Every line = one (env, entry) run with its metrics at every fee
schedule; raw fills are kept in a sibling .fills.json.gz for re-analysis.

    replay_window(st, token, seed, envs, entries, out)     R1 / R2 / R2lo / R2hi on the real tape
    r3_window(st, token, seed, entries, out, ...)          R3 runs (one bridge session per entry), the shadow run, and
                                                           R3sh1 / R3sh2 replays of every entry over the shadow tape
"""
from __future__ import annotations

import gzip
import json
import shutil
import time
from pathlib import Path

import numpy as np

from ..analysis.metrics import exec_metrics, run_metrics
from ..env.bridge import BridgeEnv
from ..features import FeaturePipeline
from ..sdk import StrategyHost, make_strategy
from ..tape.sim import read_full
from ..tape.tape import MarketTape
from . import study as S

START_NS = 600 * 10**9


def _host(spec, liquidate=True, pipe=None):
    return StrategyHost(make_strategy(spec), pipeline=pipe, liquidate=liquidate)


def _is_exec(spec):
    return spec["name"].startswith("E")


def _metrics(res, mid, fees, mkt_vol=None, perp_last=None):
    r = res.to_json() if hasattr(res, "to_json") else res
    if _is_exec(r["strategy"]):
        return exec_metrics({**r, "start_ns": START_NS}, mid, fees)
    return run_metrics(r, mid, fees, START_NS, mkt_vol, perp_last)


def _write(out: Path, rows: list, fills: dict):
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    tmp.write_text("".join(json.dumps(r, sort_keys=True) + "\n" for r in rows))
    with gzip.open(out.with_suffix(".fills.json.gz"), "wt") as f:
        json.dump(fills, f)
    tmp.rename(out)


def replay_tape(st, tp: MarketTape, token: str, seed: int, envs: list, entries: dict, tag: str = "") -> tuple:
    """All entries in one shared pass per env (identical market input, shared feature pipeline)."""
    fees = S.fees(st)
    mid = tp.mid()
    mkt_vol = float(tp.tr_q.sum())
    pl = float(tp.pp_p[-1]) if len(tp.pp_p) else None
    rows, fills = [], {}
    for env in envs:
        e = S.replay_env(st, env, tp, seed)
        pipe = FeaturePipeline()
        names = list(entries)
        hosts = [_host(entries[n], liquidate=not _is_exec(entries[n]), pipe=pipe) for n in names]
        t0 = time.time()
        res = e.run_many(hosts)
        dt = time.time() - t0
        for n, r in zip(names, res):
            m = _metrics(r, mid, fees, mkt_vol, pl)
            rows.append({"env": env + tag, "entry": n, "window": token, "seed": seed, "spec": r.strategy,
                         "counters": r.counters, "host": r.host, "metrics": m, "pass_s": dt,
                         "feat_diag": pipe.diag()})
            fills[f"{env}{tag}/{n}"] = r.fills
            if r.perp_fills:
                fills[f"{env}{tag}/{n}/perp"] = r.perp_fills
    return rows, fills


def replay_window(st, token, seed, envs, entries, out: Path, tapes: Path = S.TAPES):
    if out.exists():
        return "skip"
    tp = MarketTape.load(tapes / f"{token}.npz")
    rows, fills = replay_tape(st, tp, token, seed, envs, entries)
    _write(out, rows, fills)
    return len(rows)


def r3_window(st, token, seed, entries, out: Path, duration_s=21600, grid_ms=100, shadow_envs=("R3sh1", "R3sh2"),
              work_root: Path | None = None, keep_light=False):
    """R3 for every entry + one shadow run + replays over the shadow tape. Sessions run sequentially in this process;
    parallelism is across windows (each R3 session is one process, optionally under XOVER_CPU_WRAPPER)."""
    if out.exists():
        return "skip"
    fees = S.fees(st)
    work_root = work_root or (S.ROOT / "scratch" / "r3" / token)
    rows, fills = [], {}
    # shadow
    sh = BridgeEnv(token, seed, duration_s=duration_s, grid_ms=100, work=work_root / "shadow")
    t0 = time.time()
    run_dir = sh.run_shadow()
    t_shadow = time.time() - t0
    man = json.loads((run_dir / "manifest.json").read_text())
    tp = read_full(run_dir, token, seed, duration_s * 10**9)
    shutil.rmtree(work_root / "shadow", ignore_errors=True)
    rr, ff = replay_tape(st, tp, token, seed, [e.replace("R3sh", "R") for e in shadow_envs], entries, tag="sh")
    for r in rr:
        r["env"] = r["env"].replace("R1sh", "R3sh1").replace("R2sh", "R3sh2")
        r["shadow"] = {"log_hash": man.get("log_hash"), "economic_hash": man.get("economic_hash"), "wall_s": t_shadow}
    rows += rr
    fills.update({k.replace("R1sh", "R3sh1").replace("R2sh", "R3sh2"): v for k, v in ff.items()})
    sh_mid = tp.mid()
    pl = float(tp.pp_p[-1]) if len(tp.pp_p) else None
    del tp
    for n, spec in entries.items():
        be = BridgeEnv(token, seed, duration_s=duration_s, grid_ms=grid_ms, work=work_root / n)
        h = _host(spec, liquidate=not _is_exec(spec), pipe=FeaturePipeline())
        res = be.run(h)
        L = np.load(res.market["light"])
        l1 = L["l1"]
        mid = np.full(duration_s * 10 + 1, np.nan)
        ok = (l1[:, 1] >= 0) & (l1[:, 3] >= 0)
        k = l1[ok, 0]
        mid[k[k < len(mid)]] = ((l1[ok, 1] + l1[ok, 3]) / 2.0)[k < len(mid)]
        m = _metrics(res, mid, fees, float(L["mkt_volume"]), pl)
        div = _divergence(sh_mid, mid, res.fills)
        rows.append({"env": "R3", "entry": n, "window": token, "seed": seed, "spec": res.strategy,
                     "counters": res.counters, "host": res.host, "market": res.market, "metrics": m, "divergence": div})
        fills[f"R3/{n}"] = res.fills
        fills[f"R3/{n}/perp"] = res.perp_fills
        if not keep_light:
            shutil.rmtree(work_root / n, ignore_errors=True)
    _write(out, rows, fills)
    shutil.rmtree(work_root, ignore_errors=True)
    return len(rows)


def _divergence(sh_mid, mid, fills) -> dict:
    """How far the R3 run's mid path is from the shadow (same seed) after the first own fill / at fixed lags."""
    n = min(len(sh_mid), len(mid))
    d = np.abs(np.asarray(mid[:n]) - np.asarray(sh_mid[:n]))
    first_diff = int(np.argmax(d > 0)) if np.nanmax(np.nan_to_num(d)) > 0 else -1
    out = {"first_mid_diff_step": first_diff, "first_fill_t": int(fills[0][0]) if fills else -1}
    ref = np.nanmean(sh_mid[:n])
    for lag_s in (1, 10, 60, 600, 3600):
        if first_diff >= 0 and first_diff + lag_s * 10 < n:
            seg = d[first_diff: first_diff + lag_s * 10]
            out[f"mean_abs_mid_diff_bp_{lag_s}s"] = float(1e4 * np.nanmean(seg) / ref)
    out["mean_abs_mid_diff_bp_all"] = float(1e4 * np.nanmean(d) / ref)
    return out
