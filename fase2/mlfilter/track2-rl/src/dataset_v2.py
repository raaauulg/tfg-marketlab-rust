"""Development dataset v2: harness features (events.parquet, 31 FEATURES) joined with the v2 arm labels.

Output runs/dataset/dev_v2.npz with the same keys the bandit code expects:
  X (n, d) float32, g (n, A) gross bp of ref, u_mk / u_tk (n, A) maker / taker notional units, kx (n, A) free-again
  step, filled (n, A), meta (n, 7) = [win, day, k, sig, side, strength, t_s], info (features, arms, tokens).
Directional features are oriented by the signal side (x * side); non-directional ones are kept as they are.

    python src/dataset_v2.py [--labels-dir runs/labels_v2] [--out runs/dataset/dev_v2.npz]
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common as C  # noqa: E402
from labels_v2 import ARM_NAMES_V2  # noqa: E402

PARQUET = C.EVENTS_PARQUET
OUT = C.RUNS / "dataset" / "dev_v2.npz"
DIRECTIONAL = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60",
               "ret300", "gap03", "gap1", "sig", "ofi_z05", "ti1", "ti900", "ret900", "gap05", "gap2")
NONDIR = ("vol", "spread", "vpin", "imb1_abs", "aq_rel", "bq_rel", "depth5_bid", "depth5_ask", "n_bars", "t_s")


def features(df) -> tuple[np.ndarray, list]:
    side = df["side"].to_numpy(np.float32)[:, None]
    Xd = df[[f"f_{c}" for c in DIRECTIONAL]].to_numpy(np.float32) * side
    Xn = df[[f"f_{c}" for c in NONDIR]].to_numpy(np.float32)
    # queue on the signal side vs the other side (relative to their 10 s medians), depth on signal side
    own_q = np.where(side[:, 0] > 0, df["f_bq_rel"], df["f_aq_rel"]).astype(np.float32)
    opp_q = np.where(side[:, 0] > 0, df["f_aq_rel"], df["f_bq_rel"]).astype(np.float32)
    own_d = np.where(side[:, 0] > 0, df["f_depth5_bid"], df["f_depth5_ask"]).astype(np.float32)
    opp_d = np.where(side[:, 0] > 0, df["f_depth5_ask"], df["f_depth5_bid"]).astype(np.float32)
    base = df["base"].to_numpy()
    ex = np.stack([own_q, opp_q, np.log1p(own_d), np.log1p(opp_d), np.abs(df["f_sig"].to_numpy(np.float32)),
                   (base == "T3").astype(np.float32), (base == "T4").astype(np.float32), (base == "T5").astype(np.float32)], axis=1)
    names = [f"{c}_dir" for c in DIRECTIONAL] + list(NONDIR) + ["own_q_rel", "opp_q_rel", "log_own_depth5", "log_opp_depth5",
                                                             "abs_sig", "is_T3", "is_T4", "is_T5"]
    return np.concatenate([Xd, Xn, ex], axis=1), names


def build(out: Path = OUT, labels_dir: Path | None = None) -> dict:
    import pandas as pd
    labels_dir = labels_dir or (C.RUNS / "labels_v2")
    toks = sorted(p.stem for p in labels_dir.glob("*.npz"))
    df = pd.read_parquet(PARQUET)
    df = df[df["window"].isin(toks)].reset_index(drop=True)
    Xs, gs, mks, tks, kxs, fls, metas = [], [], [], [], [], [], []
    names = None
    for wi, tok in enumerate(toks):
        z = np.load(labels_dir / f"{tok}.npz", allow_pickle=False)
        lab = pd.DataFrame({"base": z["base"].astype(str), "eid": z["eid"], "_i": np.arange(len(z["eid"]))})
        d = df[df["window"] == tok].merge(lab, on=["base", "eid"], how="inner")
        d = d.sort_values(["t_ns", "base"]).reset_index(drop=True)
        ii = d["_i"].to_numpy()
        X, names = features(d)
        Xs.append(X)
        gs.append(z["gross"][ii]); mks.append(z["u_mk"][ii]); tks.append(z["u_tk"][ii]); kxs.append(z["k_end"][ii]); fls.append(z["filled"][ii])
        sig = d["base"].map({"T3": 0, "T4": 1, "T5": 2}).to_numpy()
        k = (d["t_ns"].to_numpy() // 100_000_000).astype(np.int64)
        metas.append(np.stack([np.full(len(d), wi), np.full(len(d), int(tok[:8])), k, sig, d["side"].to_numpy(),
                               d["f_sig"].to_numpy(), k / 10.0], axis=1).astype(np.float64))
    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez(out, X=np.concatenate(Xs), g=np.concatenate(gs), u_mk=np.concatenate(mks), u_tk=np.concatenate(tks),
             kx=np.concatenate(kxs), filled=np.concatenate(fls), meta=np.concatenate(metas),
             info=np.frombuffer(json.dumps({"features": names, "arms": ARM_NAMES_V2, "tokens": toks,
                                            "meta_cols": ["win", "day", "k", "sig", "side", "strength", "t_s"]}).encode(), dtype=np.uint8))
    return {"n": int(sum(len(x) for x in Xs)), "windows": len(toks), "path": str(out)}


def load(path: Path = OUT) -> dict:
    z = np.load(path, allow_pickle=False)
    d = {k: z[k] for k in ("X", "g", "u_mk", "u_tk", "kx", "filled", "meta")}
    d["info"] = json.loads(bytes(z["info"]).decode())
    return d


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--labels-dir", default=str(C.RUNS / "labels_v2"))
    ap.add_argument("--out", default=str(OUT))
    a = ap.parse_args()
    print(json.dumps(build(Path(a.out), Path(a.labels_dir))))
