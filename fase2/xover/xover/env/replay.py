"""Replay environment (R1, R2, and the R3-shadow replays of a simulated tape): the market comes from a MarketTape and
does not react to the strategy; own orders are matched virtually by the components in `Rules`.

Timing (identical for every strategy, docs/fase2/ARCHITECTURE.md §4):
* decision step k at t_k = k * 100 ms; the observed book is the tape state at step k (updates labelled <= k);
* a public trade stamped s is shown at the first step with t_k >= s + trade_latency; a perp print likewise with
  perp_latency (same rule as the R3 bridge);
* an action sent at t_k reaches the virtual exchange at t_k + L: a market order executes against the book of step k
  (the latest known state; the tape has no finer book), a limit order joins the queue shown at step k and only
  prints stamped >= t_k + L can fill it, a cancel takes effect at t_k + L (prints before that still fill);
* reports reach the strategy L after the event (first step with t_k >= event + L).
"""
from __future__ import annotations

import math
from bisect import bisect_left
from dataclasses import dataclass

import numpy as np

from ..sdk.types import SessionInfo
from ..tape.book import LevelBook
from ..tape.tape import MarketTape
from .base import Environment, RunResult
from .models import MarketStats, Propagator, Rules

STEP = 100_000_000


@dataclass(slots=True)
class VOrder:
    """Virtual resting or in-flight order of the Executor (prices in ticks, quantities in lots, times in ns)."""
    cid: str
    side: int
    price: int | None
    qty: int
    rem: int
    arrival: int
    qa: float = 0.0          # queue ahead (lots)
    last_d: int = 0          # displayed level qty at our price at the previous step
    cancel_at: int | None = None
    acked: bool = False


