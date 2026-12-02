"""Signal-event extractor on development tapes (R2 rules, non-reactive replay).

One replay pass per window with a recorder strategy that never trades. At every decision step it evaluates the frozen
T3 / T4 / T5 entry logic (the same classes as xover, with the frozen parameters) in "free-run" mode: a signal that
fires while its own lockout (1 s, the same as after an exit) has elapsed is an EVENT. For every event we store the
shared 16-feature vector plus signal-specific strength, and for the whole window the 100 ms series needed to price
any counterfactual round trip later (mid, best bid/ask, and the price a 1-clip market order would obtain by walking
the visible book, i.e. the R2 market-order model without the negligible propagator term).

Because R1/R2 do not react to the strategy, the reward of EVERY arm (skip, or execute with any horizon / exit rule)
is observable from the tape: the "bandit" is a full-information problem here. Only R3 hides counterfactuals.

Output: runs/events/<token>.npz with
  ev_k, ev_sig, ev_side, ev_X (n,16), ev_strength, ev_trev_k (first reversal step of the base exit rule, -1 if none in
  60 s), ev_bar (n_bars), step arrays mid, bid, ask, buy_px, sell_px (n_steps+1, float32), feat_1s (n_s, 16) features
  sampled every second with their step index k_1s.

    python src/extract_events.py --all            (or: python src/extract_events.py TOKEN [TOKEN ...])
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402

C.one_thread()

from xover.env.models import ImpactParams, r2_rules  # noqa: E402
from xover.env.replay import ReplayEnv  # noqa: E402
from xover.features import VECTOR, FeaturePipeline, vector  # noqa: E402
from xover.sdk import Strategy, StrategyHost  # noqa: E402
from xover.strategies.base import finite  # noqa: E402
from xover.strategies.taker import OFI, Imbalance, PerpLeadLag  # noqa: E402
from xover.tape.tape import MarketTape  # noqa: E402

S = 1_000_000_000
STEP = 100_000_000
LOCKOUT_NS = 1 * S
REV_MAX_STEPS = 600          # look for the base reversal exit up to 60 s after the event
CLIP = 10_000


class T4Sig(PerpLeadLag):
    """T4 with its state kept exactly as in xover (variance per 100 ms bar) but without trading."""

    def on_step(self, obs):
        g = self._g(obs)
        bar = obs.t // 100_000_000
        if finite(g) and bar != self.last_bar:
            self.last_bar = bar
            self.var = g * g if self.var != self.var else self.var + self.a * (g * g - self.var)
        self._gnow = g
        return []

    def strength(self):
        g, v = self._gnow, self.var
        return g / math.sqrt(v) if finite(g, v) and v > 0 else float("nan")


def walk(levels, qty):
    """Average price of a market order of `qty` lots against `levels` [(price, qty)] (best first); nan if too thin."""
    rest, cost = qty, 0.0
    for p, q in levels:
        f = min(rest, q)
        cost += p * f
        rest -= f
        if rest <= 0:
            return cost / qty
    return float("nan")


class Recorder(Strategy):
    name = "rec"
    defaults = {}

    def __init__(self, n_steps: int):
        super().__init__()
        self.n = n_steps

    def on_reset(self):
        n = self.n + 1
        self.mid = np.full(n, np.nan, dtype=np.float64)
        self.bid = np.full(n, np.nan, dtype=np.float64)
        self.ask = np.full(n, np.nan, dtype=np.float64)
        self.buy_px = np.full(n, np.nan, dtype=np.float64)
        self.sell_px = np.full(n, np.nan, dtype=np.float64)
        self.imb1 = np.full(n, np.nan, dtype=np.float32)
        self.g4 = np.full(n, np.nan, dtype=np.float32)
        self.k1s, self.f1s = [], []
        self.ev = []            # (k, sig_idx, side, X, strength, n_bars)
        self.t_free = {s: 0 for s in C.SIGNALS}
        self.sig = {"T3": OFI(**C.frozen_spec("T3")["params"]), "T4": T4Sig(**C.frozen_spec("T4")["params"]),
                    "T5": Imbalance(**C.frozen_spec("T5")["params"])}
        for s in self.sig.values():
            s.reset(self.info)

    def on_step(self, obs):
        k = obs.step
        self.sig["T4"].on_step(obs)                 # keeps T4's variance state
        bk = obs.book
        if obs.valid and bk.two_sided:
            self.mid[k] = (bk.best_bid + bk.best_ask) / 2
            self.bid[k], self.ask[k] = bk.best_bid, bk.best_ask
            self.buy_px[k] = walk(bk.asks, CLIP)
            self.sell_px[k] = walk(bk.bids, CLIP)
        f = obs.features
        if f is None or not f.ok or not obs.valid:
            return []
        self.imb1[k] = f.imb1
        self.g4[k] = self.sig["T4"].strength()
        if k % 10 == 0:
            self.k1s.append(k)
            self.f1s.append(vector(f))
        if not obs.can_trade:
            return []
        for i, name in enumerate(C.SIGNALS):
            if obs.t < self.t_free[name]:
                continue
            d = self.sig[name].signal(obs)
            if d:
                self.t_free[name] = obs.t + LOCKOUT_NS
                if name == "T3":
                    st = f.ofi_z.get(1, float("nan"))
                elif name == "T4":
                    st = self.g4[k]
                else:
                    st = f.imb1
                self.ev.append((k, i, d, vector(f), st, f.n_bars))
        return []


def reversal_steps(rec: Recorder, ev_k, ev_sig, ev_side):
    """First step after the event where the base exit rule of T4 (g*side<0) / T5 (imb1*side<0) fires, within 60 s."""
    out = np.full(len(ev_k), -1, dtype=np.int64)
    n = len(rec.mid)
    for j, (k, s, d) in enumerate(zip(ev_k, ev_sig, ev_side)):
        if s == 0:
            continue
        arr = rec.g4 if s == 1 else rec.imb1
        seg = arr[k + 1: min(n, k + 1 + REV_MAX_STEPS)]
        hit = np.where(np.isfinite(seg) & (seg * d < 0))[0]
        if len(hit):
            out[j] = k + 1 + int(hit[0])
    return out


def extract(token: str, out_dir: Path) -> dict:
    C.check_dev(token)
    out = out_dir / f"{token}.npz"
    if out.exists():
        return {"token": token, "status": "skip"}
    t0 = time.time()
    tp = MarketTape.load(C.tape_path(token))
    seed = next(w["seed"] for w in C.dev_windows() if w["token"] == token)
    rules = r2_rules(ImpactParams(**C.frozen_impact()), latency_ms=2.0, queue_k=2.0)
    env = ReplayEnv(tp, rules, seed=seed, name="R2")
    rec = Recorder(tp.n_steps)
    host = StrategyHost(rec, pipeline=FeaturePipeline(), liquidate=False)
    env.run(host)
    ev = rec.ev
    ev_k = np.array([e[0] for e in ev], dtype=np.int64)
    ev_sig = np.array([e[1] for e in ev], dtype=np.int8)
    ev_side = np.array([e[2] for e in ev], dtype=np.int8)
    ev_X = np.array([e[3] for e in ev], dtype=np.float32).reshape(-1, len(VECTOR))
    ev_strength = np.array([e[4] for e in ev], dtype=np.float32)
    ev_bar = np.array([e[5] for e in ev], dtype=np.int32)
    ev_trev = reversal_steps(rec, ev_k, ev_sig, ev_side)
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp.npz")
    np.savez_compressed(tmp, ev_k=ev_k, ev_sig=ev_sig, ev_side=ev_side, ev_X=ev_X, ev_strength=ev_strength,
                        ev_bar=ev_bar, ev_trev_k=ev_trev, mid=rec.mid.astype(np.float32), bid=rec.bid.astype(np.float32),
                        ask=rec.ask.astype(np.float32), buy_px=rec.buy_px.astype(np.float32),
                        sell_px=rec.sell_px.astype(np.float32), k_1s=np.array(rec.k1s, dtype=np.int64),
                        feat_1s=np.array(rec.f1s, dtype=np.float32).reshape(-1, len(VECTOR)),
                        meta=np.frombuffer(json.dumps({"token": token, "seed": seed, "n_steps": tp.n_steps,
                                                       "features": list(VECTOR), "signals": list(C.SIGNALS),
                                                       "clip_lots": CLIP, "lockout_s": 1.0,
                                                       "tape_hash": tp.meta.get("hash")}).encode(), dtype=np.uint8))
    tmp.rename(out)
    counts = {s: int((ev_sig == i).sum()) for i, s in enumerate(C.SIGNALS)}
    return {"token": token, "status": "ok", "events": counts, "wall_s": round(time.time() - t0, 1)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("tokens", nargs="*")
    ap.add_argument("--all", action="store_true", help="every development window")
    ap.add_argument("--out", default=str(C.RUNS / "events"))
    a = ap.parse_args()
    toks = [w["token"] for w in C.dev_windows()] if a.all else a.tokens
    for t in toks:
        r = extract(t, Path(a.out))
        print(json.dumps(r), flush=True)


if __name__ == "__main__":
    main()
