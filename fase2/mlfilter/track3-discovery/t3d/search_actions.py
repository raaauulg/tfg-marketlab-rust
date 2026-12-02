"""Offline search of (rule, action) programs with the harness v2 labels.

    python -m t3d.search_actions BASE RUN [--rules-from r3] [--batches 40] [--batch 100] [--fee vip9]
                                          [--actions A0_mkt,A2_pas5c,...]
    python -m t3d.search_actions BASE RUN --validate runs/pilot_actions      # offline labels vs replay

For each action of the menu (`actions_offline.MENU`):
  1. "menu": evaluates the elite rules of the input run (`--rules-from`) with that action (all windows);
  2. "search": enumeration + GP (MAP-Elites) of rules with the layered fitness on the labels of that action (mean
     net PnL per executed trade, shrunk towards the action's mean, minus 0.25 * C), over 5 folds and "all".
An accepted event whose passive entry is not filled occupies the base for the TTL (PnL 0): occupancy is reproduced.
Everything is logged (PnL per window and accepted per window per rule) in runs/RUN/BASE/<action>/<fold>/.
"""
from __future__ import annotations

import argparse
import glob
import json
import time
from pathlib import Path

import numpy as np

from .actions_offline import MENU, ActionLabels
from .evaluate import EventSet, summary
from .rules import Grid, canonical, complexity, evaluate, from_json, to_json
from .search import RUNS, Searcher, TrialLog, per_trade, window_folds


def action_eventset(L: ActionLabels, action: dict | None, fee: str):
    """EventSet with the net PnL and occupancy of the action (NaN PnL -> 0 with occupancy = entry TTL).
    Returns (EventSet, traded mask, net, gross, maker_in, maker_out)."""
    gross, hold, mi, mo = L.trade(action)
    net = L.net(gross, mi, mo, fee)
    a = action or {}
    ttl = float(a.get("entry_ttl_s", 0.0)) if a.get("entry") == "passive" else 0.0
    traded = np.isfinite(net)
    net_f = np.where(traded, net, 0.0)
    hold_f = np.where(traded, hold, ttl if ttl > 0 else np.nan)   # no trade: occupies the TTL (0 PnL)
    es0 = L.es
    es = EventSet(L.win.astype(np.int32), L.t_ns, hold_f, net_f, np.where(traded, gross, 0.0), es0.windows, es0.days,
                  traded=traded)
    return es, traded, net, gross, mi, mo


def menu_rules(base: str, rules_from: str) -> dict:
    """Rules of the menu: the unfiltered base ("ALL") plus the elites of the input run's "all" job."""
    out = {"ALL": None}
    f = RUNS / rules_from / base / "all" / "job.json"
    if not f.exists():                                 # the input run has not finished: base only
        print(f"warning: {f} does not exist; menu with ALL only", flush=True)
        return out
    for e in json.load(open(f))["elites"]:
        out[e["rule"]] = e["json"]
    return out


def run(base: str, run_name: str, rules_from: str, batches: int, batch: int, fee: str, actions: list | None):
    """Evaluate the rule menu and search new rules for every action of the menu; write registries and report.json."""
    L = ActionLabels(base)
    X = L.X
    grid = Grid(X)
    folds = window_folds(L.es.windows, L.es.days, 5)
    acts = {k: v for k, v in MENU.items() if actions is None or k in actions}
    report = {"base": base, "run": run_name, "fee": fee, "actions": {}}
    rules = menu_rules(base, rules_from)
    for aname, action in acts.items():
        t0 = time.time()
        es, traded, net, gross, mi, mo = action_eventset(L, action, fee)
        out_a = RUNS / run_name / base / aname
        out_a.mkdir(parents=True, exist_ok=True)
        # 1) menu: elite rules of the input run x this action
        menu = []
        for rname, rj in rules.items():
            mask = np.ones(len(X), bool) if rj is None else evaluate(from_json(rj), X)
            pnl, cnt = es.pnl(mask)
            acc = mask & traded
            menu.append({"rule": rname, "n_acc": int(mask.sum()), "n_traded": int(acc.sum()),
                         "p_fill": float(acc.sum() / max(1, mask.sum())),
                         "gross_per_trade": float(np.nanmean(gross[acc])) if acc.any() else float("nan"),
                         "net_per_trade": float(np.nanmean(net[acc])) if acc.any() else float("nan"),
                         "maker_in": float(mi[acc].mean()) if acc.any() else float("nan"),
                         "maker_out": float(mo[acc].mean()) if acc.any() else float("nan"),
                         "pnl": summary(pnl, np.ones(es.n_win, bool)), "acc_per_win": float(cnt.mean()),
                         "pnl_vec": pnl.astype(float).tolist()})
        (out_a / "menu.json").write_text(json.dumps(menu, indent=1))
        # 2) rule search for this action
        jobs = [(f"fold{k}", tr, te) for k, (tr, te) in enumerate(folds)] + [("all", np.arange(es.n_win), np.array([], int))]
        best_all = None
        n_trials = 0
        for name, tr, te in jobs:
            log = TrialLog(es.n_win)
            S = Searcher(X, es, grid, tr, log, 0.25, 7 + sum(map(ord, name)) + sum(map(ord, aname)), "edge")
            arch = S.enumerate_atoms()
            arch = S.map_elites(arch, batches, batch, n_init=150, patience=10)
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
                    e["trade_test"] = per_trade(pnl, log.cnt[i], test)
                elites.append(e)
            best = max(elites, key=lambda e: e["fitness"]) if elites else None
            log.save(out_a / name)
            (out_a / name / "job.json").write_text(json.dumps({"name": name, "mu0": S.mu0, "n_trials": len(log.pnl),
                                                                "best": best, "elites": elites}, indent=1))
            n_trials += len(log.pnl)
            if name == "all":
                best_all = best
        bm = max([m for m in menu if m["n_traded"] > 0] or menu, key=lambda m: m["pnl"]["mean"])
        report["actions"][aname] = {"wall_s": round(time.time() - t0, 1), "n_trials": n_trials,
                                    "menu_best": {k: v for k, v in bm.items() if k != "pnl_vec"},
                                    "search_best": best_all}
        sb = best_all
        print(f"{base} {aname}: menu best {bm['rule'][:50]} net/w {bm['pnl']['mean']:+.1f} (acc {bm['acc_per_win']:.1f}/w, "
              f"fill {bm['p_fill']:.2f}, gross/trade {bm['gross_per_trade']:+.2f}) | search {n_trials} trials, best "
              f"{sb['rule'][:60] if sb else '-'} net/w {sb['train']['mean'] if sb else float('nan'):+.1f} "
              f"(acc {sb['acc_train'] if sb else 0:.1f}/w)", flush=True)
    (RUNS / run_name / base / "report.json").write_text(json.dumps(report, indent=1))


