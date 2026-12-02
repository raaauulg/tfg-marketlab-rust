"""Deep signal filter for the mlfilter harness (track1-deep).

Self-contained on purpose: it imports only numpy, torch and the common harness (mlfcommon), and loads ONE traced
TorchScript artifact (scaler + model + decision constants, see mlf1.models.Exported) whose sha256 is pinned in the
filter spec. The side-canonicalisation below is a copy of mlf1.data (tests/test_equiv.py asserts they agree) so
that a change in the development code can never alter a frozen filter.

spec = {"module": "/abs/.../filter_deep.py", "sha256": "...", "class": "DeepFilter",
        "params": {"ctx_s": 10.0, "size_max": 1.0},
        "artifacts": {"model": {"path": "/abs/.../model.pt", "sha256": "..."},
                      "meta":  {"path": "/abs/.../meta.json", "sha256": "..."}}}
"""
from __future__ import annotations

import json
import os
import time

import numpy as np

os.environ.setdefault("OMP_NUM_THREADS", "1")
import torch  # noqa: E402

torch.set_num_threads(1)

from mlfcommon.actions import Decision  # noqa: E402
from mlfcommon.data import ctx_matrix  # noqa: E402
from mlfcommon.events import FEATURES  # noqa: E402
from mlfcommon.filter import SignalFilter  # noqa: E402

H_S = (1.0, 5.0, 10.0, 30.0, 60.0)        # horizons of the alpha term-structure heads (mlf1.data.H_S)

_SIGNED = {"imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60", "ret300",
           "gap03", "gap1", "sig", "ofi_z05", "ti1", "ti900", "ret900", "gap05", "gap2"}
_LOG1P = ("depth5_bid", "depth5_ask", "aq_rel", "bq_rel")
_IDX = {f: i for i, f in enumerate(FEATURES)}
_SIGNED_IDX = np.array([_IDX[f] for f in _SIGNED])
_SWAP_IDX = [(_IDX["aq_rel"], _IDX["bq_rel"]), (_IDX["depth5_bid"], _IDX["depth5_ask"])]
_LOG_IDX = np.array([_IDX[f] for f in _LOG1P])
_CTX_SIGNED = np.array([0, 4, 5, 9])          # ret_bp, imb1, imb5, perp_gap_bp in mlfcommon.data.CTX_CHANNELS
_CTX_SWAP = [(2, 3), (6, 7)]                  # log_bq<->log_aq, log_buy<->log_sell


def canon_tab(x: np.ndarray, side: int) -> np.ndarray:
    v = np.array(x, dtype=np.float64, copy=True)
    if side < 0:
        v[_SIGNED_IDX] *= -1.0
        for i, j in _SWAP_IDX:
            v[i], v[j] = v[j], v[i]
    v[_LOG_IDX] = np.log1p(np.maximum(v[_LOG_IDX], 0.0))
    return v.astype(np.float32)


def canon_ctx(M: np.ndarray, side: int) -> np.ndarray:
    if side < 0:
        M = M.copy()
        M[:, _CTX_SIGNED] *= -1.0
        for i, j in _CTX_SWAP:
            tmp = M[:, i].copy()
            M[:, i] = M[:, j]
            M[:, j] = tmp
    return M


class DeepFilter(SignalFilter):
    name = "deep"

    def __init__(self, params, artifacts, rng):
        super().__init__(params, artifacts, rng)
        self.meta = json.loads(open(artifacts["meta"]).read()) if "meta" in artifacts else {}
        if self.meta.get("features") and tuple(self.meta["features"]) != tuple(FEATURES):
            raise ValueError("filter artifact was trained on another FEATURES vector")
        self.model = torch.jit.load(str(artifacts["model"]), map_location="cpu")
        self.model.eval()
        self.ctx_bars = int(self.meta.get("ctx_bars", round(float(params.get("ctx_s", 10.0)) * 10)))
        self.size_max = float(params.get("size_max", self.meta.get("size_max", 1.0)))
        self.policy = str(params.get("policy", self.meta.get("policy", "base")))      # "base" | "ts"
        self.ts_margin = float(params.get("ts_margin", self.meta.get("ts_margin", 0.0) or 0.0))
        self.taker_bp = float(params.get("taker_bp", 2.3))
        self.lat_ns: list = []
        self.n_calls = 0
        self.n_ts = 0

    def reset(self, session):
        self.n_calls = 0
        self.lat_ns = []

    def decide(self, ev) -> float:
        t0 = time.perf_counter_ns()
        tab = torch.from_numpy(canon_tab(ev.x, ev.side)[None, :])
        if self.ctx_bars > 0:
            M = ctx_matrix(ev.context(self.ctx_bars / 10.0))
            ctx = torch.from_numpy(np.ascontiguousarray(canon_ctx(M, ev.side))[None, :, :])
        else:
            ctx = torch.zeros(1, 1, 11)
        with torch.no_grad():
            mu, sigma, p, size, mu_h = self.model(tab, ctx)
        self.n_calls += 1
        if self.policy == "ts" and mu_h.shape[1] == len(H_S):
            edge = mu_h[0].numpy() - 2.0 * self.taker_bp
            j = int(np.argmax(edge))
            self.lat_ns.append(time.perf_counter_ns() - t0)
            if edge[j] > self.ts_margin and edge[j] == edge[j]:
                self.n_ts += 1
                return Decision(size=min(1.0, self.size_max), hold_s=H_S[j], exit="time", entry="market",
                                exit_exec="market")
            return 0.0
        s = float(size[0])
        s = 0.0 if s != s else min(max(s, 0.0), self.size_max)
        self.lat_ns.append(time.perf_counter_ns() - t0)
        return s

    def latency_summary(self) -> dict:
        if not self.lat_ns:
            return {}
        a = np.asarray(self.lat_ns, dtype=np.float64) / 1e6
        return {"calls": int(len(a)), "p50_ms": float(np.percentile(a, 50)), "p95_ms": float(np.percentile(a, 95)),
                "p99_ms": float(np.percentile(a, 99)), "mean_ms": float(a.mean())}
