"""Constants of mlfcommon.events (copied; verified by tests/test_shim.py)."""
BASES = ("T3", "T4", "T5")
VECTOR = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60", "ret300",
          "gap03", "gap1", "vol", "spread")
EXTRA = ("sig", "ofi_z05", "ti1", "ti900", "ret900", "gap05", "gap2", "vpin", "imb1_abs", "aq_rel", "bq_rel",
         "depth5_bid", "depth5_ask", "n_bars", "t_s")
FEATURES = tuple(VECTOR) + EXTRA
CTX_F64 = ("mid", "perp_last")
CTX_F32 = ("spread", "bid_qty", "ask_qty", "imb1", "imb5", "buy_vol", "sell_vol", "n_trades", "perp_n")
