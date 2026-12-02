#!/usr/bin/env python3
"""Aggregate the per-window calibration inputs (runs/calib/win, calibration period only) into runs/calib/cal.json:
R2 impact (Y, kernel), M3 kI slope, T4 HY beta, T2 VPIN quantile, T6 model artifact. The pilot events are used only
for the out-of-sample check of the impact fit (no parameter changes)."""
import json
import sys
from pathlib import Path

import numpy as np

from xover.calib import extract as ex
from xover.calib import impact as im
from xover.calib import t6

win = Path("runs/calib/win")
cal_tokens = [x["token"] for x in json.load(open("configs/windows.json"))["calibration"]]
files = [np.load(win / f"{t}.npz") for t in cal_tokens]


def evs(fs):
    return [{k[3:]: f[k] for k in f.files if k.startswith("ev_")} for f in fs]


def ags(fs):
    return [{k[3:]: f[k] for k in f.files if k.startswith("ag_")} for f in fs]


fit_v1 = im.fit(evs(files))                  # v1 (runs), kept as a diagnostic
pilot = [np.load(p) for p in sorted(Path("runs/calib/pilot_ev").glob("*.npz"))]
oos_v1 = im.validate(evs(pilot), fit_v1["Y"])
A = ags(files)
rate = float(sum(len(a["t"]) for a in A) / sum((a["t"][-1] - a["t"][0]) / 1e9 for a in A if len(a["t"]) > 1))
fit = im.fit_v2(A, rate)
oos = im.validate_v2(ags(pilot), fit["Y"])
exs = [{"t": f["fx_t"], "X": f["fx_X"], "aux": f["fx_aux"]} for f in files]
kI = ex.kI_slope(exs)
vq = ex.vpin_quantiles(exs)
hy = {}
for D in ("0.3", "1.0"):
    s = np.sum([f[f"hy_{D}"] for f in files], axis=0)
    hy[D] = {"beta": float(s[0] / s[1]), "corr": float(s[0] / np.sqrt(s[1] * s[2]))}
art = t6.train(exs, 10, Path("runs/calib/t6_gbdt_H10.pkl"), cal_tokens)
main = {"Y": fit["Y"], "w": fit["w"], "tau1_s": fit["tau1_s"], "tau2_s": fit["tau2_s"], "phi": 0.0, "delta": 0.5,
        "q_max_over_v_s": 60.0}   # sqrt law extrapolated up to 60 s of volume (calibrated p99 = x_range_s[1]); declared
out = {"impact_fit": fit, "impact_params_main": main, "impact_fit_v1_runs": fit_v1, "impact_oos_pilot_v1": oos_v1,
       "impact_params_phi_fit": im.to_params(fit_v1, False),
       "impact_oos_pilot": oos, "kI_bp": kI, "vpin_quantiles": vq, "hy": hy, "t6": art,
       "windows": cal_tokens}
Path("runs/calib/cal.json").write_text(json.dumps(out, indent=1, sort_keys=True))
print(json.dumps({k: out[k] for k in ("impact_params_main", "impact_oos_pilot", "kI_bp", "vpin_quantiles", "hy")}, indent=1))
print(json.dumps({k: fit[k] for k in ("Y", "delta_free", "w", "tau1_s", "tau2_s", "n_events", "rate_per_s", "r2_bins", "r2_raw", "G_over_Gpeak", "Y_all_bins", "G_peak_lag_s", "bins", "x_range_s")}, indent=1))
print(json.dumps(art, indent=1))
