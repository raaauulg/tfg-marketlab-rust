"""Replay campaign in R2 (development windows) of rule x action programs with the MLF v2 wrapper.

    python -m t3d.replay_actions CONFIG.json OUT_DIR --windows TOKEN,TOKEN|calibration|pilot|all [--env R2]

CONFIG = {"rules": {"T3": {"<name>": <rules.to_json>, "ALL": null, ...}, ...},
          "actions": {"A0": null, "A1": {"entry": "passive", "entry_ttl_s": 1.0, ...}, ...},
          "features_keep": [...]}
Each entry is (base, rule, action); all run in a single pass per window (shared pipeline), through exactly the same
path as `mlfcommon.devreplay` and the official evaluation. Saved per window:
  * `<token>.jsonl`: one row per entry with the study-1 metrics (all fee tables) and the wrapper summary (events,
    accepted, passive-entry fill rate, conversions);
  * `<token>.events.npz`: per entry, the accepted events with a subset of features and their realized outcome
    (gross, net per fee table, maker indicator per leg, fill) for hypotheses M7-M10.
Also writes `entries.json` and `features_keep.json`. Any non-development window is rejected. Requires the market
tapes of the xover study (not redistributed); existing windows in OUT_DIR are skipped (resumable).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import time
from pathlib import Path

import numpy as np

from xover.campaign import jobs as XJ
from xover.campaign import study as XS
from xover.features import FeaturePipeline
from xover.sdk import StrategyHost, make_strategy
from xover.tape.tape import MarketTape
from mlfcommon import dataset as D
from mlfcommon import wrapper  # noqa: F401  (registra MLF)

from .features import ALL
from .rules import atom, to_json

ROOT = Path(__file__).resolve().parents[1]
MOD = ROOT / "t3d" / "filter_rule.py"
DEFAULT_KEEP = ["spread", "vol", "rv30", "vol_ratio", "q_cons_rel", "q_same_rel", "depth_cons", "depth_same",
                "imb_streak", "ofi_streak", "last_s", "last_dir_s", "d_imb1", "d_imb5", "d_ofi_z1", "d_ti1", "d_ti5",
                "d_gap03", "d_sig", "basis_bp", "lots30", "spread_frac1", "sig", "micro_bp"]


def sha(p) -> str:
    """sha256 hex digest of a file."""
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def build_entries(cfg: dict, art_dir: Path, specs: dict) -> dict:
    """Write one rule artifact per (base, rule, action) and return the MLF strategy specs keyed "base|rule|action"."""
    art_dir = art_dir.resolve()
    art_dir.mkdir(parents=True, exist_ok=True)
    msha = sha(MOD)
    out = {}
    for base, rules in cfg["rules"].items():
        for rname, rj in rules.items():
            rj = rj if rj is not None else to_json(atom(ALL.index("spread"), ">", 0.0))      # ALL: always true
            for aname, action in cfg["actions"].items():
                art = {"base": base, "rule": rj, "features": list(ALL), "size": 1.0, "version": 1}
                if action:
                    art["action"] = action
                ap = art_dir / f"{base}_{rname}_{aname}.json"
                ap.write_text(json.dumps(art, sort_keys=True))
                flt = {"module": str(MOD), "sha256": msha, "class": "RuleFilter", "params": {"probe": True},
                       "artifacts": {"rule": {"path": str(ap), "sha256": sha(ap)}}}
                out[f"{base}|{rname}|{aname}"] = {"name": "MLF", "params": {
                    "base": base, "base_params": specs[base]["params"], "filter": flt, "size_max": 1.0}}
    return out


def run_window(st, tok: str, seed: int, env: str, entries: dict, keep_idx: list, out: Path):
    """Replay one window with all entries in a shared pass; write `<tok>.jsonl` and `<tok>.events.npz`."""
    fees = XS.fees(st)
    tp = MarketTape.load(XS.TAPES / f"{tok}.npz")
    mid = tp.mid()
    mkt_vol = float(tp.tr_q.sum())
    pl = float(tp.pp_p[-1]) if len(tp.pp_p) else None
    e = XS.replay_env(st, env, tp, seed)
    pipe = FeaturePipeline()
    names = list(entries)
    hosts = [StrategyHost(make_strategy(entries[n]), pipeline=pipe) for n in names]
    t0 = time.time()
    res = e.run_many(hosts)
    dt = time.time() - t0
    rows, evs = [], {}
    for n, r, h in zip(names, res, hosts):
        m = XJ._metrics(r, mid, fees, mkt_vol, pl)
        s = h.strategy
        rows.append({"env": env, "entry": n, "window": tok, "seed": seed, "metrics": m, "counters": r.counters,
                     "filter": s.summary, "pass_s": dt})
        f = s.filter
        dec = [(eid, t, side, v, ok) for (eid, t, side, v, ok) in f.probe if ok]
        outs = {o.event_id: o for o in f.outcomes}
        n_acc = len(dec)
        X = np.full((n_acc, len(keep_idx)), np.nan, np.float32)
        meta = np.zeros((n_acc, 3), np.int64)             # eid, t_ns, side
        lab = np.full((n_acc, 8), np.nan, np.float32)      # filled, gross, net_vip9, net_lp, net_zero, maker_in, maker_out, hold_s
        for i, (eid, t, side, v, ok) in enumerate(dec):
            X[i] = v[keep_idx]
            meta[i] = (eid, t, side)
            o = outs.get(eid)
            if o is None:
                lab[i, 0] = 0.0
            else:
                lab[i] = (1.0, o.gross_bp, o.net_bp["vip9"], o.net_bp["lp_rebate"], o.net_bp["zero"],
                          getattr(o, "maker_entry", math.nan), getattr(o, "maker_exit", math.nan),
                          (o.t_exit_ns - o.t_entry_ns) / 1e9)
        evs[n + "|X"] = X
        evs[n + "|meta"] = meta
        evs[n + "|lab"] = lab
        evs[n + "|n_events"] = np.array([len(f.probe)])
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{tok}.jsonl").write_text("".join(json.dumps(r, default=str) + "\n" for r in rows))
    np.savez_compressed(out / f"{tok}.events.npz", **evs)
    return rows, dt


def main():
    ap = argparse.ArgumentParser(description="Replay rule x action programs on development windows (see module docstring).")
    ap.add_argument("config", help="campaign configuration JSON (rules, actions, optional features_keep)")
    ap.add_argument("out", help="output directory")
    ap.add_argument("--windows", default="calibration", help="comma-separated window tokens, or calibration|pilot|all")
    ap.add_argument("--env", default="R2", help="replay environment (R1/R2)")
    a = ap.parse_args()
    cfg = json.loads(Path(a.config).read_text())
    st = XS.load()
    specs = D.base_specs(st)
    ws = D.dev_windows(st)
    if a.windows in ("pilot", "calibration"):
        toks = [w["token"] for w in ws if w["period"] == a.windows]
    elif a.windows == "all":
        toks = [w["token"] for w in ws]
    else:
        toks = a.windows.split(",")
    seeds = {w["token"]: w["seed"] for w in ws}
    for t in toks:
        D.guard(t)
    out = Path(a.out)
    entries = build_entries(cfg, out / "artifacts", specs)
    keep = cfg.get("features_keep", DEFAULT_KEEP)
    keep_idx = [ALL.index(f) for f in keep]
    (out / "entries.json").write_text(json.dumps(entries, indent=1))
    (out / "features_keep.json").write_text(json.dumps(keep))
    for tok in toks:
        if (out / f"{tok}.jsonl").exists():
            continue
        rows, dt = run_window(st, tok, seeds[tok], a.env, entries, keep_idx, out)
        print(json.dumps({"window": tok, "entries": len(rows), "wall_s": round(dt, 1)}), flush=True)


if __name__ == "__main__":
    main()