class Executor:
    """Virtual exchange of ONE strategy (orders, fills, reports, own impact, depletion)."""

    def __init__(self, rules: Rules):
        self.r = rules
        self.orders: dict[str, VOrder] = {}
        self.pending: list = []           # (deliver_t, seq, report)
        self.seq = 0
        self.fills: list = []
        self.pos = 0
        self.counters: dict = {}
        self.depleted: dict = {}          # (side_of_book, price) -> (consumed, t)
        self.prop = Propagator(rules.impact) if rules.impact is not None else None

    def _c(self, k, n=1):
        self.counters[k] = self.counters.get(k, 0) + n

    def _report(self, t_event, rep):
        self.seq += 1
        self.pending.append((t_event + self.r.latency_ns, self.seq, rep))

    def _fill(self, o: VOrder, t, price, q, maker):
        o.rem -= q
        self.pos += o.side * q
        self.fills.append([int(t), o.side, int(price), int(q), int(maker), o.cid])
        self._report(t, {"cid": o.cid, "st": "FILLED" if o.rem == 0 else "PARTIALLY_FILLED", "t": int(t), "rem": o.rem,
                         "q": int(q), "p": int(price), "mk": bool(maker)})

    # ---- actions at t_k --------------------------------------------------------------------------------------
    def apply(self, wire, t, book: LevelBook, valid: bool, stats: MarketStats):
        """Process the wire actions sent at time `t`: schedule arrival after the order latency and queue reports."""
        L = self.r.latency_ns
        for w in wire:
            op = w[0]
            if op == "L":
                cid, side, price, qty = w[1], w[2], w[3], w[4]
                if cid in self.orders or qty <= 0:
                    self._c("bad_actions")
                    continue
                opp = book.best_ask if side > 0 else book.best_bid
                o = VOrder(cid, side, price, qty, qty, t + L)
                if not valid or (opp is not None and ((side > 0 and price >= opp) or (side < 0 and price <= opp))):
                    self._report(t + L, {"cid": cid, "st": "REJECTED", "t": t + L, "rem": qty,
                                         "why": "POST_ONLY_WOULD_TAKE" if valid else "BOOK_INVALID"})
                    self._c("rejects")
                    continue
                d = book.qty(side, price)
                o.qa = float(d) if self.r.passive == "queue" else 0.0
                o.last_d = d
                self.orders[cid] = o
                self._report(t + L, {"cid": cid, "st": "ACCEPTED", "t": t + L, "rem": qty})
                self._c("limits")
            elif op == "M":
                cid, side, qty = w[1], w[2], w[3]
                self._c("markets")
                self._market(cid, side, qty, t + L, book, valid, stats)
            elif op == "C":
                o = self.orders.get(w[1])
                if o is not None and o.cancel_at is None:
                    o.cancel_at = t + L
                self._c("cancels")
            elif op == "X":
                for o in self.orders.values():
                    if o.cancel_at is None:
                        o.cancel_at = t + L
                self._c("cancels")

    def _market(self, cid, side, qty, ta, book: LevelBook, valid, stats):
        o = VOrder(cid, side, None, qty, qty, ta)
        if not valid:
            self._report(ta, {"cid": cid, "st": "REJECTED", "t": ta, "rem": qty, "why": "BOOK_INVALID"})
            self._c("rejects")
            return
        bside = -side   # book side consumed: buys walk the asks
        if self.r.market == "touch":
            p = book.best_ask if side > 0 else book.best_bid
            if p is None:
                self._report(ta, {"cid": cid, "st": "EXPIRED", "t": ta, "rem": qty})
                return
            self._fill(o, ta, p, qty, False)
            return
        shift = self.prop.D(ta) if self.prop is not None else 0.0
        rest = qty
        fills = []
        for p, q in book.iter_side(bside):
            avail = q
            if self.r.depletion:
                dep = self.depleted.get((bside, p))
                if dep is not None:
                    if ta - dep[1] > self.r.depletion_tau_ns:
                        del self.depleted[(bside, p)]
                    else:
                        avail = q - dep[0]
            if avail <= 0:
                continue
            f = min(rest, avail)
            fills.append((p, f))
            rest -= f
            if rest == 0:
                break
        # No-arbitrage convention (Gatheral 2010): the order also pays half of its own impulse (linear price path
        # during its execution) on top of the displacement left by earlier own orders. Without it a round trip
        # would earn its own impact (buy, then sell into the displacement it created).
        done = qty - rest
        own = self.prop.impulse_bp(done, stats.sigma, stats.v) if (self.prop is not None and done > 0) else 0.0
        shift = shift + side * own / 2
        for p, f in fills:
            px = p * (1 + shift / 1e4) if shift else p
            self._fill(o, ta, int(round(px)), f, False)
            if self.r.depletion:
                c0 = self.depleted.get((bside, p), (0, ta))[0]
                self.depleted[(bside, p)] = (c0 + f, ta)
        if rest > 0:
            self._report(ta, {"cid": cid, "st": "EXPIRED", "t": ta, "rem": rest})
            self._c("market_unfilled_rest")
        if self.prop is not None and done > 0:
            self.prop.add(ta, side, own)

    # ---- passive matching over (t_{k-1}, t_k] ---------------------------------------------------------------
    def match(self, t_prev, t, trades, book: LevelBook, valid: bool, updated: set):
        """trades: list of (t, p, q, s) with t_prev <= t < t. Book = state at step k."""
        if self.depleted and updated:
            for key in [k for k in self.depleted if k in updated]:
                del self.depleted[key]
        if not self.orders:
            return
        queue = self.r.passive == "queue"
        kpow = self.r.queue_k
        done = []
        for o in self.orders.values():
            end = o.cancel_at if o.cancel_at is not None and o.cancel_at < t else t
            side, price = o.side, o.price
            traded_at = 0
            for (ts, p, q, s) in trades:
                if ts < o.arrival or ts >= end or o.rem <= 0:
                    continue
                if queue:
                    if s != -side:          # only aggressors hitting our side
                        continue
                    if (side > 0 and p < price) or (side < 0 and p > price):
                        self._fill(o, ts, price, o.rem, True)
                    elif p == price:
                        traded_at += q
                        c = min(o.qa, q)
                        o.qa -= c
                        ex = q - c
                        if ex > 0:
                            self._fill(o, ts, price, min(o.rem, int(ex)), True)
                else:                       # R1 touch: any print at or through the price
                    if (side > 0 and p <= price) or (side < 0 and p >= price):
                        self._fill(o, ts, price, o.rem, True)
            if o.rem > 0 and valid and end >= t:
                opp = book.best_ask if side > 0 else book.best_bid
                if opp is not None and ((side > 0 and opp <= price) or (side < 0 and opp >= price)):
                    self._fill(o, t, price, o.rem, True)       # the book moved through the quote
            if queue and o.rem > 0:
                d1 = book.qty(side, price)
                c = o.last_d - d1 - traded_at
                if c > 0 and o.qa > 0:
                    qb = max(0.0, o.last_d - o.qa)
                    fa, fb = o.qa ** kpow, qb ** kpow
                    o.qa -= c * (fa / (fa + fb) if fa + fb > 0 else 1.0)
                o.qa = max(0.0, min(o.qa, float(d1)))
                o.last_d = d1
            if o.rem <= 0:
                done.append(o.cid)
            elif o.cancel_at is not None and o.cancel_at <= t:
                self._report(o.cancel_at, {"cid": o.cid, "st": "CANCELED", "t": o.cancel_at, "rem": o.rem})
                done.append(o.cid)
        for cid in done:
            self.orders.pop(cid, None)

    def due_reports(self, t):
        """Pop the reports whose delivery time is <= `t` (ns), in delivery order."""
        if not self.pending:
            return []
        self.pending.sort()
        i = 0
        while i < len(self.pending) and self.pending[i][0] <= t:
            i += 1
        out = [r for _, _, r in self.pending[:i]]
        del self.pending[:i]
        return out


