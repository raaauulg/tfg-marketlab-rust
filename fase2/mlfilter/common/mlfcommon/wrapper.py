"""`MLF`: any filter + a frozen base taker (T3/T4/T5) as one xover SDK strategy.

The base strategy runs unchanged; only its entry decision is gated. When the base is flat, out of lockout and its
signal fires, the wrapper builds a `SignalEvent` (mlfcommon.events) and asks the filter for a size:
  * size*clip >= 1 lot: the base enters with that size (exit rules unchanged: H_s or its exit condition);
  * otherwise it abstains and the base takes its usual lockout (`lockout_s`), exactly as after a trade, so the next
    event of the same signal episode comes >= lockout_s later.
With `{"builtin": "accept_all"}` the wrapper is the base strategy itself (tests/test_harness.py checks identity).

Interface v2 (mlfcommon.actions): `decide` may return a `Decision` (size, exit rule, market/passive execution of each
leg). A default Decision is executed by the base exactly as above; any other is executed by `ManagedTrade` below,
while the base is held in lockout (its own state, e.g. T4's variance, keeps updating every step).

The strategy only sees `Obs` (xover.sdk), so the same code runs in R1, R2, R3 and R3-shadow (REQ-CORE-01).
`record=True` (development dataset only) additionally keeps every event and a virtual base-rule trade per event
(entry/exit by walking the visible book at decision/exit steps, no latency, no impact) for labelling.
"""
from __future__ import annotations

import math
import random

from xover.campaign import study as XS
from xover.sdk import Cancel, Limit, Market, Strategy, make_strategy, register_strategy
from xover.strategies.base import Taker

from .actions import Decision, PositionView, as_decision
from .events import ContextRecorder, SignalEvent, TradeOutcome, base_signal_stat, event_features
from .filter import load_filter

S = 1_000_000_000
FEES = XS.fees(XS.load(frozen=None))          # fee schedules (bp per side), study 1 config (read-only)


def outcome(base: str, eid: int, side: int, fills: list):
    """TradeOutcome from a trade's own fills (None if it did not complete a round trip)."""
    ent = [f for f in fills if f.side == side]
    ex = [f for f in fills if f.side != side]
    qe, qx = sum(f.qty for f in ent), sum(f.qty for f in ex)
    if qe == 0 or qx != qe:
        return None
    pe = sum(f.price * f.qty for f in ent) / qe
    px = sum(f.price * f.qty for f in ex) / qx
    gross = side * (px - pe) / pe * 1e4
    net = {}
    for name, fs in FEES.items():
        fee = sum((fs["maker_bp"] if f.maker else fs["taker_bp"]) * f.qty for f in fills) / qe
        net[name] = gross - fee
    return TradeOutcome(base, eid, side, qe, ent[0].t, ex[-1].t, gross, net,
                        maker_entry=sum(f.qty for f in ent if f.maker) / qe,
                        maker_exit=sum(f.qty for f in ex if f.maker) / qx)


def passive_price(book, side: int, offset: int):
    """Post-only price joining the touch `offset` ticks inside it, never crossing (None if the side is empty)."""
    if side > 0:
        if book.best_bid is None:
            return None
        p = book.best_bid + offset
        return min(p, book.best_ask - 1) if book.best_ask is not None else p
    if book.best_ask is None:
        return None
    p = book.best_ask - offset
    return max(p, book.best_bid + 1) if book.best_bid is not None else p


