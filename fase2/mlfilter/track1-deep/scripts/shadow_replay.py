"""Replay filter entries on the development R3-shadow tapes (R2 rules on the shadow = R3sh2), same code path as
mlfcommon.official._replay, plus the real-tape R1/R2 replays of the same windows for a paired comparison.

  python scripts/shadow_replay.py ENTRIES.json [--out runs/dev/<name>] [--envs R2] [--minutes N]

Only windows with a shadow tape in runs/shadow/tapes/ (development windows) are used. Writes one jsonl per window
(entries x {R1, R2, R3sh1, R3sh2}) and summary.csv (mean net bp per window at every fee with day-bootstrap CI).
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from xover.campaign import jobs as XJ
from xover.campaign import study as XS
from xover.tape.tape import MarketTape

from mlfcommon import wrapper  # noqa: F401
from mlfcommon.dataset import dev_windows, guard, truncate
from mlfcommon.devreplay import entries_specs, summarize

ROOT = Path(__file__).resolve().parents[1]
SH = ROOT / "runs" / "shadow" / "tapes"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("entries")
    ap.add_argument("--out", default=None)
    ap.add_argument("--envs", default="R1,R2")
    ap.add_argument("--minutes", type=int, default=None)
    ap.add_argument("--no-real", action="store_true")
    a = ap.parse_args()
    ents = json.loads(Path(a.entries).read_text())
    out = Path(a.out) if a.out else ROOT / "runs" / "dev" / (Path(a.entries).stem + "_shadow")
    out.mkdir(parents=True, exist_ok=True)
    st = XS.load()
    seeds = {w["token"]: w["seed"] for w in dev_windows(st)}
    specs = entries_specs(ents, refs=True)
    envs = a.envs.split(",")
    rows = []
    for tp_path in sorted(SH.glob("*.npz")):
        tok = tp_path.stem
        guard(tok)
        t0 = time.time()
        sh = MarketTape.load(tp_path)
        if a.minutes:
            sh = truncate(sh, a.minutes * 60)
        rr, _ = XJ.replay_tape(st, sh, tok, seeds[tok], envs, specs)
        for r in rr:
            r["env"] = {"R1": "R3sh1", "R2": "R3sh2"}.get(r["env"], r["env"] + "sh")
        if not a.no_real:
            real = MarketTape.load(XS.TAPES / f"{tok}.npz")
            if a.minutes:
                real = truncate(real, a.minutes * 60)
            rr2, _ = XJ.replay_tape(st, real, tok, seeds[tok], envs, specs)
            rr += rr2
        for r in rr:
            r["wall_s"] = time.time() - t0
        rows += rr
        (out / f"{tok}.jsonl").write_text("".join(json.dumps(r, default=str) + "\n" for r in rr))
        print(json.dumps({"window": tok, "rows": len(rr), "wall_s": round(time.time() - t0, 1)}), flush=True)
    s = summarize(rows)
    s.to_csv(out / "summary.csv", index=False)
    piv = s[s["fee"] == "vip9"].pivot(index="entry", columns="env", values="mean_net_bp")
    (out / "summary.md").write_text(piv.round(2).to_markdown())
    print(s[s["fee"].isin(["vip9", "zero"])].round(2).to_string(index=False))


if __name__ == "__main__":
    main()
