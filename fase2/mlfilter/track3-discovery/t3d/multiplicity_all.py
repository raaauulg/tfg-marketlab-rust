"""Multiplicity of the whole search: gathers ALL logged trials (r1-r4, ra1_flawed, ra1_nanbias, ra2, including the
elite-rule x action menus), reduces them to distinct (canonical rule, action) pairs and re-scores them with the
corrected labels (search.patch_labels; VIP9) so that the PBO (CSCV) and the deflated Sharpe ratio of the selected
program are computed over the complete candidate set with a single yardstick.

    python -m t3d.multiplicity_all BASE [BASE ...]

Output: runs/final/multiplicity_all_<BASE>.json. Development data only (97-window cache, 21 Sep - 15 Oct).
"""
from __future__ import annotations

import glob
import json
import sys
import time

import numpy as np

from .actions_offline import MENU, ActionLabels
from .rules import canonical, evaluate, from_json
from .search import RUNS
from .search_actions import action_eventset
from .stats import cscv_pbo, deflated_sharpe

TRIAL_RUNS = ("r1", "r2", "r3", "r4", "ra1_flawed", "ra1_nanbias", "ra2")


def collect(base: str):
    """-> (number of logged trials per run, {(rule, action): rule json})."""
    logged, pairs, by_rule = {}, {}, {}
    for run in TRIAL_RUNS:
        n = 0
        for f in sorted(glob.glob(str(RUNS / run / base / "**" / "meta.jsonl"), recursive=True)):
            rel = f.split(f"/{run}/{base}/", 1)[1].split("/")
            act = rel[0] if run.startswith("ra") else "A0_mkt"
            for line in open(f):
                d = json.loads(line)
                n += 1
                pairs.setdefault((d["rule"], act), d["json"])
                by_rule.setdefault(d["rule"], d["json"])
        nm = 0
        for f in sorted(glob.glob(str(RUNS / run / base / "*" / "menu.json"))):
            act = f.split("/")[-2]
            for m in json.load(open(f)):
                nm += 1
                pairs.setdefault((m["rule"], act), None if m["rule"] == "ALL" else by_rule.get(m["rule"], "MISSING"))
        logged[run] = n
        if nm:
            logged[run + "_menu"] = nm
    return logged, pairs


def main(base: str):
    """Re-score all distinct (rule, action) pairs of `base` and write PBO/DSR of the selected program."""
    t0 = time.time()
    logged, pairs = collect(base)
    L = ActionLabels(base)
    X = L.X
    acts = sorted({a for _, a in pairs})
    ES = {a: action_eventset(L, MENU[a], "vip9")[0] for a in acts}
    keys = sorted(pairs)
    M = np.zeros((len(keys), L.es.n_win), np.float32)
    C = np.zeros((len(keys), L.es.n_win), np.float32)
    bad = 0
    for i, (r, a) in enumerate(keys):
        rj = pairs[(r, a)]
        try:
            mask = np.ones(len(X), bool) if rj is None else evaluate(from_json(rj), X)
        except Exception:
            bad += 1
            continue
        p, c = ES[a].pnl(mask)
        M[i], C[i] = p, c
        if i % 20000 == 0:
            print(f"{base} {i}/{len(keys)} {time.time() - t0:.0f}s", flush=True)
    final = json.loads((RUNS.parent / "configs" / "FINAL.json").read_text())
    name, e = next((k, v) for k, v in final["entries"].items() if v["base"] == base)
    key = (canonical(from_json(e["rule"])), e["action_name"])
    j = keys.index(key)
    x = M[j].astype(np.float64)
    Md, Cd = M.astype(np.float64), C.astype(np.float64)
    mu0 = float(np.nan_to_num(L.es.net).mean())
    out = {"base": base, "entry": name, "selected": list(key), "logged_by_run": logged,
           "n_logged": int(sum(logged.values())), "n_distinct_pairs": len(keys),
           "n_distinct_rules": len({r for r, _ in keys}), "n_unscorable": bad, "actions": acts,
           "selected_mean_vip9": float(x.mean()), "selected_rank_mean": int((Md.mean(1) > x.mean()).sum()) + 1,
           "pbo_edge": cscv_pbo(Md, S=16, criterion="edge", C=Cd, mu0=mu0, k=100.0),
           "pbo_mean": cscv_pbo(Md, S=16, criterion="mean"),
           "dsr": deflated_sharpe(x, Md, n_trials=len(keys)),
           "wall_s": round(time.time() - t0, 1)}
    (RUNS / "final" / f"multiplicity_all_{base}.json").write_text(json.dumps(out, indent=1, default=float))
    print(json.dumps(out, indent=1, default=float), flush=True)


if __name__ == "__main__":
    for b in sys.argv[1:]:
        main(b)
