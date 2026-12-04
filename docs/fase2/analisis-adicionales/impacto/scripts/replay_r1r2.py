"""R1 and R2 cost of the SAME parent orders as the R3 impact runs, on the real tape of the same window, with the study-1
code read-only (xover: ReplayEnv, rules R1/R2 with the frozen impact parameters, strategies E5 and E1).

Mode I = E5 (all at once, remainder re-sent), mode T = E1 (TWAP, child every 10 s) with T_s = 600 s.
start_ns = insertion instant, so the arrival mid is the real mid at that instant (same definition as in R3).
The tape is truncated to t_ins + 600 + 300 s + 10 s (no effect on the result: replay is causal).
Also records the R2 market statistics (sigma, V of xover.env.models.MarketStats, fed exactly as ReplayEnv does) at
the insertion step, and plain 10-min pre-insertion estimates (same definitions as the R3 analysis).

Usage: python -B replay_r1r2.py DESIGN.json OUT.jsonl
"""
from __future__ import annotations

import json
import math
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np

sys.path.insert(0, "/data/scratch-operator/xover")
from xover.campaign import study as S  # noqa: E402
from xover.env.models import MarketStats  # noqa: E402
from xover.env.replay import ReplayEnv  # noqa: E402
from xover.sdk import StrategyHost, make_strategy  # noqa: E402
from xover.tape.tape import MarketTape  # noqa: E402

STEP = 100_000_000
S_NS = 1_000_000_000


def pre_stats(mid, vol_step, k0, n=6000):
    """sigma (bp/sqrt s, std of 1 s log returns of the forward-filled 100 ms mid) and V (lots/s) over [k0-n, k0)."""
    a = max(0, k0 - n)
    m = mid[a:k0 + 1]
    m1 = m[::10]
    r = 1e4 * np.diff(np.log(m1))
    r = r[np.isfinite(r)]
    return float(np.std(r, ddof=1)) if len(r) > 2 else math.nan, float(vol_step[a:k0].sum()) / ((k0 - a) * 0.1)


def ffill(m):
    m = m.copy()
    ok = np.isfinite(m)
    idx = np.where(ok, np.arange(len(m)), 0)
    np.maximum.accumulate(idx, out=idx)
    m = m[idx]
    m[:np.argmax(ok)] = m[np.argmax(ok)]
    return m


def main():
    design = json.loads(Path(sys.argv[1]).read_text())
    out = Path(sys.argv[2])
    done = set()
    if out.exists():
        for line in out.read_text().splitlines():
            j = json.loads(line)
            done.add((j["window"], j["t_ins_s"]))
    st = S.load()
    envs = {"R1": S.rules(st, "R1"), "R2": S.rules(st, "R2")}
    for w in design["windows"]:
        tok = w["token"]
        tape_full = None
        for t_ins in design["t_ins_s"]:
            if (tok, t_ins) in done:
                continue
            if tape_full is None:
                tape_full = MarketTape.load(S.TAPES / f"{tok}.npz")
            tp = tape_full
            n_keep = int((t_ins + 600 + 300 + 10) * S_NS // STEP)
            meta = dict(tp.meta)
            meta["n_steps"] = min(int(tp.meta["n_steps"]), n_keep)
            tp2 = MarketTape.__new__(MarketTape)
            tp2.__dict__.update(tp.__dict__)
            tp2.meta = meta
            k0 = int(t_ins * S_NS // STEP)
            mid_raw = tp2.mid()[: meta["n_steps"] + 1].astype(float)
            mid = ffill(mid_raw)
            # traded lots per step (same assignment as ReplayEnv: trades with t in [t_{k-1}, t_k) belong to step k)
            mt = np.searchsorted(tp.tr_t, np.arange(meta["n_steps"] + 1, dtype=np.int64) * STEP, side="left")
            cq = np.concatenate([[0], np.cumsum(tp.tr_q)])
            vol_step = np.diff(np.concatenate([[0], cq[mt]]))
            ms = MarketStats()
            for k in range(k0 + 1):
                ms.update(float(mid_raw[k]), int(vol_step[k]))
            sig_pre, v_pre = pre_stats(mid, vol_step, k0)
            specs = []
            for mode in design["modes"]:
                for lots in design["sizes_lots"]:
                    for side in (1, -1):
                        if mode == "I":
                            spec = {"name": "E5", "params": {"X_lots": lots, "side": side, "T_s": 600, "child_s": 10}}
                        else:
                            spec = {"name": "E1", "params": {"X_lots": lots, "side": side, "T_s": 600, "child_s": 10}}
                        specs.append((mode, lots, side, spec))
            rows = []
            for env, rules in envs.items():
                e = ReplayEnv(tp2, rules, seed=w["seed"], start_ns=t_ins * S_NS, name=env)
                hosts = [StrategyHost(make_strategy(s), pipeline=None, liquidate=False) for (_, _, _, s) in specs]
                res = e.run_many(hosts)
                arr = float(mid[k0])
                for (mode, lots, side, spec), r in zip(specs, res):
                    f = np.asarray([x[:5] for x in r.fills], dtype=float).reshape(-1, 5)
                    q = f[:, 3]
                    done_q = float(q.sum())
                    vwap = float((f[:, 2] * q).sum() / done_q) if done_q else math.nan
                    is_bp = 1e4 * side * (vwap - arr) / arr if done_q else math.nan
                    # paired cost: each fill against the (unaffected) market mid at the grid step of the fill
                    kf = np.minimum((f[:, 0] // STEP).astype(int), len(mid) - 1)
                    is_emp = 1e4 * side * float((q * (f[:, 2] - mid[kf])).sum()) / (done_q * arr) if done_q else math.nan
                    rows.append({"env": env, "window": tok, "seed": w["seed"], "t_ins_s": t_ins, "mode": mode,
                                 "lots": lots, "side": side, "filled": done_q, "vwap": vwap, "arr_mid": arr,
                                 "is_bp": is_bp, "is_emp_bp": is_emp, "n_fills": len(f), "t_first": float(f[:, 0].min()) if len(f) else None,
                                 "t_last": float(f[:, 0].max()) if len(f) else None, "counters": r.counters})
            for r in rows:
                r.update({"r2_sigma_bp_s": ms.sigma, "r2_V_lots_s": ms.v, "pre_sigma_bp_s": sig_pre,
                          "pre_V_lots_s": v_pre})
            with out.open("a") as fo:
                for r in rows:
                    fo.write(json.dumps(r) + "\n")
            print(tok, t_ins, len(rows), flush=True)


if __name__ == "__main__":
    main()
