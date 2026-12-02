"""Example v2 filter: decides per event the size, the exit rule and the execution of each leg (mlfcommon.actions).

- strong signals (|sig| >= params.strong): market entry, base exit rule;
- the rest: passive entry joining the touch (TTL params.ttl_s, dropped on expiry), barrier exit (tp/sl in bp, vertical
  barrier hold_s), passive exit with conversion to market after exit_ttl_s;
- optional model-driven exit: on_position closes when the mid return falls below -params.cut_bp.
"""
from mlfcommon.actions import Decision
from mlfcommon.filter import SignalFilter


class PassiveBarrier(SignalFilter):
    name = "example_v2"

    def decide(self, ev):
        p = self.params
        if abs(ev.sig) >= p.get("strong", 1e9):
            return 1.0                                            # v1 path: the base trade unchanged
        return Decision(size=1.0, hold_s=p.get("hold_s", 5.0), exit=p.get("exit", "barrier"),
                        tp_bp=p.get("tp_bp", 2.0), sl_bp=p.get("sl_bp", 2.0),
                        entry="passive", entry_ttl_s=p.get("ttl_s", 2.0), entry_expiry="cancel",
                        exit_exec="passive", exit_ttl_s=p.get("exit_ttl_s", 1.0))

    def on_position(self, pv):
        return pv.ret_bp <= -self.params.get("cut_bp", 1e9)
