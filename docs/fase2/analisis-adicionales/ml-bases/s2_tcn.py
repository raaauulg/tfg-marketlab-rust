"""Step 2 (track1 venv): predictions of the already trained track1 networks, inference only (no training).

Models: runs-gpu/t1-finals/artifacts/tcn10_cal_<base>_s0 (trained on D = calibration only; the models of track1's
single pilot look). Inference with track1's own `mlf1.pilot_eval.predict_artifact` on D (in-sample) and P (pilot,
out-of-sample). Also attaches the stored OOF predictions in D (runs/cv/tcn10_<base>_s0/oof.npz) where they exist.
Control C4: quantiles of max_h(mu_h) - 4.6 on P must match the stored pilot_pilot.json.
Writes _raw/tcn_<base>.parquet and _raw/s2_controls.json.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

sys.dont_write_bytecode = True
os.environ["OMP_NUM_THREADS"] = "1"
T1 = Path("/data/scratch-operator/mlfilter/track1-deep")
sys.path.insert(0, str(T1 / "code"))
import numpy as np  # noqa: E402
import torch  # noqa: E402

torch.set_num_threads(1)
from mlf1 import data as D  # noqa: E402
from mlf1.pilot_eval import predict_artifact  # noqa: E402

RAW = Path(__file__).resolve().parent / "_raw"
out = {}
for b in ("T3", "T4", "T5"):
    art = T1 / f"runs-gpu/t1-finals/artifacts/tcn10_cal_{b}_s0"
    stored = json.loads((art / "pilot_pilot.json").read_text())
    recs = []
    res = {}
    for per in ("calibration", "pilot"):
        df = D.load([b], [per])
        arr = D.arrays(df)
        store = D.BarStore().load(np.unique(arr["window"]))
        meta, mu, mu_h, size = predict_artifact(art, df, arr, store)
        r = df[["window", "eid", "period"]].copy()
        r["mu"] = mu
        for j, h in enumerate(D.H_S):
            r[f"mu_h{h}"] = mu_h[:, j]
        if per == "calibration":
            f = T1 / f"runs/cv/tcn10_{b}_s0/oof.npz"
            if f.exists():
                z = np.load(f)
                assert len(z["mu"]) == len(df)
                r["oof_mu"] = z["mu"]
                for j, h in enumerate(D.H_S):
                    r[f"oof_mu_h{h}"] = z["mu_h"][:, j]
        if per == "pilot":
            edge = np.max(mu_h - 4.6, axis=1)
            res["pred_edge_q"] = {q: float(np.quantile(edge, q)) for q in (0.5, 0.99, 0.999, 1.0)}
            res["stored_pred_edge_q"] = stored["ts"]["pred_edge_quantiles"]
            res["n_events_pilot"] = int(len(df))
            res["stored_n_events"] = stored["n_events"]
        recs.append(r)
        del store
    pd_ = __import__("pandas")
    pd_.concat(recs, ignore_index=True).to_parquet(RAW / f"tcn_{b}.parquet")
    out[b] = res
    print(b, json.dumps(res), flush=True)
(RAW / "s2_controls.json").write_text(json.dumps(out, indent=1))
