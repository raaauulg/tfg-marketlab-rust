"""Search for filter programs with a complete trial registry.

    python -m t3d.search BASE RUN [--folds 5] [--seed 0] [--batches 60] [--batch 100] [--lam 0.25]
                                  [--stage all|enum|gp] [--only fold0,...,all] [--fit edge|lcb]

For each fold (5 blocks of contiguous days, purge of 1 window and embargo of 1 day after the block) and for the "all"
job (all development windows):
  1. exhaustive enumeration of the 1-predicate rules;
  2. typed genetic programming with a MAP-Elites archive (cells = accepted per window x complexity), mutation and
     subtree crossover.
Every distinct rule (canonical form) is evaluated once per job and logged with its PnL per window (97) and its number
of accepted events per window: this is the trials x windows matrix of the CSCV. The fitness uses ONLY the training
windows; test PnL is recorded but decides nothing.

Input: development cache (`build_matrix`). Output: `runs/RUN/BASE/<job>/{pnl.npy,cnt.npy,meta.jsonl,job.json}` and
`runs/RUN/BASE/report.json`. `--fit edge` (default) is the shrunk mean net PnL per executed trade minus 0.25 * C;
`--fit lcb` is the lower confidence bound of the per-window mean.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import time
from pathlib import Path

import numpy as np

from .evaluate import EventSet, fitness, fitness_edge, summary
from .features import ALL
from .rules import Grid, canonical, complexity, evaluate, to_json, MAX_ATOMS

ROOT = Path(__file__).resolve().parents[1]
MLFILTER_ROOT = Path(os.environ.get("MLFILTER_ROOT", Path(__file__).resolve().parents[2]))
CACHE = MLFILTER_ROOT / "track3-discovery" / "cache"      # derived from market data; git-ignored, not redistributed
RUNS = ROOT / "runs"
ACC_EDGES = (0.5, 2, 5, 15, 50, 150, 500)        # accepted per window (training) -> 8 cells
MAX_C = 2 * MAX_ATOMS - 1


# ---- data ---------------------------------------------------------------------------------------------------
FEES_RT = {"vip9": 4.6, "retail": 20.0, "lp_rebate": 4.6, "zero": 0.0}   # taker round trip (bp) per fee table


def patch_labels(z) -> dict:
    """Execution labels with conservative imputation of "unpriceable" trades: if the exit exists (finite hold) but the
    gross is NaN because the 0.1 BTC order does not fit in the 20 visible levels, gross = 0 is imputed (net = minus
    the round-trip fee). Previously they counted as net 0 (implicit gross +4.6 bp) and the search learned to select
    exactly those events (design doc I11). The full-book replay confirms that their true gross is about that of the
    priceable trades, so 0 is conservative."""
    d = {k: z[k] for k in z.files}
    hold = d["hold_s"].astype(float)
    gross = d["gross_bp"].astype(float)
    bad = np.isnan(gross) & np.isfinite(hold)
    d["n_unpriced"] = int(bad.sum())
    gross = np.where(bad, 0.0, gross)
    d["gross_bp"] = gross
    for fee, rt in FEES_RT.items():
        k = f"net_{fee}"
        if k in d:
            d[k] = np.where(bad, -rt, d[k].astype(float))
    return d


def load_cache(base: str):
    """Load the development cache of `base` -> (feature matrix X, EventSet, patched label dict)."""
    z0 = np.load(CACHE / f"{base}.npz", allow_pickle=False)
    assert tuple(z0["features"]) == ALL
    z = patch_labels(z0)
    X = z["X"]
    windows = [str(w) for w in z["windows"]]
    days = [str(d) for d in z["days"]]
    es = EventSet(z["win"], z["t_ns"], z["hold_s"], z["net_vip9"], z["gross_bp"], windows, days)
    return X, es, z


def window_folds(windows: list, days: list, n_folds: int = 5, embargo_days: int = 1, purge_windows: int = 1):
    """Purged blocked CV folds at window level: contiguous blocks of days as the test set; training = the rest minus
    `purge_windows` windows before the block (label overlap) and `embargo_days` days after it.
    Returns a list of (train window indices, test window indices)."""
    ud = sorted(set(days))
    blocks = np.array_split(np.array(ud), n_folds)
    W = np.arange(len(windows))
    out = []
    for blk in blocks:
        blk = set(blk.tolist())
        test = np.array([d in blk for d in days])
        idx = np.flatnonzero(test)
        lo, hi = idx.min(), idx.max()
        drop = test.copy()
        for k in range(1, purge_windows + 1):
            if lo - k >= 0:
                drop[lo - k] = True
        last_day = max(blk)
        emb_days = {d for d in ud if d > last_day}
        emb_days = sorted(emb_days)[:embargo_days]
        for i in W:
            if days[i] in emb_days:
                drop[i] = True
        train = ~drop
        out.append((np.flatnonzero(train), idx))
    return out


# ---- trial registry -------------------------------------------------------------------------------------
class TrialLog:
    """Registry of every distinct rule evaluated in a job: PnL per window, accepted per window and metadata."""

    def __init__(self, n_win: int):
        self.n_win = n_win
        self.index: dict = {}
        self.pnl: list = []
        self.cnt: list = []
        self.meta: list = []

    def has(self, key: str) -> bool:
        return key in self.index

    def add(self, key: str, rule, pnl: np.ndarray, cnt: np.ndarray, stage: str, gen: int) -> int:
        i = len(self.pnl)
        self.index[key] = i
        self.pnl.append(pnl.astype(np.float32))
        self.cnt.append(cnt.astype(np.int32))
        self.meta.append({"i": i, "rule": key, "json": to_json(rule), "C": complexity(rule), "stage": stage, "gen": gen})
        return i

    def save(self, out: Path):
        out.mkdir(parents=True, exist_ok=True)
        np.save(out / "pnl.npy", np.array(self.pnl, np.float32).reshape(-1, self.n_win))
        np.save(out / "cnt.npy", np.array(self.cnt, np.int32).reshape(-1, self.n_win))
        with open(out / "meta.jsonl", "w") as f:
            for m in self.meta:
                f.write(json.dumps(m) + "\n")


# ---- search ------------------------------------------------------------------------------------------------
class Searcher:
    """Enumeration + MAP-Elites search over the rule grammar for one training split, logging every trial."""

    def __init__(self, X, es: EventSet, grid: Grid, train: np.ndarray, log: TrialLog, lam: float, seed: int,
                 fit: str = "edge"):
        self.X, self.es, self.grid, self.log, self.lam, self.fit = X, es, grid, log, lam, fit
        self.train = np.zeros(es.n_win, bool)
        self.train[train] = True
        tw = self.train[es.win] & es.traded            # mean net PnL per EXECUTED trade in training
        self.mu0 = float(es.net[tw].mean()) if tw.any() else 0.0
        self.rng = random.Random(seed)
        self.n_eval = 0
        self.fit_cache: dict = {}

    def eval_rule(self, rule, stage: str, gen: int) -> tuple:
        key = canonical(rule)
        if key in self.fit_cache:
            return self.fit_cache[key]
        if self.log.has(key):
            i = self.log.index[key]
            pnl, cnt = self.log.pnl[i].astype(np.float64), self.log.cnt[i]
        else:
            mask = evaluate(rule, self.X)
            pnl, cnt = self.es.pnl(mask)
            self.n_eval += 1
            self.log.add(key, rule, pnl, cnt, stage, gen)
        if self.fit == "edge":
            f = fitness_edge(pnl, cnt, self.train, complexity(rule), self.mu0, self.lam)
        else:
            f = fitness(pnl, self.train, complexity(rule), self.lam)
        acc = float(cnt[self.train].mean())
        res = (f, acc, key)
        self.fit_cache[key] = res
        return res

    # MAP-Elites cells
    @staticmethod
    def cell(acc: float, C: int) -> tuple:
        b = int(np.searchsorted(np.array(ACC_EDGES), acc, side="right"))
        return (b, min(C, MAX_C))

    def enumerate_atoms(self) -> dict:
        arch = {}
        for a in self.grid.all_atoms():
            f, acc, key = self.eval_rule(a, "enum", 0)
            self._insert(arch, a, f, acc)
        return arch

    def _insert(self, arch: dict, rule, f: float, acc: float) -> bool:
        c = self.cell(acc, complexity(rule))
        cur = arch.get(c)
        if cur is None or f > cur[0]:
            arch[c] = (f, rule, acc)
            return True
        return False

    def map_elites(self, arch: dict, batches: int, batch: int, n_init: int = 200, patience: int = 15) -> dict:
        rng = self.rng
        for _ in range(n_init):
            r = self.grid.random_rule(rng)
            f, acc, _ = self.eval_rule(r, "gp", 0)
            self._insert(arch, r, f, acc)
        stale = 0
        for g in range(1, batches + 1):
            keys = list(arch)
            improved = False
            for _ in range(batch):
                p1 = arch[rng.choice(keys)][1]
                if rng.random() < 0.3:
                    p2 = arch[rng.choice(keys)][1]
                    child = self.grid.crossover(p1, p2, rng)
                    if rng.random() < 0.5:
                        child = self.grid.mutate(child, rng)
                else:
                    child = self.grid.mutate(p1, rng)
                f, acc, _ = self.eval_rule(child, "gp", g)
                improved |= self._insert(arch, child, f, acc)
            stale = 0 if improved else stale + 1          # patience counted over archive insertions (any cell)
            if stale >= patience:
                break
        return arch


def per_trade(pnl, cnt, mask) -> dict:
    """Net and gross PnL per executed trade (bp) over the windows in mask (gross = net + 4.6 bp round-trip fee)."""
    n = float(cnt[mask].sum())
    return {"n": int(n), "net_per_trade": float(pnl[mask].sum() / n) if n else float("nan"),
            "gross_per_trade": float(pnl[mask].sum() / n + 4.6) if n else float("nan")}


def run(base: str, run_name: str, n_folds: int = 5, seed: int = 0, batches: int = 60, batch: int = 100,
        lam: float = 0.25, stage: str = "all", folds_sel: str = "all", fit: str = "edge"):
    """Run the search for one base: every fold job plus the "all" job; save the registries and return the report."""
    X, es, z = load_cache(base)
    grid = Grid(X)
    folds = window_folds(es.windows, es.days, n_folds)
    jobs = [(f"fold{k}", tr, te) for k, (tr, te) in enumerate(folds)] + [("all", np.arange(es.n_win), np.array([], int))]
    if folds_sel != "all":
        want = set(folds_sel.split(","))
        jobs = [j for j in jobs if j[0] in want]
    out_root = RUNS / run_name / base
    out_root.mkdir(parents=True, exist_ok=True)
    report = {"base": base, "run": run_name, "seed": seed, "lam": lam, "fit": fit, "n_events": int(X.shape[0]),
              "n_features": len(grid.allowed), "n_atoms": sum(2 * len(grid.thr[j]) for j in grid.allowed), "jobs": []}
    for name, tr, te in jobs:
        t0 = time.time()
        log = TrialLog(es.n_win)
        S = Searcher(X, es, grid, tr, log, lam, seed + sum(map(ord, name)), fit)
        arch = S.enumerate_atoms() if stage in ("all", "enum") else {}
        if stage in ("all", "gp"):
            arch = S.map_elites(arch, batches, batch)
        test = np.zeros(es.n_win, bool)
        test[te] = True
        elites = []
        for c, (f, rule, acc) in sorted(arch.items()):
            i = log.index[canonical(rule)]
            pnl = log.pnl[i].astype(np.float64)
            e = {"cell": list(c), "fitness": f, "C": complexity(rule), "acc_train": acc, "rule": canonical(rule),
                 "json": to_json(rule), "train": summary(pnl, S.train), "trade_train": per_trade(pnl, log.cnt[i], S.train)}
            if te.size:
                e["test"] = summary(pnl, test)
                e["acc_test"] = float(log.cnt[i][test].mean())
                e["trade_test"] = per_trade(pnl, log.cnt[i], test)
            elites.append(e)
        best = max(elites, key=lambda e: e["fitness"]) if elites else None
        job = {"name": name, "mu0": S.mu0, "n_train": int(len(tr)), "n_test": int(len(te)), "n_trials": len(log.pnl),
               "n_evals": S.n_eval, "wall_s": round(time.time() - t0, 1), "best": best, "elites": elites,
               "test_windows": [es.windows[i] for i in te]}
        log.save(out_root / name)
        (out_root / name / "job.json").write_text(json.dumps(job, indent=1))
        report["jobs"].append({k: v for k, v in job.items() if k not in ("elites", "test_windows")})
        if best:
            tt = best["trade_train"]
            msg = (f"{base} {name}: {len(log.pnl)} trials, best fitness {best['fitness']:.2f} (train: net/window "
                   f"{best['train']['mean']:.1f} ± {best['train']['se']:.1f}, {best['acc_train']:.1f} acc/w, gross/trade {tt['gross_per_trade']:.2f} bp)")
            if "test" in best:
                t2 = best["trade_test"]
                msg += f" | test: net/window {best['test']['mean']:.1f} ± {best['test']['se']:.1f}, gross/trade {t2['gross_per_trade']:.2f} bp"
            print(msg + f" | {best['rule']}", flush=True)
    (out_root / "report.json").write_text(json.dumps(report, indent=1))
    return report


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Search filter programs for one base with a complete trial registry.")
    ap.add_argument("base", help="signal base: T3, T4 or T5")
    ap.add_argument("run", help="run name (output goes to runs/RUN/BASE)")
    ap.add_argument("--folds", type=int, default=5)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--batches", type=int, default=60)
    ap.add_argument("--batch", type=int, default=100)
    ap.add_argument("--lam", type=float, default=0.25)
    ap.add_argument("--stage", default="all", help="all | enum | gp")
    ap.add_argument("--only", default="all", help="fold0,fold1,...,all")
    ap.add_argument("--fit", default="edge", help="edge (shrunk mean net per trade) | lcb (lower bound of the per-window mean)")
    a = ap.parse_args()
    run(a.base, a.run, a.folds, a.seed, a.batches, a.batch, a.lam, a.stage, a.only, a.fit)
