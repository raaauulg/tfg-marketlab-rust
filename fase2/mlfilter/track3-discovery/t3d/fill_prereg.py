"""Fill the placeholders of a PREREG.md template (expected in the track root) with the numbers of
`runs/final/summary.json` (from `finalize`), the sha256 of the frozen files and the confirmation replays
(`runs/confirm_R2*`, 97 development windows). Prints the values and rewrites PREREG.md in place.

    python -m t3d.fill_prereg

The published, already-filled preregistration lives in `docs/fase2/mlfilter/track3-discovery/PREREG.md`; this script
documents how its numbers were produced.
"""
from __future__ import annotations

import glob
import hashlib
import json
from pathlib import Path

import numpy as np

from .stats import day_bootstrap

ROOT = Path(__file__).resolve().parents[1]


def sha(p) -> str:
    """sha256 hex digest of a file."""
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def replay_totals(base: str, entry: str, action: str) -> dict:
    """Day-bootstrap summaries of the confirmation replays of one (base, entry, action) over all windows."""
    rows = []
    for d in ("confirm_R2", "confirm_R2_T5"):
        for f in sorted(glob.glob(str(ROOT / "runs" / d / "*.jsonl"))):
            rows += [r for r in (json.loads(l) for l in open(f)) if r["entry"] == f"{base}|{entry}|{action}"]
    if not rows:
        return {}
    days = [r["window"][:8] for r in rows]
    out = {"n": len(rows)}
    for fee in ("vip9", "zero", "lp_rebate"):
        x = np.array([r["metrics"][f"net_bp[{fee}]"] for r in rows], float)
        b = day_bootstrap(x, days, B=4000)
        out[fee] = b
    out["accepted"] = float(np.mean([r["filter"]["accepted"] for r in rows]))
    out["pfill"] = float(np.nanmean([r["filter"].get("passive_entry_fill", np.nan) for r in rows]))
    return out


def main():
    summ = json.load(open(ROOT / "runs" / "final" / "summary.json"))
    final = json.load(open(ROOT / "configs" / "FINAL.json"))
    s = (ROOT / "PREREG.md").read_text()
    rep = {"SHA_MOD": sha(ROOT / "t3d" / "filter_rule.py"), "SHA_FEAT": sha(ROOT / "t3d" / "features.py"),
           "SHA_RULES": sha(ROOT / "t3d" / "rules.py"), "SHA_OFFICIAL": sha(ROOT / "official.json")}
    n_sel = 0
    for key, b in (("t3_T3", "T3"), ("t3_T4", "T4"), ("t3_T5", "T5")):
        r = summ[key]
        rep[f"SHA_{b}"] = r["artifact_sha256"]
        rep[f"N_{b}"] = f"{r['n_trials_distinct']:,}".replace(",", " ")
        n_sel += r["n_trials_distinct"]
        rep[f"PBO_{b}"] = f"{r['pbo_edge']['pbo']:.3f}"
        rep[f"PBOM_{b}"] = f"{r['pbo_mean']['pbo']:.3f}"
        d = r["dsr"]
        rep[f"DSR_{b}"] = f"{d['dsr_all']:.3f} / {d['dsr_clusters']:.3f} / {d['dsr_pr']:.3f} (SR {d['sr']:.2f}; N {d['N_all']} / {d['N_clusters']} / {d['N_pr']})"
        t = replay_totals(b, key, final["entries"][key]["action_name"])
        if t:
            rep[f"REP_{b}"] = f"{t['vip9']['mean']:+.1f} [{t['vip9']['lo']:+.1f}; {t['vip9']['hi']:+.1f}] (n = {t['n']})"
            rep[f"REPZ_{b}"] = f"{t['zero']['mean']:+.1f}"
            rep[f"REPL_{b}"] = f"{t['lp_rebate']['mean']:+.1f}"
        else:
            rep[f"REP_{b}"] = rep[f"REPZ_{b}"] = rep[f"REPL_{b}"] = "pending"
    rep["N_TRIALS_SEL"] = f"{n_sel:,}".replace(",", " ")
    # total number of trials logged across all runs (including discarded ones)
    tot = 0
    for f in glob.glob(str(ROOT / "runs" / "r*" / "**" / "meta.jsonl"), recursive=True):
        tot += sum(1 for _ in open(f))
    rep["N_TRIALS_TOTAL"] = f"{tot:,}".replace(",", " ")
    for k, v in rep.items():
        s = s.replace(k, str(v))
    (ROOT / "PREREG.md").write_text(s)
    for k, v in rep.items():
        print(f"{k}: {v}")


if __name__ == "__main__":
    main()
