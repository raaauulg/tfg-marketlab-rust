"""R3 environment: the MarketLab v1.0 simulation (v1.1 binary + v1.0 window config, hash-identical) driven in
lock-step through the `XoverBridge` agent of the Rust crate `fase2/xover/bridge` (protocol: docs/fase2/PROTOCOL.md).

`BridgeEnv(window).run(host)`: writes the window config plus one bridge group, opens a Unix socket, starts
`xover-r3 sim run`, answers every observation with the host's actions, then reads the run outputs.
`mode="observe"` (no host) is the R3-shadow run: same timers and subscriptions, no orders, full tape recorded.

Environment variables (all optional):
  XOVER_R3_BIN         bridge binary (default: <repo>/target/release/xover-r3, built with `cargo build --release`)
  XOVER_CFG_DIR        per-window v1.0 configs `cfg_<window>.yaml` + `cfg_<window>.yaml.ext.yaml` in the public format
                       (behaviour sidecar `schema: marketlab-behaviours/1`; see configs/c99h1/ of the repository);
                       default: $XOVER_DATA/configs
  XOVER_REPLAY_DIR     directory exported to the simulator as MARKETLAB_REPLAY_DIR (reference perp feed);
                       default: $XOVER_DATA/replay
  XOVER_SIM_CWD        working directory of the simulator process (relative paths inside the configs resolve here;
                       default: the repository root)
  XOVER_CPU_WRAPPER    command prefix used to throttle the simulator process, e.g. `nice -n 19`
                       (default: none; see tools/cpu_wrapper.sh)
"""
from __future__ import annotations

import hashlib
import json
import os
import shlex
import shutil
import socket
import struct
import subprocess
import time
import uuid
from pathlib import Path

import numpy as np
import yaml

from ..sdk.types import SessionInfo
from .base import Environment, RunResult

from ..campaign.study import DATA, ROOT

REPO = Path(__file__).resolve().parents[4]               # <repo>/fase2/xover/xover/env/bridge.py -> <repo>
BIN = Path(os.environ.get("XOVER_R3_BIN") or REPO / "target/release/xover-r3")
CPU = shlex.split(os.environ.get("XOVER_CPU_WRAPPER", ""))   # optional command prefix; empty = no wrapper
A_SRC = Path(os.environ.get("XOVER_SIM_CWD") or REPO)
CFG_DIR = Path(os.environ.get("XOVER_CFG_DIR") or DATA / "configs")
REPLAY_DIR = Path(os.environ.get("XOVER_REPLAY_DIR") or DATA / "replay")
SCRATCH = ROOT / "scratch"


def window_config(window: str, bridge_params: dict, out_dir: Path, latency_ms: float | None = 2.0) -> Path:
    """v1.0 config of the window + one XoverBridge group. Sidecar copied byte for byte.
    latency_ms: the bridge group's latency profile is CONSTANT (inbound = outbound = latency_ms), so order latency
    equals R2's fixed latency and the perp (REFERENCE_TRADES) delivery delay is deterministic; with the bridge's
    release rule (print visible at stamp + perp_latency_ms > latency_ms) the strategy sees the perp exactly as in
    R1/R2 (ADR-0009). The profile draws from the bridge group's own RNG streams, so no other agent is affected.
    None = the v1.0 "default" lognormal profile (median 2 ms, sigma 0.4)."""
    src = CFG_DIR / f"cfg_{window}.yaml"
    cfg = yaml.safe_load(src.read_text())
    prof = "default"
    if latency_ms is not None:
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


def sha256_file(p: Path) -> str:
    """Hex sha256 of a file (used to pin the bridge binary and the frozen calibration)."""
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


