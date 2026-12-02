"""StrategyHost: the only object an environment talks to. It turns wire observations into `Obs`, keeps the
order tracker and the feature pipeline, calls the strategy, applies the end-of-window liquidation, records the
session log and can load/unload strategies or queue injected events between steps (dashboard use)."""
from __future__ import annotations

from .strategy import Strategy
from ..env.perp import PerpVenue
from .types import Book, Fill, Market, Obs, OpenOrder, PerpMarket, Report, SessionInfo, to_wire, CancelAll

LIQ_LEAD_NS = 5_000_000_000   # flatten starts 5 s before the end of the window, in every environment


class OrderTracker:
    """Own orders and position from reports only (identical in every environment)."""

    def __init__(self):
        self.open: dict[str, OpenOrder] = {}
        self.pos = 0
        self.fills: list[Fill] = []
        self.n_rejects = 0

    def on_submit(self, w: list):
        """Update tracker state for an action sent to the environment (wire list)."""
        if w[0] == "L":
            self.open[w[1]] = OpenOrder(w[1], w[2], w[4], w[3], w[4])
        elif w[0] == "M":
            self.open[w[1]] = OpenOrder(w[1], w[2], w[3], None, w[3])
        elif w[0] == "C":
            o = self.open.get(w[1])
            if o:
                o.cancel_sent = True
        elif w[0] == "X":
            for o in self.open.values():
                if o.price is not None:
                    o.cancel_sent = True

    def on_report(self, r: Report) -> Fill | None:
        """Apply an own-order report; returns the resulting `Fill` if it carried a quantity."""
        o = self.open.get(r.cid)
        if o is None:
            return None
        f = None
        if r.q:
            self.pos += o.side * r.q
            o.rem -= r.q
            f = Fill(r.t, r.cid, o.side, r.p, r.q, bool(r.mk))
            self.fills.append(f)
        if r.st == "ACCEPTED":
            o.live = True
        if r.st in ("FILLED", "CANCELED", "EXPIRED", "REJECTED") or o.rem <= 0:
            self.open.pop(r.cid, None)
            if r.st == "REJECTED":
                self.n_rejects += 1
        return f