def validate(base: str, pilot: Path, rules_from: str):
    """Compare the offline VIP9 net PnL per window with that of the pilot replay for the same (rule, action)."""
    L = ActionLabels(base)
    X = L.X
    ent = json.loads((pilot / "entries.json").read_text())
    rows = []
    for f in sorted(glob.glob(str(pilot / "*.jsonl"))):
        rows += [json.loads(l) for l in open(f)]
    wins = [str(w) for w in L.z["windows"]]
    arts = {}
    out = []
    for r in rows:
        b, rname, aname = r["entry"].split("|")
        if b != base or r["window"] not in wins:
            continue
        spec = ent[r["entry"]]
        ap = spec["params"]["filter"]["artifacts"]["rule"]["path"]
        art = arts.setdefault(ap, json.loads(Path(ap).read_text()))
        rule = from_json(art["rule"])
        mask = evaluate(rule, X)
        es, traded, net, gross, mi, mo = action_eventset(L, art.get("action"), "vip9")
        pnl, cnt = es.pnl(mask)
        wi = wins.index(r["window"])
        out.append({"entry": r["entry"], "window": r["window"], "replay": r["metrics"]["net_bp[vip9]"],
                    "offline": float(pnl[wi]), "replay_fills": r["metrics"]["n_fills"], "offline_acc": int(cnt[wi]),
                    "replay_acc": r["filter"]["accepted"]})
    a = np.array([[o["replay"], o["offline"]] for o in out])
    print(f"{base}: {len(out)} (entry, window) pairs; corr {np.corrcoef(a[:, 0], a[:, 1])[0, 1]:.3f}; "
          f"mean replay {a[:, 0].mean():+.1f} offline {a[:, 1].mean():+.1f}; "
          f"MAE {np.abs(a[:, 0] - a[:, 1]).mean():.1f} bp")
    by = {}
    for o in out:
        by.setdefault(o["entry"].split("|")[2], []).append((o["replay"], o["offline"]))
    for k, v in sorted(by.items()):
        v = np.array(v)
        print(f"  {k:20s} n {len(v):3d} replay {v[:, 0].mean():+8.1f} offline {v[:, 1].mean():+8.1f} corr {np.corrcoef(v[:, 0], v[:, 1])[0, 1] if len(v) > 2 else float('nan'):.2f}")
    (pilot / f"validate_offline_{base}.json").write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Offline (rule, action) search, or validation of offline labels against replay.")
    ap.add_argument("base", help="signal base: T3, T4 or T5")
    ap.add_argument("run", help="run name (output goes to runs/RUN/BASE)")
    ap.add_argument("--rules-from", default="r3", help="run whose elite rules form the menu")
    ap.add_argument("--batches", type=int, default=40)
    ap.add_argument("--batch", type=int, default=100)
    ap.add_argument("--fee", default="vip9")
    ap.add_argument("--actions", default=None, help="comma-separated list; default: the whole menu")
    ap.add_argument("--validate", default=None, help="pilot replay directory to compare against")
    a = ap.parse_args()
    if a.validate:
        validate(a.base, Path(a.validate), a.rules_from)
    else:
        run(a.base, a.run, a.rules_from, a.batches, a.batch, a.fee, a.actions.split(",") if a.actions else None)
