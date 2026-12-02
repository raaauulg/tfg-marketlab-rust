"""Counterfactual labels for PASSIVE execution (interface v2) on development windows, under R2's queue model.

For every harness event (events.parquet of the development data, columns window, base, eid, t_ns, side) a probe
strategy posts, at the event step, one post-only limit order joining the touch on the signal side (the wrapper's `passive_price` with offset
0) with TTL 10 s (= actions.TTL_MAX_S), and records its fills. Entries with TTL tau <= 10 s are derived from the same
order (filled quantity by tau). After the FIRST fill it posts passive exit probes (opposite touch, TTL 5 s) at first
fill + H for H in EXIT_H_PASSIVE; for the market-entry branch it posts passive exit probes at event + H for H in
EXIT_H_MARKET. Market legs are priced analytically from the per-step walk prices of runs/events (same book, no
latency gap: R2's 2 ms latency keeps the same 100 ms book). No market order is ever sent by the probe, so the
depletion and propagator models of R2 are not triggered and probes do not interact (the market is non-reactive).

Output runs/probe/<token>.npz, per event: eid, base, t_ns, side, entry fills (t, qty) up to 8, and per exit probe
(branch, H): filled qty within TTL, fill time(s) vwap, expiry step. labels_v2.py turns this into arm rewards.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

C.one_thread()

from xover.env.models import R1, ImpactParams, r2_rules  # noqa: E402
from xover.env.replay import ReplayEnv  # noqa: E402
from xover.sdk import Cancel, Limit, Strategy, StrategyHost  # noqa: E402
from xover.tape.tape import MarketTape  # noqa: E402

S = 1_000_000_000
STEP = 100_000_000
ENTRY_TTL_S = 10.0
EXIT_TTL_S = 5.0
EXIT_H_PASSIVE = (1.0, 5.0, 30.0, 60.0)       # from the first passive fill
EXIT_H_MARKET = (1.0, 5.0, 30.0)              # from the event (market entry branch)
CLIP = 10_000
MAXF = 8                                      # entry fills kept per event
PARQUET = C.EVENTS_PARQUET


def passive_price(book, side: int, offset: int = 0):
    if side > 0:
        if book.best_bid is None:
            return None
        p = book.best_bid + offset
        return min(p, book.best_ask - 1) if book.best_ask is not None else p
    if book.best_ask is None:
        return None
    p = book.best_ask - offset
    return max(p, book.best_bid + 1) if book.best_bid is not None else p


class Probe(Strategy):
    name = "probe"
    defaults = {}

    def __init__(self, events: dict):
        super().__init__()
        self.events = events            # step k -> list of (idx, side)

    def on_reset(self):
        self.orders = {}                # cid -> dict(kind, idx, branch, H, t_sent, side, qty, fills[])
        self.due = {}                   # step -> [(idx, branch, H, side, qty)] exit probes to post at that step
        self.deferred = []              # due exit probes that could not be posted (book invalid): retried next step
        self.entry = {}                 # idx -> dict(fills=[(t,q,p)], first=None)
        self.n_cid = 0

    def _cid(self, tag):
        self.n_cid += 1
        return f"{tag}{self.n_cid}"

    def _schedule(self, k_due, item):
        self.due.setdefault(k_due, []).append(item)

    def on_step(self, obs):
        acts = []
        k = obs.step
        # 1. fills (own, this step)
        for f in obs.fills:
            o = self.orders.get(f.cid)
            if o is None:
                continue
            o["fills"].append((f.t, f.qty, f.price))
            if o["kind"] == "E":
                e = self.entry[o["idx"]]
                e["fills"].append((f.t, f.qty, f.price))
                if e["first"] is None:
                    e["first"] = f.t
                    kf = f.t // STEP
                    for H in EXIT_H_PASSIVE:
                        self._schedule(kf + int(H * 10), (o["idx"], "P", H, -o["side"], CLIP))
        if not obs.valid or not obs.can_trade:
            return acts
        bk = obs.book
        # 2. TTL cancels: only live orders (open_orders is small)
        for cid, oo in obs.open_orders.items():
            o = self.orders.get(cid)
            if o is None or oo.price is None or oo.cancel_sent:
                continue
            if obs.t - o["t_sent"] >= o["ttl"] * S:
                acts.append(Cancel(cid))
                o["t_cancel"] = obs.t
        # 3. new entry probes at event steps
        for (idx, side) in self.events.get(k, ()):
            px = passive_price(bk, side)
            self.entry[idx] = {"fills": [], "first": None, "k": k, "side": side, "px": px}
            if px is None:
                continue
            cid = self._cid("e")
            self.orders[cid] = {"kind": "E", "idx": idx, "side": side, "qty": CLIP, "t_sent": obs.t, "ttl": ENTRY_TTL_S,
                                "fills": [], "px": px}
            acts.append(Limit(cid, side, int(px), CLIP))
            for H in EXIT_H_MARKET:
                self._schedule(k + int(H * 10), (idx, "M", H, -side, CLIP))
        # 4. due exit probes (this step, plus anything deferred by an invalid book)
        items = self.deferred + self.due.pop(k, [])
        self.deferred = []
        for (idx, br, H, side, qty) in items:
            px = passive_price(bk, side)
            cid = self._cid("x")
            self.orders[cid] = {"kind": "X", "idx": idx, "branch": br, "H": H, "side": side, "qty": qty, "t_sent": obs.t,
                                "ttl": EXIT_TTL_S, "fills": [], "px": px, "k_sent": k}
            if px is None:
                continue
            acts.append(Limit(cid, side, int(px), qty))
        return acts


def run(token: str, out_dir: Path, rules: str = "R2") -> dict:
    C.check_dev(token)
    out = out_dir / f"{token}.npz"
    if out.exists():
        return {"token": token, "status": "skip"}
    import pandas as pd
    t0 = time.time()
    df = pd.read_parquet(PARQUET, columns=["window", "base", "eid", "t_ns", "side"])
    df = df[df["window"] == token].sort_values(["t_ns", "base"]).reset_index(drop=True)
    n = len(df)
    ev_k = (df["t_ns"].to_numpy() // STEP).astype(int)
    sides = df["side"].to_numpy().astype(int)
    events: dict = {}
    for i in range(n):
        events.setdefault(int(ev_k[i]), []).append((i, int(sides[i])))
    tp = MarketTape.load(C.tape_path(token))
    seed = next(w["seed"] for w in C.dev_windows() if w["token"] == token)
    rl = R1 if rules == "R1" else r2_rules(ImpactParams(**C.frozen_impact()), latency_ms=2.0, queue_k=2.0)
    env = ReplayEnv(tp, rl, seed=seed, name=rules)
    pr = Probe(events)
    host = StrategyHost(pr, pipeline=None, liquidate=False)
    env.run(host)
    # ---- collect ----
    ent_t = np.full((n, MAXF), -1, dtype=np.int64)
    ent_q = np.zeros((n, MAXF), dtype=np.int32)
    ent_px = np.full(n, np.nan)
    ent_first = np.full(n, -1, dtype=np.int64)
    for idx, e in pr.entry.items():
        ent_px[idx] = e["px"] if e["px"] is not None else np.nan
        if e["first"] is not None:
            ent_first[idx] = e["first"]
        for j, (t, q, p) in enumerate(e["fills"][:MAXF]):
            ent_t[idx, j], ent_q[idx, j] = t, q
    branches = [("P", H) for H in EXIT_H_PASSIVE] + [("M", H) for H in EXIT_H_MARKET]
    nb = len(branches)
    x_q = np.zeros((n, nb), dtype=np.int32)          # passive exit qty filled within TTL
    x_vwap_t = np.full((n, nb), -1, dtype=np.int64)  # qty-weighted fill time
    x_px = np.full((n, nb), np.nan)                   # limit price of the exit probe
    x_ksent = np.full((n, nb), -1, dtype=np.int64)
    x_kexp = np.full((n, nb), -1, dtype=np.int64)     # expiry step (cancel decision step)
    bidx = {b: j for j, b in enumerate(branches)}
    for cid, o in pr.orders.items():
        if o["kind"] != "X":
            continue
        j = bidx[(o["branch"], o["H"])]
        i = o["idx"]
        x_ksent[i, j] = o["k_sent"]
        x_px[i, j] = o["px"] if o["px"] is not None else np.nan
        x_kexp[i, j] = (o["t_cancel"] // STEP) if "t_cancel" in o else (o["k_sent"] + int(EXIT_TTL_S * 10))
        q = sum(f[1] for f in o["fills"])
        x_q[i, j] = q
        if q:
            x_vwap_t[i, j] = int(sum(f[0] * f[1] for f in o["fills"]) / q)
    out_dir.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out, eid=df["eid"].to_numpy(), base=df["base"].to_numpy().astype("U2"), t_ns=df["t_ns"].to_numpy(),
                        side=sides, ev_k=ev_k, ent_t=ent_t, ent_q=ent_q, ent_px=ent_px, ent_first=ent_first, x_q=x_q,
                        x_vwap_t=x_vwap_t, x_px=x_px, x_ksent=x_ksent, x_kexp=x_kexp,
                        meta=np.frombuffer(json.dumps({"token": token, "seed": seed, "branches": branches,
                                                       "entry_ttl_s": ENTRY_TTL_S, "exit_ttl_s": EXIT_TTL_S,
                                                       "clip": CLIP, "rules": rules}).encode(), dtype=np.uint8))
    filled = float(np.mean(ent_first >= 0))
    return {"token": token, "status": "ok", "n": n, "entry_fill_rate_10s": round(filled, 3),
            "exit_fill_rate_5s": round(float(np.mean(x_q[x_ksent >= 0] >= CLIP)), 3), "wall_s": round(time.time() - t0, 1)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("tokens", nargs="*")
    ap.add_argument("--out", default=str(C.RUNS / "probe"))
    ap.add_argument("--rules", default="R2", choices=["R1", "R2"])
    a = ap.parse_args()
    for t in a.tokens:
        print(json.dumps(run(t, Path(a.out), a.rules)), flush=True)


if __name__ == "__main__":
    main()
