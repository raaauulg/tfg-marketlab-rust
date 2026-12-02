"""Freezing of the final programs: writes the JSON artifacts (rule + action) with their sha256, `official.json`
(harness contract, HARNESS.md section 6) and a summary with the multiplicity numbers of each program for the PREREG.

    python -m t3d.finalize FINAL.json

FINAL.json = {"entries": {"t3_T3": {"base": "T3", "rule": <rules.to_json>, "action": <dict|null>,
                                     "from_run": "r3", "from_action_run": "ra1"}, ...}}
Outputs: artifacts/<entry>.json, official.json, runs/final/summary.json (development PnL per window, PBO, DSR).
Note: re-running overwrites the hash-pinned `artifacts/*` and `official.json`; those are frozen records and must not
be regenerated.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np

from .actions_offline import ActionLabels
from .features import ALL
from .rules import canonical, evaluate, from_json, pretty
from .search import RUNS
from .search_actions import action_eventset
from .stats import cscv_pbo, day_bootstrap, deflated_sharpe

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
MOD = ROOT / "t3d" / "filter_rule.py"


def sha(p) -> str:
    """sha256 hex digest of a file."""
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def trial_matrix(base: str, runs: list) -> tuple:
    """Concatenate the trial registries (all given runs/folds/actions) of a base: (PnL matrix, accepted-count matrix, trial names)."""
    Ms, Cs, names = [], [], []
    for run in runs:
        for d in sorted((RUNS / run / base).rglob("pnl.npy")):
            Ms.append(np.load(d))
            Cs.append(np.load(d.parent / "cnt.npy"))
            names += [f"{run}/{d.parent.relative_to(RUNS / run / base)}:{json.loads(l)['rule']}" for l in open(d.parent / "meta.jsonl")]
    return np.concatenate(Ms).astype(np.float64), np.concatenate(Cs).astype(np.float64), names


def main(final: Path):
    cfg = json.loads(final.read_text())
    ART.mkdir(exist_ok=True)
    official = {"python": sys.executable, "entries": {}}
    summ = {}
    for name, e in cfg["entries"].items():
        base, rj, action = e["base"], e["rule"], e.get("action")
        art = {"base": base, "rule": rj, "features": list(ALL), "size": float(e.get("size", 1.0)), "version": 1}
        if action:
            art["action"] = action
        ap = ART / f"{name}.json"
        ap.write_text(json.dumps(art, sort_keys=True, indent=1))
        flt = {"module": str(MOD), "sha256": sha(MOD), "class": "RuleFilter", "params": {},
               "artifacts": {"rule": {"path": str(ap), "sha256": sha(ap)}}}
        official["entries"][name] = {"base": base, "filter": flt, "size_max": float(e.get("size", 1.0))}
        # development numbers of the program
        L = ActionLabels(base)
        rule = from_json(rj)
        mask = evaluate(rule, L.X)
        res = {"base": base, "rule": canonical(rule), "pretty": pretty(rule), "action": action, "artifact_sha256": sha(ap)}
        for fee in ("vip9", "lp_rebate", "zero"):
            es, traded, net, gross, mi, mo = action_eventset(L, action, fee)
            pnl, cnt = es.pnl(mask)
            b = day_bootstrap(pnl, es.days)
            res[f"dev_{fee}"] = {"mean": b["mean"], "ci": [b["lo"], b["hi"]], "p_le0": b["p_le0"],
                                 "acc_per_win": float(cnt.mean()), "n_traded": int((mask & traded).sum()),
                                 "p_fill": float((mask & traded).sum() / max(1, mask.sum())),
                                 "gross_per_trade": float(np.nanmean(gross[mask & traded])) if (mask & traded).any() else None}
            if fee == "vip9":
                x = pnl.astype(float)
        M, C, names = trial_matrix(base, e.get("trial_runs", [e.get("from_run", "r3")] + ([e["from_action_run"]] if e.get("from_action_run") else [])))
        res["n_trials_logged"] = int(M.shape[0])
        res["n_trials_distinct"] = len(set(n.split(":", 1)[1] for n in names))
        res["pbo_edge"] = cscv_pbo(M, S=16, criterion="edge", C=C, mu0=float(np.nan_to_num(L.es.net).mean()), k=100.0)
        res["pbo_mean"] = cscv_pbo(M, S=16, criterion="mean")
        res["dsr"] = deflated_sharpe(x, M, n_trials=res["n_trials_distinct"])
        summ[name] = res
        print(json.dumps({k: v for k, v in res.items() if k not in ("pretty",)}, indent=1, default=float)[:1500])
    (ROOT / "official.json").write_text(json.dumps(official, indent=1))
    (RUNS / "final").mkdir(exist_ok=True)
    (RUNS / "final" / "summary.json").write_text(json.dumps(summ, indent=1, default=float))
    print("official.json sha256", sha(ROOT / "official.json"))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