class ReplayEnv(Environment):
    """Replay environment over a MarketTape. `seed` seeds the session info only (the tape is fixed); `start_ns` = first
    tradable instant; `depth` = book levels shown; `trade_latency_ns` / `perp_latency_ns` = public-trade and perp-print
    visibility delays."""
    def __init__(self, tape: MarketTape, rules: Rules, seed: int = 0, start_ns: int = 600 * 10**9, depth: int = 20,
                 trade_latency_ns: int = 10_000_000, perp_latency_ns: int = 100_000_000, name: str | None = None):
        self.tape = tape
        self.rules = rules
        self.seed = seed
        self.start_ns = start_ns
        self.depth = depth
        self.trade_lat = trade_latency_ns
        self.perp_lat = perp_latency_ns
        self.name = name or rules.name

    def run(self, host) -> RunResult:
        """Run one host over the whole tape."""
        return self.run_many([host])[0]

    def run_many(self, hosts) -> list:
        """Run several hosts over ONE pass of the tape (identical market input, one virtual exchange per host)."""
        tp = self.tape
        n = tp.n_steps
        info = SessionInfo(seed=self.seed, duration_ns=n * STEP, step_ns=STEP, start_ns=self.start_ns)
        for h in hosts:
            h.start(info)
        ex = [Executor(self.rules) for _ in hosts]
        shared_pipe = None
        if hosts and all(h.pipeline is hosts[0].pipeline for h in hosts) and hosts[0].pipeline is not None:
            shared_pipe = hosts[0].pipeline        # identical inputs: compute once per step
            for h in hosts:
                h.pipeline = None
        off = tp.step_offsets()
        bk = LevelBook()
        stats = MarketStats()
        tr_t, tr_p, tr_q, tr_s = tp.tr_t, tp.tr_p, tp.tr_q, tp.tr_s
        pp_t, pp_p, pp_s = tp.pp_t, tp.pp_p, tp.pp_s
        vis_tr = np.searchsorted(tr_t + self.trade_lat, np.arange(n + 1, dtype=np.int64) * STEP, side="right")
        vis_pp = np.searchsorted(pp_t + self.perp_lat, np.arange(n + 1, dtype=np.int64) * STEP, side="right")
        mt = np.searchsorted(tr_t, np.arange(n + 1, dtype=np.int64) * STEP, side="left")
        bks, bkp, bkq = tp.bk_s, tp.bk_p, tp.bk_q
        valid_arr = tp.valid
        prev_vt = prev_vp = 0
        for k in range(n + 1):
            t = k * STEP
            updated = set()
            for i in range(off[k], off[k + 1]):
                s = int(bks[i])
                if s == 0:
                    bk.clear()
                    continue
                p = int(bkp[i])
                bk.set(s, p, int(bkq[i]))
                updated.add((s, p))
            valid = bool(valid_arr[k])
            a0, a1 = (mt[k - 1] if k > 0 else 0), mt[k]
            mtr = [(int(tr_t[i]), int(tr_p[i]), int(tr_q[i]), int(tr_s[i])) for i in range(a0, a1)]
            b, a = bk.best_bid, bk.best_ask
            mid = (b + a) / 2 if (b is not None and a is not None and valid) else math.nan
            stats.update(mid, sum(x[2] for x in mtr))
            vt, vp = vis_tr[k], vis_pp[k]
            trades = [(int(tr_t[i]), int(tr_p[i]), int(tr_q[i]), int(tr_s[i])) for i in range(prev_vt, vt)]
            perp = [(int(pp_t[i]), int(pp_p[i]), int(pp_s[i])) for i in range(prev_vp, vp)]
            prev_vt, prev_vp = vt, vp
            book = {"b": bk.top(1, self.depth), "a": bk.top(-1, self.depth)} if valid else {"b": [], "a": []}
            feats = None
            for h, e in zip(hosts, ex):
                if k > 0:
                    e.match(t - STEP, t, mtr, bk, valid, updated)
                raw = {"step": k, "t": t, "trade": t >= self.start_ns, "valid": valid, "book": book, "tr": trades,
                       "pp": perp, "rep": e.due_reports(t), "pos": e.pos}
                if shared_pipe is not None:
                    obs = h.build_obs(raw)
                    if feats is None:
                        feats = shared_pipe.update(obs)
                    reply = _step_with_features(h, obs, feats)
                else:
                    reply = h.step(raw)
                if reply["a"]:
                    e.apply(reply["a"], t, bk, valid, stats)
        out = []
        for h, e in zip(hosts, ex):
            h.end()
            if shared_pipe is not None:
                h.pipeline = shared_pipe
            out.append(RunResult(env=self.name, window=tp.meta.get("window", ""), seed=self.seed,
                                 strategy=h.strategy.spec if h.strategy else {}, fills=e.fills, end_pos=e.pos,
                                 counters=e.counters, market={"tape": tp.meta.get("source"), "tape_hash": tp.meta.get("hash")},
                                 host={"steps": h.n_steps, "dropped": h.n_dropped, "rejects": h.tracker.n_rejects},
                                 perp_fills=h.perp.fills, perp_pos=h.perp.pos))
        return out


def _step_with_features(h, obs, feats):
    """StrategyHost.step for a pre-built obs and shared features (same logic, see sdk.host)."""
    h._pre_obs = obs
    obs.features = feats
    return h.step_obs(obs)
