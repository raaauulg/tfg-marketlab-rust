#!/usr/bin/env python3
"""apply_v2c.py : turn a MarketLab v1.0 config into the v1.1 (B1 = V2c) config.

    apply_v2c.py IN_CFG.yaml OUT_CFG.yaml      (copies IN_CFG.yaml.ext.yaml next to OUT_CFG.yaml unchanged)

v1.1 = v1.0 population + 10 V11HftArb agents (PREREG V2, variant c): latency profile "hft" (inbound lognormal median 1 ms,
sigma 0.4; outbound lognormal median 5 ms, sigma 0.5), theta 2.5 bp, 100k USDT orders, max inventory 300k USDT.
Identical to rust/v11/b0.py hft_hook(5, 2.5, extra={order_notional: 1e5, max_inventory_notional: 3e5}). Run with the
marketlab-v11 binary (crate rust/marketlab-v11). Without this block the binary reproduces v1.0 bit for bit.
"""
import shutil
import sys
from pathlib import Path

import yaml

HFT_LATENCY = {"inbound": {"dist": "lognormal", "median": "1ms", "sigma": 0.4},
               "outbound": {"dist": "lognormal", "median": "5ms", "sigma": 0.5}}
HFT_GROUP = {"name": "hft", "type": "V11HftArb", "count": 10, "latency": "hft",
             "initial_balance": {"quote": 2_000_000, "base_notional": 2_000_000},
             "params": {"theta_bp": 2.5, "exit_bp": 0.25, "order_notional": 100000.0, "max_inventory_notional": 300000.0,
                        "skew_bp": 1.25, "basis_half_life_s": 60, "warmup_s": 60, "min_interval_ms": 50}}


def apply(cfg: dict) -> dict:
    assert not any(g.get("type") == "V11HftArb" for g in cfg["population"]), "already a v1.1 config"
    cfg["latency"]["profiles"]["hft"] = HFT_LATENCY
    cfg["population"].append(HFT_GROUP)
    return cfg


if __name__ == "__main__":
    src, dst = Path(sys.argv[1]), Path(sys.argv[2])
    cfg = apply(yaml.safe_load(src.read_text()))
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(yaml.safe_dump(cfg, sort_keys=False, width=1000))
    ext = Path(str(src) + ".ext.yaml")
    if ext.exists():
        shutil.copyfile(ext, str(dst) + ".ext.yaml")
