"""One R3 run of the impact experiment (MarketLab v1.0 reference model C99H1 through the study-1 bridge binary).

Reuses, read-only, exactly what study 1 used for R3 (xover/xover/env/bridge.py):
  * binary  /data/scratch-operator/xover/rust/target/release/xover-r3 (sha256 778ac4d1...5daa52),
  * window config val-v1-full/cfg/cfg_<window>.yaml (+ .ext.yaml sidecar copied byte for byte) plus one XoverBridge
    group with the constant 2 ms latency profile and the same bridge params (grid 100 ms, start 600 s, depth 20,
    trade latency 10 ms, perp latency 100 ms),
  * cwd = c99h1-work/a-src, MARKETLAB_REPLAY_DIR = val-v1-full/replay.
The only difference with study 1 is the controller on the Python side of the socket: instead of a StrategyHost
answering every 100 ms, a minimal controller sleeps until the insertion instant, executes ONE parent order and then
sleeps until the end (sleeping changes no simulated event: the bridge simply skips the IPC).

Usage: python -I r3_driver.py PLAN.json      (PLAN keys: see main()).  Writes <out>.json and <out>.npz.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import time
import uuid
from pathlib import Path

import numpy as np
import yaml

XOVER = Path("/data/scratch-operator/xover")
BIN = XOVER / "rust/target/release/xover-r3"
A_SRC = Path("/data/scratch-operator/rustport/c99h1-work/a-src")
CFG_DIR = Path("/data/scratch-operator/val-v1-full/cfg")
REPLAY_DIR = Path("/data/scratch-operator/val-v1-full/replay")
S = 1_000_000_000
STEP = 100_000_000
FAR = 10 ** 15            # "sleep until the end"


def sealed_guard(window: str):
    # Seal: BTCUSDT on or after 2026-11-08 is never read (the config of a window reads the perp of its day and the day
    # before). Only windows strictly before 2026-11-07T18Z are accepted.
    if not (window[:8] <= "20261107" and window != "20261107T18Z") or not window.startswith("2026"):
        raise SystemExit(f"window {window} not allowed by the seal")


def window_config(window: str, bridge_params: dict, out_dir: Path, latency_ms: float = 2.0) -> Path:
    """Byte-for-byte the logic of xover.env.bridge.window_config (study 1)."""
    src = CFG_DIR / f"cfg_{window}.yaml"
    cfg = yaml.safe_load(src.read_text())
    prof = "xb_fixed"
    c = {"dist": "constant", "value": f"{int(round(latency_ms * 1000))}us"}
    cfg["latency"].setdefault("profiles", {})[prof] = {"inbound": dict(c), "outbound": dict(c)}
    cfg["population"].append({"name": "xbridge", "type": "XoverBridge", "count": 1, "latency": prof,
                              "initial_balance": {"quote": 50_000_000, "base_notional": 50_000_000},
                              "params": bridge_params})
    out_dir.mkdir(parents=True, exist_ok=True)
    dst = out_dir / f"cfg_{window}.yaml"
    dst.write_text(yaml.safe_dump(cfg, sort_keys=False, width=1000))
    shutil.copyfile(str(src) + ".ext.yaml", str(dst) + ".ext.yaml")
    return dst


def _send(conn, obj):
    b = json.dumps(obj, separators=(",", ":")).encode()
    conn.sendall(struct.pack(">I", len(b)) + b)


def _recv(f):
    h = f.read(4)
    if len(h) < 4:
        return None
    n = struct.unpack(">I", h)[0]
    return json.loads(f.read(n))


def act(a=(), sleep_ns=0):
    return {"type": "act", "a": list(a), "sleep_ns": int(sleep_ns), "wake": 0}


class Controller:
    """order = None (control run) or {mode: I|T, side: +1|-1, lots, t_ins_s, T_s, child_s, max_children}.
    Mode I ('inmediata', = study-1 E5): market order for the whole quantity at t_ins; whatever is left (the engine
    expires the unfilled rest of a market order when the opposite side runs out) is re-sent at the next 100 ms step
    until filled. Mode T (= study-1 E1, TWAP): child market orders every child_s seconds, cumulative target
    X*(j+1)/N; at T_s whatever remains is sent at once and then re-sent like mode I."""

    def __init__(self, order):
        self.o = order
        self.filled = 0
        self.inflight = {}        # cid -> remaining lots
        self.n_sent = 0
        self.book_at_ins = None
        self.l1_at_ins = None
        self.reports = []
        self.done = order is None
        self.t_last_fill = None
        self.final = False

    def _send_market(self, side, q, tag):
        self.n_sent += 1
        cid = f"{tag}{self.n_sent}"
        self.inflight[cid] = q
        return ["M", cid, side, int(q)]

    def step(self, m, last_book):
        t = m["t"]
        for r in m.get("rep", []):
            self.reports.append(r)
            cid = r["cid"]
            if r.get("q"):
                self.filled += r["q"]
                self.t_last_fill = r["t"]
            if r["st"] in ("FILLED", "EXPIRED", "REJECTED", "CANCELED"):
                self.inflight.pop(cid, None)
            elif cid in self.inflight:
                self.inflight[cid] = r["rem"]
        if self.o is None:
            return act(sleep_ns=FAR)
        o = self.o
        t0 = int(round(o["t_ins_s"] * S))
        if t < t0:
            return act(sleep_ns=t0 - t)
        X, side = o["lots"], o["side"]
        if self.book_at_ins is None:
            self.book_at_ins = last_book
        if self.done:
            return act(sleep_ns=FAR)
        if self.n_sent >= o.get("max_children", 2000):
            self.done = True
            return act(sleep_ns=FAR)
        infl = sum(self.inflight.values())
        rest = X - self.filled - infl
        if o["mode"] == "I" or self.final:
            if self.filled >= X:
                self.done = True
                return act(sleep_ns=FAR)
            if infl == 0 and rest > 0:
                return act([self._send_market(side, rest, "c")], sleep_ns=STEP)
            return act(sleep_ns=STEP)
        # TWAP
        el = t - t0
        T, c = int(o["T_s"] * S), int(o["child_s"] * S)
        n = T // c
        if el >= T:
            self.final = True
            if infl == 0 and rest > 0:
                return act([self._send_market(side, rest, "f")], sleep_ns=STEP)
            if self.filled >= X:
                self.done = True
                return act(sleep_ns=FAR)
            return act(sleep_ns=STEP)
        j = el // c
        tgt = min(X, (X * (j + 1)) // n)
        q = tgt - self.filled - infl
        nxt = t0 + (j + 1) * c
        if q > 0:
            return act([self._send_market(side, q, "c")], sleep_ns=min(nxt - t, STEP if infl else nxt - t))
        return act(sleep_ns=nxt - t)


def run(plan: dict) -> dict:
    window, seed, dur = plan["window"], int(plan["seed"]), int(plan["duration_s"])
    sealed_guard(window)
    out_base = Path(plan["out"])
    work = Path(plan["work"]) / uuid.uuid4().hex[:8]   # short: AF_UNIX path limit
    work.mkdir(parents=True, exist_ok=True)
    sock_path = str(work / "b.sock")
    params = {"mode": "relay", "grid_ms": 100, "start_s": 600, "depth_levels": 20, "record": plan.get("record", "light"),
              "trade_latency_ms": 10, "perp_latency_ms": 100, "socket": sock_path}
    cfg = window_config(window, params, work)
    out = work / "out"
    cmd = [str(BIN), "sim", "run", "--config", str(cfg), "--seed", str(seed), "--duration", f"{dur}s", "--out", str(out),
           "--event-log", "hash-only"]
    env = {k: v for k, v in os.environ.items() if k != "MARKETLAB_EXT"}
    env["MARKETLAB_REPLAY_DIR"] = str(REPLAY_DIR)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    srv.listen(1)
    srv.settimeout(1.0)
    ctl = Controller(plan.get("order"))
    t_wall = time.time()
    lg = open(work / "sim.log", "w")
    proc = subprocess.Popen(cmd, cwd=A_SRC, env=env, stdout=lg, stderr=subprocess.STDOUT)
    conn = None
    n_ipc = 0
    last_book = None
    try:
        while conn is None:
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                if proc.poll() is not None:
                    raise RuntimeError(f"exited before connecting rc={proc.returncode}: {(work / 'sim.log').read_text()[-2000:]}")
        conn.settimeout(None)
        f = conn.makefile("rb", buffering=1 << 16)
        hello = _recv(f)
        assert hello and hello["type"] == "hello" and hello["protocol"] == 1, hello
        while True:
            m = _recv(f)
            if m is None:
                break
            if "book" in m:
                last_book = m["book"]
            _send(conn, ctl.step(m, last_book))
            n_ipc += 1
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(f"run failed rc={rc}: {(work / 'sim.log').read_text()[-2000:]}")
    finally:
        if proc.poll() is None:
            proc.kill()
        lg.close()
        srv.close()
        if conn:
            conn.close()
    wall = time.time() - t_wall
    rd = next(out.iterdir())
    man = json.loads((rd / "manifest.json").read_text())
    xb = json.loads((rd / "xover_bridge.json").read_text())
    td = rd / "tape"

    def rows(name, nc):
        p = td / name
        return np.fromfile(p, dtype="<i8").reshape(-1, nc) if p.exists() and p.stat().st_size else np.zeros((0, nc), np.int64)

    l1 = rows("l1.i64", 5)
    tr = rows("trades.i64", 5)
    o = plan.get("order")
    if o is not None and plan.get("trim_trades_s") is not None:
        tr = tr[tr[:, 0] >= int((o["t_ins_s"] - plan["trim_trades_s"]) * S)]
    arrays = {"l1": l1, "trades": tr}
    if plan.get("record") == "full":
        arrays["book"] = rows("book.i64", 4)
    np.savez_compressed(str(out_base) + ".npz", **arrays)
    summ = {"plan": plan, "binary_sha256": plan.get("binary_sha256"), "log_hash": man.get("log_hash"),
            "economic_hash": man.get("economic_hash"), "event_count": man.get("event_count"),
            "fills": xb["fills"], "pos": xb["pos"], "counters": xb["counters"], "steps": xb["steps"],
            "ipc_steps": xb["ipc_steps"], "n_ipc": n_ipc, "wall_s": wall, "n_children": ctl.n_sent,
            "book_at_ins": ctl.book_at_ins, "reports": ctl.reports,
            "l1_sha256": hashlib.sha256(l1.tobytes()).hexdigest(), "manifest_keys": sorted(man.keys())}
    Path(str(out_base) + ".json").write_text(json.dumps(summ))
    if not plan.get("keep_run_dir"):
        shutil.rmtree(work, ignore_errors=True)
    return summ


def main():
    plan = json.loads(Path(sys.argv[1]).read_text())
    plans = plan if isinstance(plan, list) else [plan]
    for p in plans:
        if Path(p["out"] + ".json").exists():
            continue
        s = run(p)
        print(json.dumps({"out": p["out"], "wall_s": round(s["wall_s"], 1), "log_hash": s["log_hash"][:12],
                          "fills": len(s["fills"]), "pos": s["pos"]}), flush=True)


if __name__ == "__main__":
    main()
