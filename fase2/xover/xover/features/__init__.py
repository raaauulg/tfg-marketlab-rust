"""Shared feature pipeline (all environments, all strategies, model training)."""
from .pipeline import FeaturePipeline, FeatureState, BAR_NS  # noqa: F401

# Fixed feature vector of the model-based strategies (T6) and of the gym wrapper. Order matters (artifact contract).
VECTOR = ("imb1", "imb5", "micro_bp", "ofi_z1", "ofi_z5", "ti5", "ti30", "ti300", "ret1", "ret10", "ret60", "ret300",
          "gap03", "gap1", "vol", "spread")


def vector(f: FeatureState) -> list:
    """Feature vector of `f` in the order of VECTOR (the contract of the T6 artifact and the gym observation)."""
    nan = float("nan")

    def g(d, k):
        v = d.get(k, nan)
        return v
    return [f.imb1, f.imb5, f.micro_bp, g(f.ofi_z, 1), g(f.ofi_z, 5), g(f.ti, 5), g(f.ti, 30), g(f.ti, 300),
            g(f.ret, 1), g(f.ret, 10), g(f.ret, 60), g(f.ret, 300),
            g(f.perp_ret, 0.3) - g(f.spot_ret, 0.3), g(f.perp_ret, 1) - g(f.spot_ret, 1), f.vol, float(f.spread)]
