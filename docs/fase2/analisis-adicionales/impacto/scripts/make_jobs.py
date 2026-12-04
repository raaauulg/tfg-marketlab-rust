"""Generates the job files of the impact campaign from design.json (pre-declared order: unit by unit).
Usage: python3 make_jobs.py design.json   -> _raw/jobs/NNNN.json (each a list of r3_driver plans)."""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
RAW = HERE / "_raw"
BIN_SHA = "778ac4d1d49f9a4e3c99a8dc5d0a3d540237c244adfe5f5150b343bd7b5daa52"


def main():
    d = json.loads(Path(sys.argv[1]).read_text())
    jobs = RAW / "jobs"
    jobs.mkdir(parents=True, exist_ok=True)
    n = 0
    tmax = max(d["t_ins_s"])
    post = d["post_s"]
    for u in d["units"]:
        tok, seed = u["token"], u["seed"]
        ud = RAW / "runs" / f"{tok}_s{seed}"
        ud.mkdir(parents=True, exist_ok=True)
        base = {"window": tok, "seed": seed, "work": str(RAW / "work"), "binary_sha256": BIN_SHA}
        ctl = [dict(base, duration_s=tmax + d["T_s"] + post["T"], out=str(ud / "ctl"), order=None)]
        if u.get("ctl_dup"):
            ctl.append(dict(base, duration_s=tmax + d["T_s"] + post["T"], out=str(ud / "ctl_dup"), order=None))
        n += 1
        (jobs / f"h{n:04d}.json").write_text(json.dumps(ctl))
        for t in d["t_ins_s"]:
            for mode in d["modes"]:
                plans = []
                for lots in d["sizes_lots"][mode]:
                    for side in (1, -1):
                        dur = t + (d["T_s"] if mode == "T" else 0) + post[mode]
                        o = {"mode": mode, "side": side, "lots": lots, "t_ins_s": t, "T_s": d["T_s"], "child_s": d["child_s"],
                             "max_children": 3000}
                        plans.append(dict(base, duration_s=dur, out=str(ud / f"t{t}_{mode}_{lots}_{'b' if side > 0 else 's'}"),
                                          order=o, trim_trades_s=d["trim_trades_s"]))
                n += 1
                (jobs / f"h{n:04d}.json").write_text(json.dumps(plans))
    print("jobs", n)


if __name__ == "__main__":
    main()
