#!/usr/bin/env python3
"""Dry run (docs/fase2/PREREG.md §9) on ONE pilot window: every entry in R1, R2, R3, R3sh1, R3sh2 (+ P0, PING, M2fa per
fee level, E1-E5 at 10 BTC). Checks: P0 identical everywhere, R3 perp stream == real perp tape, A0 in R3 == shadow
log hash, perp_late == 0. Writes runs/dry/<token>.jsonl (+ fills) and runs/dry/<token>.checks.json.
Usage: dry_run.py TOKEN [--minutes N] [--threads 6]"""
import argparse
import json
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from xover.campaign import jobs, study as S
from xover.env.bridge import BridgeEnv
from xover.features import FeaturePipeline
from xover.tape.sim import read_full
from xover.tape.tape import MarketTape

ap = argparse.ArgumentParser()
ap.add_argument("token")
ap.add_argument("--minutes", type=int, default=360)
ap.add_argument("--threads", type=int, default=6)
ap.add_argument("--out", default="runs/dry")
a = ap.parse_args()
st = S.load()
seed = {w["token"]: w["seed"] for w in st["windows"]["pilot"]}[a.token]
dur = a.minutes * 60
entries = dict(S.frozen_specs(st))
for k in ("P0", "PING"):
    entries[k] = {"name": st["exploratory"][k]["cls"], "params": st["exploratory"][k]["params"]}
for fs, v in S.fees(st).items():
    entries[f"M2fa[{fs}]"] = {"name": "M2fa", "params": {**entries["M2"]["params"], "fee_maker_bp": v["maker_bp"]}}
for e in ("E1", "E2", "E3", "E4", "E5"):
    p = st["execution"]["algos"][e].get("params", {})
    entries[f"{e}_10"] = {"name": e, "params": {**p, "X_lots": 1_000_000, "side": 1, "T_s": min(1800, dur - 700)}}
out = Path(a.out)
out.mkdir(parents=True, exist_ok=True)
rows, fills, timing = [], {}, {}

# real tape: R1, R2
tp = MarketTape.load(S.TAPES / f"{a.token}.npz")
if dur < tp.duration_ns // 10**9:
    tp.meta["n_steps"] = dur * 10
t0 = time.time()
r, f = jobs.replay_tape(st, tp, a.token, seed, ["R1", "R2"], entries)
timing["replay_real_R1R2_s"] = time.time() - t0
rows += r
fills.update(f)
real_pp = (tp.pp_t[tp.pp_t < dur * 10**9], tp.pp_p[tp.pp_t < dur * 10**9], tp.pp_s[tp.pp_t < dur * 10**9])

# shadow
work = S.ROOT / "scratch" / "dry" / a.token
sh = BridgeEnv(a.token, seed, duration_s=dur, work=work / "shadow")
t0 = time.time()
rd = sh.run_shadow()
timing["shadow_s"] = time.time() - t0
man = json.loads((rd / "manifest.json").read_text())
stp = read_full(rd, a.token, seed, dur * 10**9)
xb_sh = json.loads((rd / "xover_bridge.json").read_text())
shutil.rmtree(work / "shadow", ignore_errors=True)
t0 = time.time()
r, f = jobs.replay_tape(st, stp, a.token, seed, ["R1", "R2"], entries, tag="sh")
timing["replay_shadow_R1R2_s"] = time.time() - t0
for x in r:
    x["env"] = x["env"].replace("R1sh", "R3sh1").replace("R2sh", "R3sh2")
rows += r
fills.update({k.replace("R1sh", "R3sh1").replace("R2sh", "R3sh2"): v for k, v in f.items()})
sh_mid = stp.mid()
sim_pp = (stp.pp_t, stp.pp_p, stp.pp_s)


def one(item):
    n, spec = item
    be = BridgeEnv(a.token, seed, duration_s=dur, work=work / n.replace("[", "_").replace("]", ""))
    h = jobs._host(spec, liquidate=not jobs._is_exec(spec), pipe=FeaturePipeline())
    t = time.time()
    res = be.run(h)
    wall = time.time() - t
    L = np.load(res.market["light"])
    l1 = L["l1"]
    mid = np.full(dur * 10 + 1, np.nan)
    ok = (l1[:, 1] >= 0) & (l1[:, 3] >= 0) & (l1[:, 0] < len(mid))
    mid[l1[ok, 0]] = (l1[ok, 1] + l1[ok, 3]) / 2.0
    m = jobs._metrics(res, mid, S.fees(st), float(L["mkt_volume"]), float(sim_pp[1][-1]))
    row = {"env": "R3", "entry": n, "window": a.token, "seed": seed, "spec": res.strategy, "counters": res.counters,
           "host": res.host, "market": res.market, "metrics": m, "divergence": jobs._divergence(sh_mid, mid, res.fills),
           "wall_s": wall}
    shutil.rmtree(be.work, ignore_errors=True)
    return n, row, res


t0 = time.time()
with ThreadPoolExecutor(a.threads) as ex:
    r3 = list(ex.map(one, entries.items()))
timing["r3_all_wall_s"] = time.time() - t0
res3 = {}
for n, row, res in r3:
    rows.append(row)
    fills[f"R3/{n}"] = res.fills
    fills[f"R3/{n}/perp"] = res.perp_fills
    res3[n] = res
(out / f"{a.token}.jsonl").write_text("".join(json.dumps(x, sort_keys=True, default=str) + "\n" for x in rows))

# checks
def perp_of(env, n):
    for x in rows:
        if x["env"] == env and x["entry"] == n:
            return x["metrics"].get("perp_gross_usdt"), x["metrics"].get("perp_n_fills")
chk = {"window": a.token, "seed": seed, "minutes": a.minutes, "timing": timing,
       "shadow_log_hash": man.get("log_hash"), "A0_R3_log_hash": res3["A0"].market["log_hash"],
       "A0_equals_shadow": man.get("log_hash") == res3["A0"].market["log_hash"],
       "P0_perp": {e: perp_of(e, "P0") for e in ("R1", "R2", "R3", "R3sh1", "R3sh2")},
       "perp_late": {n: r.counters.get("perp_late", 0) for n, r in res3.items()},
       "perp_shadow_late": xb_sh.get("counters", {}).get("perp_late", 0),
       "sim_perp_equals_real": bool(len(sim_pp[0]) == len(real_pp[0]) and all(np.array_equal(x, y) for x, y in zip(sim_pp, real_pp))),
       "n_perp_real": int(len(real_pp[0])), "n_perp_sim": int(len(sim_pp[0])),
       "r3_wall_s": {n: row["wall_s"] for n, row, _ in r3}}
vals = list(chk["P0_perp"].values())
chk["P0_identical"] = all(v == vals[0] for v in vals)
(out / f"{a.token}.checks.json").write_text(json.dumps(chk, indent=1, default=str))
print(json.dumps({k: v for k, v in chk.items() if k not in ("r3_wall_s", "perp_late")}, indent=1, default=str))