class ManagedTrade:
    """One trade under a non-default Decision. States: entry -> open -> exit -> done (see mlfcommon.actions)."""

    def __init__(self, w: "FilteredTaker", ev, dec: Decision, lots: int):
        self.w, self.ev, self.d, self.lots, self.side = w, ev, dec, lots, ev.side
        b = w.base
        self.hold_ns = int((dec.hold_s if dec.hold_s is not None else b.p("H_s")) * S)
        self.state = "entry"
        self.cid = None
        self.t_sent = 0
        self.t_in = None
        self.fills: list = []
        self.peak = -math.inf
        self.done = False
        self.stats = {"passive_entry": dec.entry == "passive", "entry_filled": 0.0, "converted": False}

    # ---- helpers ---------------------------------------------------------------------------------------------
    def _send(self, obs, side, qty, how, offset):
        w = self.w
        if how == "passive":
            px = passive_price(obs.book, side, offset)
            if px is not None:
                self.cid = w.cid("pe" if self.state == "entry" else "px")
                self.kind = "L"
                self.t_sent = obs.t
                return [Limit(self.cid, side, int(px), int(qty))]
        self.cid = w.cid("me" if self.state == "entry" else "mx")
        self.kind = "M"
        self.t_sent = obs.t
        return [Market(self.cid, side, int(qty))]

    def _live(self, obs):
        return obs.open_orders.get(self.cid) if self.cid else None

    def start(self, obs):
        d = self.d
        return self._send(obs, self.side, self.lots, d.entry, d.entry_offset)

    def _ret_bp(self, obs):
        if not obs.book.two_sided or self.t_in is None:
            return None
        ent = [f for f in self.fills if f.side == self.side]
        q = sum(f.qty for f in ent)
        pe = sum(f.price * f.qty for f in ent) / q
        return self.side * (obs.book.mid - pe) / pe * 1e4, pe

    # ---- per step --------------------------------------------------------------------------------------------
    def step(self, obs) -> list:
        self.fills += [f for f in obs.fills]
        if not obs.valid or not obs.can_trade:
            return []
        o = self._live(obs)
        d = self.d
        if self.state == "entry":
            if o is not None:
                if o.price is not None and not o.cancel_sent and obs.t - self.t_sent >= d.entry_ttl_s * S:
                    return [Cancel(self.cid)]
                return []
            filled = abs(obs.pos)
            self.stats["entry_filled"] = filled / self.lots
            if self.kind == "L" and filled < self.lots and d.entry_expiry == "market":
                self.stats["converted"] = True
                self.kind = "M"
                return self._send(obs, self.side, self.lots - filled, "market", 0)
            if filled == 0:
                return self._finish(obs)
            self.state = "open"
            ent = [f for f in self.fills if f.side == self.side]
            # market entry: the clock starts at the decision step, as in the base; passive: at the first fill
            self.t_in = self.t_sent if d.entry == "market" else ent[0].t
            return self._maybe_exit(obs)
        if self.state == "open":
            return self._maybe_exit(obs)
        # exit
        if o is not None:
            if o.price is not None and not o.cancel_sent and obs.t - self.t_sent >= d.exit_ttl_s * S:
                return [Cancel(self.cid)]
            return []
        if obs.pos == 0:
            return self._finish(obs)
        self.kind = "M"
        return self._send(obs, -1 if obs.pos > 0 else 1, abs(obs.pos), "market", 0)

    def _maybe_exit(self, obs):
        d = self.d
        if obs.pos == 0:
            return self._finish(obs)
        el = obs.t - self.t_in
        why = "H" if el >= self.hold_ns else ""
        r = self._ret_bp(obs)
        if not why and r is not None:
            ret, pe = r
            self.peak = max(self.peak, ret)
            if d.tp_bp is not None and ret >= d.tp_bp:
                why = "tp"
            elif d.sl_bp is not None and ret <= -d.sl_bp:
                why = "sl"
            elif d.trail_bp is not None and self.peak - ret >= d.trail_bp:
                why = "trail"
            elif d.exit == "model":
                b, w = self.w.base, self.w
                pv = PositionView(b.name, self.ev.event_id, self.side, abs(obs.pos), obs.t, self.t_in, pe, ret,
                                  self.peak, obs.book,
                                  lambda: event_features(obs, b.name, base_signal_stat(b, obs)))
                if w.filter.on_position(pv):
                    why = "model"
        if not why and self.d.exit == "base" and self.w.base.exit_now(obs, self.side):
            why = "cond"
        if not why:
            return []
        self.state = "exit"
        self.exit_why = why
        return self._send(obs, -1 if obs.pos > 0 else 1, abs(obs.pos), d.exit_exec, d.exit_offset)

    def _finish(self, obs):
        self.done = True
        self.t_end = obs.t
        return []


def walk_price(book, side: int, qty: int) -> float:
    """VWAP of a market order of `qty` lots against the visible levels (NaN if the book is too thin/empty)."""
    lv = book.asks if side > 0 else book.bids
    left, cost = qty, 0.0
    for p, q in lv:
        take = min(left, q)
        cost += take * p
        left -= take
        if left <= 0:
            return cost / qty
    return math.nan


