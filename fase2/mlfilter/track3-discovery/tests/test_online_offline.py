"""Checks that the online filter (inside the MLF wrapper, 40 min R2 replay of one development window) computes
exactly the same feature vector as the offline path (bars + `derived`), and that the numba evaluator reproduces
`mlfcommon.cv.policy_pnl`.

    python -m pytest tests/test_online_offline.py      # or: python tests/test_online_offline.py
Requires the xover market tapes and the harness development set (not redistributed); skips cleanly when absent.
"""
from __future__ import annotations

import hashlib
import json
import sys
import tempfile
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from xover.campaign import study as XS  # noqa: E402
from xover.tape.tape import MarketTape  # noqa: E402
from mlfcommon import dataset as D  # noqa: E402
from mlfcommon import cv as CV  # noqa: E402
from mlfcommon.events import CTX_F32, CTX_F64  # noqa: E402

from t3d.features import ALL, CTX_S, SessionState, derived, full_vector  # noqa: E402
from t3d.rules import atom, And, to_json, evaluate  # noqa: E402
from t3d.evaluate import EventSet  # noqa: E402


class Probe:
    """Collects the vectors computed online (filled from the filter's `probe` list)."""
    rows = {}


def main():
    try:
        st = XS.load()
        w = D.dev_windows(st)[5]
        if not (XS.TAPES / f"{w['token']}.npz").exists():
            raise FileNotFoundError(f"tape {w['token']}.npz")
    except Exception as e:  # market data / harness development set not available
        import pytest
        pytest.skip(f"market data not available: {e!r}")
    tok, seed = w["token"], w["seed"]
    assert tok[:8] <= "20261015"
    tp = D.truncate(MarketTape.load(XS.TAPES / f"{tok}.npz"), 2400)
    # always-false rule (spread < 0): the filter abstains and the event stream is that of the dataset;
    # with params.probe the filter stores the full vector it computed online for every event
    rule = atom(ALL.index("spread"), "<", 0.0)
    art = {"base": "*", "rule": to_json(rule), "features": list(ALL), "size": 1.0, "version": 1}
    tmp = Path(tempfile.mkdtemp())
    ap = tmp / "rule.json"
    ap.write_text(json.dumps(art))
    mod = ROOT / "t3d" / "filter_rule.py"
    sha = lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
    spec = {"module": str(mod), "sha256": sha(mod), "class": "RuleFilter", "params": {"probe": True},
            "artifacts": {"rule": {"path": str(ap), "sha256": sha(ap)}}}
    recs, bars, hosts = D.run_record(tp, seed, "R2", spec)       # the three bases, one pass
    outs = {}
    for base, h in zip(("T3", "T4", "T5"), hosts):
        assert h.strategy.base.name == base
        Probe.rows[base] = h.strategy.filter.probe
        outs[base] = (recs[base], bars)
    for base in ("T3", "T4", "T5"):
        recs, bars = outs[base]
        on = Probe.rows[base]
        assert len(on) == len(recs), (base, len(on), len(recs))
        stt = SessionState()
        maxdiff = 0.0
        for (_eid, t_on, _side, v_on, _ok), r in zip(on, recs):
            assert t_on == r["t_ns"]
            k = r["bar_k"]
            n = int(round(CTX_S * 10))
            s = k + 1 - n
            ctx = {}
            for c in CTX_F64 + CTX_F32:
                a = bars[c][max(0, s): k + 1]
                if s < 0:
                    a = np.concatenate([np.full(-s, np.nan, a.dtype), a])
                ctx[c] = a
            ls, ld = stt.before(r["t_ns"], r["side"])
            stt.after(r["t_ns"], r["side"])
            bq, aq = float(bars["bid_qty"][k]), float(bars["ask_qty"][k])
            qs, qo = (bq, aq) if r["side"] > 0 else (aq, bq)
            v_off = full_vector(r["x"], derived(ctx, r["side"], r["x"], ls, ld, qs, qo), r["side"])
            both = np.isfinite(v_on) & np.isfinite(v_off)
            assert (np.isfinite(v_on) == np.isfinite(v_off)).all(), (base, ALL[int(np.argmax(np.isfinite(v_on) != np.isfinite(v_off)))])
            maxdiff = max(maxdiff, float(np.max(np.abs(v_on[both] - v_off[both]))) if both.any() else 0.0)
        print(f"{base}: {len(on)} eventos, max |online - offline| = {maxdiff:.3g}")
        assert maxdiff < 1e-9
    # numba evaluator vs the harness policy_pnl (T5, same labels)
    import pandas as pd
    recs, bars = outs["T5"]
    c = D.label(recs, bars, "T5")
    df = pd.DataFrame({"window": tok, "day": tok[:8], "base": "T5", "t_ns": c["t_ns"], "exec_hold_s": c["exec_hold_s"],
                       **{f"net_bp_{f}": c[f"net_bp_{f}"] for f in ("vip9", "retail", "lp_rebate", "zero")}})
    rng = np.random.default_rng(0)
    size = (rng.random(len(df)) < 0.3).astype(float)
    ref = CV.policy_pnl(df, size, fee="vip9")
    es = EventSet(np.zeros(len(df), np.int32), c["t_ns"], c["exec_hold_s"], c["net_bp_vip9"], c["exec_gross_bp"],
                  [tok], [tok[:8]])
    pnl, cnt = es.pnl(size > 0)
    print("harness policy_pnl:", float(ref["pnl_vip9"].iloc[0]), int(ref["accepted"].iloc[0]), "| numba:", float(pnl[0]), int(cnt[0]))
    assert abs(float(ref["pnl_vip9"].iloc[0]) - float(pnl[0])) < 1e-6 and int(ref["accepted"].iloc[0]) == int(cnt[0])
    print("OK")


def test_online_offline():
    main()


if __name__ == "__main__":
    main()
