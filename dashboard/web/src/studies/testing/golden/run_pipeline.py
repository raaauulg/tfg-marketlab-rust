"""Golden values of the reference feature pipeline for the tests of the studies.

Runs `FeaturePipeline` of the cross-environment study (xover/features/pipeline.py), unmodified, over a
sequence exported by `golden.test.ts`, and writes the features the studies must reproduce.

    python3 -I run_pipeline.py <xover root> <input.json> <output.json>

Only the standard library is needed: `pipeline.py` and `sdk/types.py` are loaded by path, so nothing is
installed and the package `__init__` files (which import more) are not executed. The input holds, per step,
the time, the best levels of each side, the trades and the reference prints of that step; step i is the
state at the end of quantum i, so the pipeline is called at t = (i + 1) * 100 ms.
"""
import base64
import hashlib
import importlib.util
import json
import math
import struct
import sys
from types import SimpleNamespace


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def pack(values):
    return base64.b64encode(struct.pack("<%dd" % len(values), *values)).decode("ascii")


def main():
    root, src, dst = sys.argv[1:4]
    pipeline = load("xover_pipeline", root + "/xover/features/pipeline.py")
    sdk = load("xover_sdk_types", root + "/xover/sdk/types.py")
    raw = open(src, "rb").read()
    data = json.loads(raw)
    fp = pipeline.FeaturePipeline(vpin_bucket_lots=data["vpin_bucket_lots"], vpin_n=data["vpin_n"])
    names = ["vpin", "ti1", "ti5", "ti30", "imb1", "imb5", "vol", "ofi1", "ofi5", "ofi_z1", "ofi_z5"]
    out = {name: [] for name in names}
    two_sided = []
    for step in data["steps"]:
        book = sdk.Book(bids=[tuple(level) for level in step["bids"]], asks=[tuple(level) for level in step["asks"]])
        obs = SimpleNamespace(t=step["t"], book=book, trades=[tuple(t) for t in step["trades"]],
                              perp=[tuple(p) for p in step["perp"]])
        st = fp.update(obs)
        two_sided.append(1 if st.ok else 0)
        row = {"vpin": st.vpin, "ti1": st.ti[1], "ti5": st.ti[5], "ti30": st.ti[30], "imb1": st.imb1, "imb5": st.imb5,
               "vol": st.vol, "ofi1": st.ofi[1], "ofi5": st.ofi[5], "ofi_z1": st.ofi_z[1], "ofi_z5": st.ofi_z[5]}
        for name in names:
            value = row[name]
            out[name].append(float(value) if value is not None else math.nan)
    diag = fp.diag()
    result = {
        "provenance": {
            "function": "FeaturePipeline.update (xover/features/pipeline.py), loaded by path and run unmodified",
            "pipeline_sha256": hashlib.sha256(open(root + "/xover/features/pipeline.py", "rb").read()).hexdigest(),
            "python": sys.version.split()[0],
            "command": "python3 -I run_pipeline.py <xover root> <input.json> <output.json>",
            "encoding": "each series is base64 of little-endian float64, one value per step",
        },
        "input_sha256": hashlib.sha256(raw).hexdigest(),
        "steps": len(data["steps"]),
        "vpin_bucket_lots": data["vpin_bucket_lots"],
        "vpin_n": data["vpin_n"],
        "two_sided": "".join(str(x) for x in two_sided),
        "diag": diag,
        "series": {name: pack(out[name]) for name in names},
    }
    with open(dst, "w") as f:
        json.dump(result, f, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