@register_strategy("MLF")
class FilteredTaker(Strategy):
    """The `MLF` strategy. params: base ("T3"|"T4"|"T5"), base_params (frozen base spec params), filter (filter spec,
    see mlfcommon.filter.load_filter), size_max (cap on the filter's size, in units of the base clip), record
    (development dataset only: keep every event + virtual base-rule trade), tag (free label)."""
    defaults = {"base": "T5", "base_params": {}, "filter": {"builtin": "accept_all"}, "size_max": 1.0,
                "record": False, "tag": ""}

    def on_reset(self):
        self.base = make_strategy({"name": self.p("base"), "params": dict(self.p("base_params"))})
        if not isinstance(self.base, Taker) or self.base.name not in ("T3", "T4", "T5"):
            raise ValueError("MLF wraps the takers T3, T4, T5")
        self.base.reset(self.info)
        self.clip0 = int(self.base.p("clip_lots"))
        self.ctx = ContextRecorder()
        self.filter = load_filter(self.p("filter"), random.Random(self.rng.getrandbits(64)))
        self.filter.reset({"seed": self.info.seed, "duration_s": self.info.duration_ns / 1e9, "base": self.base.name,
                           "fees": FEES, "clip_lots": self.clip0})
        self._orig_signal = self.base.signal
        self.base.signal = self._gated
        self.n_events = self.n_accept = 0
        self.size_sum = 0.0
        self.records: list = []
        self.vopen: list = []
        self.trade = None
        self.mt: ManagedTrade | None = None
        self.mstats = {"managed": 0, "passive_entries": 0, "entry_fill_sum": 0.0, "converted": 0}

    # ---- decision ------------------------------------------------------------------------------------------
    def _gated(self, obs):
        d = self._orig_signal(obs)
        if not d:
            return 0
        b = self.base
        sig = base_signal_stat(b, obs)
        x = event_features(obs, b.name, sig)
        eid = self.n_events
        self.n_events += 1
        ev = SignalEvent(b.name, obs.t, d, x, sig, self.clip0, obs.book, self.ctx, eid)
        out = self.filter.decide(ev)
        dec = as_decision(out)
        size = float(dec.size if dec is not None else out)
        size = 0.0 if size != size else min(max(size, 0.0), float(self.p("size_max")))
        lots = int(round(size * self.clip0))
        if self.p("record"):
            self._record(ev, obs, size)
        if lots < 1:
            b.t_free = obs.t + int(b.p("lockout_s") * S)
            return 0
        if dec is not None and not dec.is_default:
            self.n_accept += 1
            self.size_sum += lots / self.clip0
            self.mt = ManagedTrade(self, ev, dec, lots)
            self._mt_new = True
            b.t_free = 2 ** 62                       # the base waits; released when the managed trade ends
            self.mstats["managed"] += 1
            self.mstats["passive_entries"] += dec.entry == "passive"
            return 0
        b.params["clip_lots"] = lots
        self.n_accept += 1
        self.size_sum += lots / self.clip0
        self.trade = {"eid": eid, "side": d, "fills": []}
        return d

    def on_step(self, obs):
        self.ctx.update(obs)
        self._outcomes(obs)
        self._mt_new = False
        busy = self.mt is not None
        acts = self.base.on_step(obs)          # base state (e.g. T4's g, T5's EWMAs) is updated first, as in the base
        if busy:
            acts = list(acts) + self.mt.step(obs)
            if self.mt.done:
                self._mt_end(obs)
        elif self._mt_new:
            acts = list(acts) + self.mt.start(obs)
        if self.p("record") and self.vopen:
            self._virtual(obs)
        return acts

    def _mt_end(self, obs):
        mt = self.mt
        if mt.stats["passive_entry"]:
            self.mstats["entry_fill_sum"] += mt.stats["entry_filled"]
        self.mstats["converted"] += mt.stats["converted"]
        out = outcome(self.base.name, mt.ev.event_id, mt.side, mt.fills)
        if out is not None:
            self.filter.on_outcome(out)
        self.base.t_free = obs.t + int(self.base.p("lockout_s") * S)
        self.mt = None

    # ---- realised outcomes (stateful filters) ----------------------------------------------------------------
    def _outcomes(self, obs):
        tr = self.trade
        if tr is None:
            return
        for f in obs.fills:
            tr["fills"].append(f)
        if obs.pos == 0 and not any(o.price is None for o in obs.open_orders.values()):
            fl = tr["fills"]
            if not fl:
                if self.base.side == 0:            # entry never filled: no outcome
                    self.trade = None
                return
            out = outcome(self.base.name, tr["eid"], tr["side"], fl)
            if out is None:
                return
            self.filter.on_outcome(out)
            self.trade = None

    # ---- development dataset ---------------------------------------------------------------------------------
    def _record(self, ev, obs, size):
        p_in = walk_price(obs.book, ev.side, self.clip0)
        r = {"eid": ev.event_id, "base": ev.base, "t_ns": ev.t_ns, "bar_k": ev.t_ns // 100_000_000, "side": ev.side,
             "size": size, "x": ev.x, "mid": obs.book.mid if obs.book.two_sided else math.nan,
             "p_in": p_in, "p_out": math.nan, "t_out_ns": -1, "exit": ""}
        self.records.append(r)
        self.vopen.append(r)

    def _virtual(self, obs):
        H = self.base.p("H_s") * S
        keep = []
        for r in self.vopen:
            if obs.t <= r["t_ns"] or not obs.book.two_sided:
                keep.append(r)
                continue
            why = "H" if obs.t - r["t_ns"] >= H else ("cond" if self.base.exit_now(obs, r["side"]) else "")
            if not why:
                keep.append(r)
                continue
            r["p_out"] = walk_price(obs.book, -r["side"], self.clip0)
            r["t_out_ns"] = obs.t
            r["exit"] = why
        self.vopen = keep

    @property
    def summary(self) -> dict:
        m = self.mstats
        return {"events": self.n_events, "accepted": self.n_accept,
                "accept_rate": self.n_accept / self.n_events if self.n_events else float("nan"),
                "mean_size": self.size_sum / self.n_accept if self.n_accept else float("nan"),
                "managed": m["managed"], "passive_entries": m["passive_entries"],
                "passive_entry_fill": (m["entry_fill_sum"] / m["passive_entries"]) if m["passive_entries"]
                else float("nan"),
                "converted": m["converted"]}
