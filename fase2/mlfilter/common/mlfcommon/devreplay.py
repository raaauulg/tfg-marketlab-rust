"""Quick replay of filters on development windows (R1 and R2 on the real tape; same code path as the official
evaluation), with study-1 metrics.

    python -m mlfcommon.devreplay ENTRIES.json [--windows pilot|calibration|all|TOKEN,TOKEN] [--envs R2,R1]
                                  [--out runs/dev/<name>] [--minutes N]

ENTRIES.json = {"entry name": {"base": "T5", "filter": {...filter spec...}, "size_max": 1.0}, ...}
A relative `module` / artifact `path` in a filter spec is resolved against the directory of ENTRIES.json (see
examples/). Needs the development dataset's market tapes (not redistributed); see fase2/mlfilter/README.md.
The unfiltered bases T3/T4/T5 are added as references (MLF with accept_all is identical to them). Output: one
jsonl per window plus summary.csv / summary.md (mean net bp per window at every fee, day-bootstrap 95 % CI).
Evaluation windows (>= 16 Oct) are refused.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np

from xover.campaign import jobs as XJ
from xover.campaign import study as XS
from xover.tape.tape import MarketTape

from . import wrapper  # noqa: F401
from .dataset import base_specs, dev_windows, guard, truncate
from .events import BASES

ROOT = Path(__file__).resolve().parents[1]


def resolve_paths(obj, base_dir: Path):
    """Copy of an entries dict with relative `module` / `path` strings made absolute under `base_dir`."""
    if isinstance(obj, dict):
        return {k: (str(base_dir / v) if k in ("module", "path") and isinstance(v, str) and not Path(v).is_absolute()
                    else resolve_paths(v, base_dir)) for k, v in obj.items()}
    return obj


def mlf_spec(entry: dict, specs: dict) -> dict:
    """SDK strategy spec of the `MLF` wrapper for one entry {"base", "filter", "size_max"?, "tag"?}; `specs` are
    the frozen base specs (dataset.base_specs)."""
    b = entry["base"]
    return {"name": "MLF", "params": {"base": b, "base_params": specs[b]["params"], "filter": entry["filter"],
                                      "size_max": float(entry.get("size_max", 1.0)), "tag": entry.get("tag", "")}}


def entries_specs(entries: dict, refs: bool = True) -> dict:
    specs = base_specs()
    out = {k: mlf_spec(v, specs) for k, v in entries.items()}
    if refs:
        for b in BASES:
            out.setdefault(b, specs[b])
    return out


def replay_dev(entries: dict, tokens: list, envs=("R1", "R2"), out: Path | None = None, minutes: int | None = None,
               refs: bool = True) -> list:
    """Replay the entries on development windows `tokens` in each env of `envs` (R1/R2, real tape); returns one row
    per (env, entry, window) with study-1 metrics and the filter's counters; writes jsonl per window to `out`."""
    st = XS.load()
    seeds = {w["token"]: w["seed"] for w in dev_windows(st)}
    sp = entries_specs(entries, refs)
    rows = []
    for tok in tokens:
        guard(tok)
        tp = MarketTape.load(XS.TAPES / f"{tok}.npz")
        if minutes:
            tp = truncate(tp, minutes * 60)
        t0 = time.time()
        from .official import _replay
        rr = _replay(st, tp, tok, seeds[tok], list(envs), sp)
        for r in rr:
            r.pop("fills", None)
        for r in rr:
            r["wall_s"] = time.time() - t0
        rows += rr
        if out:
            out.mkdir(parents=True, exist_ok=True)
            (out / f"{tok}.jsonl").write_text("".join(json.dumps(r, default=str) + "\n" for r in rr))
    return rows


def summarize(rows: list, B: int = 2000, seed: int = 20261111):
    """Per (entry, env, fee): mean net bp per window with a day-block bootstrap 95 % CI (B resamples), as a DataFrame."""
    import pandas as pd
    fees = list(XS.fees(XS.load(frozen=None)))
    recs = []
    for r in rows:
        for f in fees:
            recs.append({"entry": r["entry"], "env": r["env"], "window": r["window"], "day": r["window"][:8], "fee": f,
                         "net_bp": r["metrics"][f"net_bp[{f}]"], "n_fills": r["metrics"].get("n_fills"),
                         "accept_rate": (r.get("filter") or {}).get("accept_rate", np.nan),
                         "passive_fill": (r.get("filter") or {}).get("passive_entry_fill", np.nan)})
    df = pd.DataFrame(recs)
    out = []
    rng = np.random.default_rng(seed)
    for (e, env, f), g in df.groupby(["entry", "env", "fee"]):
        days = g["day"].to_numpy()
        v = g["net_bp"].to_numpy(float)
        ud = np.unique(days)
        idx = [np.flatnonzero(days == d) for d in ud]
        bs = [v[np.concatenate([idx[j] for j in rng.integers(0, len(ud), len(ud))])].mean() for _ in range(B)]
        out.append({"entry": e, "env": env, "fee": f, "windows": len(v), "mean_net_bp": v.mean(),
                    "ci95_lo": np.percentile(bs, 2.5), "ci95_hi": np.percentile(bs, 97.5),
                    "mean_fills": g["n_fills"].mean(), "accept_rate": g["accept_rate"].mean(),
                    "passive_fill": g["passive_fill"].mean()})
    return pd.DataFrame(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("entries")
    ap.add_argument("--windows", default="pilot")
    ap.add_argument("--envs", default="R1,R2")
    ap.add_argument("--out", default=None)
    ap.add_argument("--minutes", type=int, default=None)
    ap.add_argument("--no-refs", action="store_true")
    a = ap.parse_args()
    ents = resolve_paths(json.loads(Path(a.entries).read_text()), Path(a.entries).resolve().parent)
    ws = dev_windows()
    if a.windows in ("pilot", "calibration"):
        toks = [w["token"] for w in ws if w["period"] == a.windows]
    elif a.windows == "all":
        toks = [w["token"] for w in ws]
    else:
        toks = a.windows.split(",")
    out = Path(a.out) if a.out else Path("runs/dev") / Path(a.entries).stem
    rows = replay_dev(ents, toks, a.envs.split(","), out, a.minutes, refs=not a.no_refs)
    s = summarize(rows)
    s.to_csv(out / "summary.csv", index=False)
    piv = s[s["fee"] == "vip9"].pivot(index="entry", columns="env", values="mean_net_bp")
    (out / "summary.md").write_text(piv.to_markdown() if hasattr(piv, "to_markdown") else piv.to_string())
    print(s[s["fee"].isin(["vip9", "zero"])].to_string(index=False))


if __name__ == "__main__":
    main()