class BridgeEnv(Environment):
    """R3 environment for one window/seed: `run(host)` plays the strategy against the live MarketLab simulation,
    `run_shadow()` records the same run without own orders (R3-shadow). `grid_ms` = decision interval,
    `start_s` = first tradable instant, `depth` = book levels sent, `trade_latency_ms` / `perp_latency_ms` =
    public-trade and perp-print visibility delays, `latency_ms` = constant order latency (None = v1.0 default profile),
    `keep` = "light" (delete raw tape after the run) or "all", `work` = scratch directory of the run."""
    name = "R3"

    def __init__(self, window: str, seed: int, duration_s: int = 21600, grid_ms: int = 100, start_s: int = 600,
                 depth: int = 20, trade_latency_ms: int = 10, perp_latency_ms: int = 100, keep: str = "light",
                 work: Path | None = None, binary: Path = BIN, use_cpu_wrapper: bool = True, name: str = "R3",
                 latency_ms: float | None = 2.0):
        self.latency_ms = latency_ms
        self.window, self.seed, self.duration_s = window, seed, duration_s
        self.grid_ms, self.start_s, self.depth = grid_ms, start_s, depth
        self.trade_lat, self.perp_lat = trade_latency_ms, perp_latency_ms
        self.keep = keep
        self.work = Path(work) if work else SCRATCH / "r3" / f"{window}_{uuid.uuid4().hex[:8]}"
        self.binary = Path(binary)
        self.use_cpu = use_cpu_wrapper
        self.name = name
        self.stats = {}

    def _params(self, mode: str, sock: str | None, record: str) -> dict:
        p = {"mode": mode, "grid_ms": self.grid_ms, "start_s": self.start_s, "depth_levels": self.depth,
             "record": record, "trade_latency_ms": self.trade_lat, "perp_latency_ms": self.perp_lat}
        if sock:
            p["socket"] = sock
        return p

    def _cmd(self, cfg: Path, out: Path):
        c = [str(self.binary), "sim", "run", "--config", str(cfg), "--seed", str(self.seed), "--duration",
             f"{self.duration_s}s", "--out", str(out), "--event-log", "hash-only"]
        return (CPU + c) if self.use_cpu else c

    def _env(self):
        e = {k: v for k, v in os.environ.items() if k != "MARKETLAB_EXT"}
        e["MARKETLAB_REPLAY_DIR"] = str(REPLAY_DIR)
        return e

    # ---- shadow ----------------------------------------------------------------------------------------------
    def run_shadow(self) -> Path:
        """Observe-mode run with the full tape; returns the run directory."""
        cfg = window_config(self.window, self._params("observe", None, "full"), self.work, self.latency_ms)
        out = self.work / "out"
        with open(self.work / "sim.log", "w") as lg:
            rc = subprocess.run(self._cmd(cfg, out), cwd=A_SRC, env=self._env(), stdout=lg, stderr=subprocess.STDOUT).returncode
        if rc != 0:
            raise RuntimeError(f"shadow run failed rc={rc}, see {self.work / 'sim.log'}")
        return next(out.iterdir())

    # ---- relay -----------------------------------------------------------------------------------------------
    def run(self, host) -> RunResult:
        """Run a whole session against the simulator; returns the RunResult."""
        it = self.session(host)
        for _ in it:
            pass
        return self.result

    def session(self, host):
        """Generator: yields after every decision step (lock-step handle for a dashboard / gym wrapper).
        Between two `next()` calls the simulation is paused inside the bridge's timer callback."""
        self.work.mkdir(parents=True, exist_ok=True)
        sp = SCRATCH / "s"
        sp.mkdir(parents=True, exist_ok=True)
        sock_path = str(sp / f"{uuid.uuid4().hex[:12]}.sock")
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        srv.listen(1)
        srv.settimeout(1.0)
        cfg = window_config(self.window, self._params("relay", sock_path, "light"), self.work, self.latency_ms)
        out = self.work / "out"
        info = SessionInfo(seed=self.seed, duration_ns=self.duration_s * 10**9, step_ns=self.grid_ms * 10**6,
                           start_ns=self.start_s * 10**9)
        host.start(info)
        lg = open(self.work / "sim.log", "w")
        t0 = time.time()
        proc = subprocess.Popen(self._cmd(cfg, out), cwd=A_SRC, env=self._env(), stdout=lg, stderr=subprocess.STDOUT)
        conn = None
        try:
            while conn is None:
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    if proc.poll() is not None:
                        raise RuntimeError(f"R3 run exited before connecting (rc={proc.returncode}), see {lg.name}")
            conn.settimeout(None)
            f = conn.makefile("rb", buffering=1 << 16)
            hello = _recv(f)
            assert hello and hello["type"] == "hello" and hello["protocol"] == 1, hello
            n_ipc = 0
            t_py = 0.0
            while True:
                msg = _recv(f)
                if msg is None:
                    break
                a = time.perf_counter()
                reply = host.step(msg)
                t_py += time.perf_counter() - a
                _send(conn, reply)
                n_ipc += 1
                yield msg
            rc = proc.wait()
            if rc != 0:
                raise RuntimeError(f"R3 run failed rc={rc}, see {lg.name}")
        finally:
            if proc.poll() is None:
                proc.kill()
            lg.close()
            srv.close()
            if conn:
                conn.close()
            if os.path.exists(sock_path):
                os.unlink(sock_path)
        host.end()
        self.stats = {"wall_s": time.time() - t0, "ipc_frames": n_ipc, "python_s": t_py}
        self.result = self._collect(host, next(out.iterdir()))

    def _collect(self, host, run_dir: Path) -> RunResult:
        man = json.loads((run_dir / "manifest.json").read_text())
        xb = json.loads((run_dir / "xover_bridge.json").read_text())
        light = self._light(run_dir)
        res = RunResult(env=self.name, window=self.window, seed=self.seed,
                        strategy=host.strategy.spec if host.strategy else {}, fills=xb["fills"], end_pos=xb["pos"],
                        counters=xb["counters"],
                        market={"log_hash": man.get("log_hash"), "economic_hash": man.get("economic_hash"),
                                "event_count": man.get("event_count"), "light": str(light), "grid_ms": self.grid_ms,
                                "steps": xb["steps"], "ipc_steps": xb["ipc_steps"], "inj_fills": xb["inj_fills"]},
                        host={"steps": host.n_steps, "dropped": host.n_dropped, "rejects": host.tracker.n_rejects,
                              **self.stats},
                        inj_results=host.inj_results, perp_fills=host.perp.fills, perp_pos=host.perp.pos)
        if self.keep != "all":
            shutil.rmtree(run_dir / "tape", ignore_errors=True)
        return res

    def _light(self, run_dir: Path) -> Path:
        """Compact per-100 ms L1 and market volume of the run (markouts, turnover); raw tape files deleted after."""
        from ..tape.sim import read_light
        d = read_light(run_dir)
        l1 = d["l1"]
        tr = d["trades"]
        mkt = tr[tr[:, 4] == 0] if len(tr) else tr
        dst = self.work / "light.npz"
        np.savez_compressed(dst, l1=l1, mkt_volume=np.int64(mkt[:, 2].sum() if len(mkt) else 0),
                            n_trades=np.int64(len(mkt)))
        return dst