class StrategyHost:
    """Runs one strategy for one session: `start(info)`, then `step(raw)` per observation (returns the wire reply), then
    `end()`. Owns the shared perp venue emulator (xover.env.perp). `liquidate`: flatten spot and perp positions from
    LIQ_LEAD_NS before the end (off for execution algorithms and for log playback). Actions are dropped (counted in
    `n_dropped`) while the market is closed (`can_trade` false) or the book invalid."""
    def __init__(self, strategy: Strategy | None, pipeline=None, log=None, liquidate: bool = True):
        self.strategy = strategy
        self.pipeline = pipeline
        self.log = log
        self.liquidate = liquidate
        self.pending_inject: list = []
        self.inj_results: list = []
        self.book = Book()

    # ---- runtime control (between steps) -------------------------------------------------------------------
    def load(self, strategy: Strategy):
        """Swap in a new strategy between steps (dashboard use); it is reset with the current session info."""
        self.strategy = strategy
        if self.info is not None:
            strategy.reset(self.info)
        if self.log:
            self.log.event(self.last_t, "load", strategy.spec)

    def unload(self):
        """Remove the strategy between steps; resting orders are cancelled at the next step."""
        if self.log and self.strategy:
            self.log.event(self.last_t, "unload", self.strategy.spec)
        self.strategy = None
        self._unloading = True

    def inject(self, event: dict):
        """Queue a market event (docs/fase2/PROTOCOL.md) to be sent with the next reply."""
        self.pending_inject.append(dict(event))

    # ---- session -------------------------------------------------------------------------------------------
    def start(self, info: SessionInfo):
        """Begin a session: resets tracker, perp venue, feature pipeline and strategy; writes the log header."""
        self.info = info
        self.tracker = OrderTracker()
        self.book = Book()
        self.last_t = 0
        self.n_steps = 0
        self.n_dropped = 0
        self._unloading = False
        self._liq_n = 0
        self.perp = PerpVenue()
        if self.pipeline is not None:
            self.pipeline.reset(info)
        if self.strategy is not None:
            self.strategy.reset(info)
        if self.log:
            self.log.header(info, self.strategy.spec if self.strategy else None)

    def build_obs(self, raw: dict) -> Obs:
        """Wire observation dict -> `Obs` (updates the book, order tracker and perp venue)."""
        b = raw.get("book")
        if b is not None:
            self.book = Book(b["b"], b["a"])
        fills = []
        reps = []
        for r in raw.get("rep", ()):
            rep = Report(r["cid"], r["st"], r["t"], r.get("rem", 0), r.get("q", 0), r.get("p"), r.get("mk", False),
                         r.get("why"))
            reps.append(rep)
            f = self.tracker.on_report(rep)
            if f:
                fills.append(f)
        if raw.get("inj"):
            self.inj_results.extend(raw["inj"])
        pp = raw.get("pp", ())
        pf = self.perp.on_prints(pp)
        return Obs(raw["step"], raw["t"], bool(raw.get("trade", True)), bool(raw.get("valid", True)), self.book,
                   raw.get("tr", ()), pp, reps, self.tracker.pos, self.tracker.open, fills,
                   perp_pos=self.perp.pos, perp_in_flight=self.perp.in_flight, perp_fills=pf)

    def step(self, raw: dict) -> dict:
        """Wire observation -> wire reply {"type": "act", "a": [...], optional "sleep_ns", "wake", "inj"}."""
        obs = self.build_obs(raw)
        if self.pipeline is not None:
            obs.features = self.pipeline.update(obs)
        return self.step_obs(obs)

    def step_obs(self, obs: Obs) -> dict:
        """Core of `step` for an already-built `Obs`: liquidation / unload / strategy call, perp routing, drop rules."""
        self.last_t = obs.t
        self.n_steps += 1
        acts: list = []
        sleep_ns, wake = 0, 0
        liq_t = self.info.duration_ns - LIQ_LEAD_NS
        if self.liquidate and obs.t >= liq_t:
            acts = self._liquidation(obs)
        elif self._unloading:
            acts = [CancelAll()] if obs.open_orders else []
            self._unloading = False
        elif self.strategy is not None:
            acts = self.strategy.on_step(obs) or []
            sleep_ns, wake = self.strategy.sleep_ns, self.strategy.wake_mask
            if sleep_ns and self.liquidate:
                sleep_ns = min(sleep_ns, max(0, liq_t - obs.t))
        wire = []
        # perp leg: shared emulator, gated on can_trade only (the spot book's `valid` flag exists only in real tapes
        # and must not create a real-vs-sim asymmetry on the perp leg)
        pm = []
        if obs.can_trade:
            rest = []
            for a in acts:
                if isinstance(a, PerpMarket):
                    w = to_wire(a)
                    self.perp.submit(w[1], w[2], w[3], obs.t)
                    pm.append(w)
                else:
                    rest.append(a)
            acts = rest
        if obs.can_trade and obs.valid:
            for a in acts:
                w = to_wire(a)
                self.tracker.on_submit(w)
                wire.append(w)
        elif acts:
            self.n_dropped += len(acts)
        reply = {"type": "act", "a": wire}
        if sleep_ns:
            reply["sleep_ns"] = int(sleep_ns)
            reply["wake"] = int(wake)
        if self.pending_inject:
            reply["inj"] = self.pending_inject
            self.pending_inject = []
        if self.log and (wire or pm or "inj" in reply):
            self.log.step(obs.step, obs.t, pm + wire, reply.get("inj"))
        return reply

    def _liquidation(self, obs: Obs) -> list:
        """Cancel every resting order, then flatten with market orders once no market order is in flight."""
        out = []
        if any(o.price is not None and not o.cancel_sent for o in obs.open_orders.values()):
            out.append(CancelAll())
        in_flight = any(o.price is None for o in obs.open_orders.values())
        if obs.pos != 0 and not in_flight:
            self._liq_n += 1
            out.append(Market(f"liq{self._liq_n}", -1 if obs.pos > 0 else 1, abs(obs.pos)))
        if obs.perp_pos != 0 and obs.perp_in_flight == 0:
            self._liq_n += 1
            out.append(PerpMarket(f"pliq{self._liq_n}", -1 if obs.perp_pos > 0 else 1, abs(obs.perp_pos)))
        return out

    def end(self):
        """Close the session log."""
        if self.log:
            self.log.close(self.n_steps)
