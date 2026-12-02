"""Ranking statistics, day-block bootstrap, reliability, decomposition and the confirmatory tests H1-H4
(docs/fase2/PREREG.md §6). Pure numpy/scipy; operates on matrices X[env] of shape (n_strategies, n_windows) of the primary
metric (net bp of clip notional at the primary fee schedule), the same strategy and window order in every env.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy import stats


def rankdata(x):
    """Average ranks (ties share the mean rank)."""
    return stats.rankdata(x, method="average")


def spearman(a, b) -> float:
    """Spearman rank correlation (nan if either ranking is constant)."""
    ra, rb = rankdata(a), rankdata(b)
    if np.std(ra) == 0 or np.std(rb) == 0:
        return math.nan
    return float(np.corrcoef(ra, rb)[0, 1])


def kendall(a, b) -> float:
    """Kendall tau-b."""
    return float(stats.kendalltau(a, b, variant="b").statistic)


def inversions(a, b) -> int:
    """Number of discordant pairs between two score vectors."""
    n = len(a)
    return int(sum(1 for i in range(n) for j in range(i + 1, n) if (a[i] - a[j]) * (b[i] - b[j]) < 0))


def rbo_ext(a, b, p: float = 0.8) -> float:
    """Extrapolated rank-biased overlap (Webber et al. 2010) of two rankings given by scores (higher = better)."""
    la, lb = list(np.argsort(-np.asarray(a), kind="stable")), list(np.argsort(-np.asarray(b), kind="stable"))
    k = len(la)
    s, A = 0.0, 0.0
    for d in range(1, k + 1):
        A = len(set(la[:d]) & set(lb[:d])) / d
        s += A * p ** (d - 1)
    return float((1 - p) * s + A * p ** k)


def day_blocks(windows: list) -> np.ndarray:
    """Block id per window = calendar day (token[:8])."""
    days = sorted({w[:8] for w in windows})
    idx = {d: i for i, d in enumerate(days)}
    return np.array([idx[w[:8]] for w in windows])


def bootstrap_indices(blocks: np.ndarray, B: int, seed: int) -> list:
    """`B` day-block bootstrap resamples: arrays of window indices drawing whole calendar days with replacement."""
    rng = np.random.default_rng(seed)
    nb = blocks.max() + 1
    members = [np.flatnonzero(blocks == i) for i in range(nb)]
    out = []
    for _ in range(B):
        pick = rng.integers(0, nb, nb)
        out.append(np.concatenate([members[i] for i in pick]))
    return out


def split_half(X: np.ndarray, windows: list) -> dict:
    """Odd/even calendar-day split; Spearman of the two half means, Spearman-Brown corrected."""
    blocks = day_blocks(windows)
    a = X[:, blocks % 2 == 0].mean(axis=1)
    b = X[:, blocks % 2 == 1].mean(axis=1)
    r = spearman(a, b)
    sb = 2 * r / (1 + r) if r == r and r > -1 else math.nan
    # variance-ratio reliability: sigma_b^2 / (sigma_b^2 + sigma_w^2 / W)
    W = X.shape[1]
    sw2 = float(np.mean(np.var(X, axis=1, ddof=1)))
    tot = float(np.var(X.mean(axis=1), ddof=1))
    sb2 = max(0.0, tot - sw2 / W)
    rel = sb2 / (sb2 + sw2 / W) if (sb2 + sw2 / W) > 0 else math.nan
    return {"r_half": r, "spearman_brown": sb, "rel_var": rel, "sigma_w_over_sigma_b": math.sqrt(sw2 / sb2) if sb2 > 0 else math.inf}


@dataclass
class Study:
    """Evaluation results as matrices: envs[name] is (S strategies x W windows) of the primary metric."""
    envs: dict               # name -> X (S x W)
    strategies: list         # names, rows of X
    windows: list            # tokens, columns of X
    headline: list           # strategy names in the headline set (no anchors, no size replicas)

    def sub(self, env):
        """Rows of the headline strategies of environment `env`."""
        idx = [self.strategies.index(s) for s in self.headline]
        return self.envs[env][idx]


def point_stats(st: Study, pairs: list) -> dict:
    """Rank agreement (Spearman, Kendall, inversions, RBO) of strategy means between each pair of environments."""
    out = {}
    for a, b in pairs:
        ma, mb = st.sub(a).mean(axis=1), st.sub(b).mean(axis=1)
        out[f"{a}~{b}"] = {"spearman": spearman(ma, mb), "kendall": kendall(ma, mb), "inversions": inversions(ma, mb),
                           "rbo": rbo_ext(ma, mb)}
    return out


def regret(r1: np.ndarray, r3: np.ndarray) -> float:
    """Loss in R3 mean of choosing the R1 winner instead of the R3 winner."""
    return float(r3.max() - r3[int(np.argmax(r1))])


def confirmatory(st: Study, B: int = 10000, seed: int = 20261111, alpha: float = 0.05, sh: str = "R3sh2",
                 rw_alpha: float = 0.05) -> dict:
    """H1-H4 with the day-block paired bootstrap. Each p-value is a percentile-bootstrap p-value of the declared
    one-sided null; Holm over the four."""
    blocks = day_blocks(st.windows)
    idx = bootstrap_indices(blocks, B, seed)
    R1, R2, R3, SH = (st.sub(e) for e in ("R1", "R2", "R3", sh))
    S = R1.shape[0]

    def stat(I):
        m1, m2, m3, ms = R1[:, I].mean(1), R2[:, I].mean(1), R3[:, I].mean(1), SH[:, I].mean(1)
        rg = m3.max() - m3.min()
        return (spearman(m2, m3), spearman(m2, m3) - spearman(m1, m3), spearman(ms, m3),
                regret(m1, m3) - 0.25 * rg)
    allI = np.arange(len(st.windows))
    point = stat(allI)
    bs = np.array([stat(I) for I in idx])
    p1 = float(np.mean(bs[:, 0] <= 0.5))
    p2 = float(np.mean(bs[:, 1] <= 0.0))
    p3a = float(np.mean(bs[:, 2] >= 0.9))
    # H3 second part: some strategy with Delta_end = R3 - R3sh < 0 (Romano-Wolf step-down, one-sided)
    D = R3 - SH
    rw = romano_wolf(D, idx, alpha=rw_alpha, side="less")
    # relevance margin (04-metrics §H3): a strategy counts only if its mean Delta_end <= -10 % of its mean |R3sh2|
    margin = 0.1 * np.abs(SH).mean(1)
    relevant = D.mean(1) <= -margin
    rw["relevant"] = relevant.tolist()
    rw["margin_bp"] = margin.tolist()
    cand = [p for p, r in zip(rw["p_adj"], relevant) if r]
    p3b = float(min(cand)) if cand else 1.0
    p3 = max(p3a, p3b)                                 # intersection-union
    p4 = float(np.mean(bs[:, 3] <= 0.0))
    ps = {"H1": p1, "H2": p2, "H3": p3, "H4": p4}
    holm = holm_adjust(ps)
    ci = {k: [float(np.nanpercentile(bs[:, j], 2.5)), float(np.nanpercentile(bs[:, j], 97.5))]
          for j, k in enumerate(("rho_R2R3", "rho_diff", "rho_shR3", "regret_minus_quarter_range"))}
    lb = {"rho_R2R3_lb95_one_sided": float(np.nanpercentile(bs[:, 0], 5)),
          "rho_shR3_ub95_one_sided": float(np.nanpercentile(bs[:, 2], 95))}
    rel = {e: split_half(X, st.windows)["spearman_brown"] for e, X in (("R2", R2), ("R3", R3), (sh, SH))}
    att = {"R2R3": math.sqrt(max(0, rel["R2"]) * max(0, rel["R3"])), "shR3": math.sqrt(max(0, rel[sh]) * max(0, rel["R3"]))}
    informative = {"H1": att["R2R3"] >= 0.7, "H3": att["shR3"] >= 0.7}
    return {"reliability": rel, "attenuation_ceiling": att, "informative": informative,
            "disattenuated": {"rho_R2R3": point[0] / att["R2R3"] if att["R2R3"] > 0 else math.nan,
                              "rho_shR3": point[2] / att["shR3"] if att["shR3"] > 0 else math.nan},
            "S": S, "W": len(st.windows), "days": int(blocks.max() + 1), "B": B, "point": dict(zip(
        ("rho_R2R3", "rho_diff", "rho_shR3", "regret_minus_quarter_range"), point)), "ci95": ci, **lb,
        "p": ps, "p_holm": holm, "reject": {k: holm[k] <= alpha for k in ps}, "H3_parts": {"p_rho": p3a, "p_rw_min": p3b},
        "romano_wolf_Dend": rw, "fisher_ci_rho_R2R3": fisher_ci(point[0], S)}


def fisher_ci(r: float, S: int, z=1.959964) -> list:
    """Population (strategy-sampling) CI for Spearman, Var(z) = 1.06/(S-3) (Fieller et al. 1957)."""
    if not (r == r) or S <= 3 or abs(r) >= 1:
        return [math.nan, math.nan]
    zr = math.atanh(r)
    h = z * math.sqrt(1.06 / (S - 3))
    return [math.tanh(zr - h), math.tanh(zr + h)]


def holm_adjust(ps: dict) -> dict:
    """Holm step-down adjusted p-values for a dict of raw p-values."""
    items = sorted(ps.items(), key=lambda kv: kv[1])
    m = len(items)
    out, run = {}, 0.0
    for i, (k, p) in enumerate(items):
        run = max(run, min(1.0, (m - i) * p))
        out[k] = run
    return out


def romano_wolf(D: np.ndarray, idx: list, alpha: float = 0.05, side: str = "less") -> dict:
    """Step-down Romano-Wolf (2005) on studentised means of D (S x W), H0_s: mean >= 0 (side='less'), with the
    supplied bootstrap index sets (centred bootstrap distribution)."""
    S, W = D.shape
    sgn = -1.0 if side == "less" else 1.0
    m = D.mean(1)
    se = D.std(1, ddof=1) / math.sqrt(W)
    se = np.where(se > 0, se, np.inf)
    tstat = sgn * m / se
    Tb = np.empty((len(idx), S))
    for b, I in enumerate(idx):
        mb = D[:, I].mean(1)
        Tb[b] = sgn * (mb - m) / se
    order = np.argsort(-tstat)
    p_adj = np.ones(S)
    active = list(order)
    prev = 0.0
    for j, s in enumerate(order):
        mx = Tb[:, active].max(axis=1)
        p = float(np.mean(mx >= tstat[s]))
        prev = max(prev, p)
        p_adj[s] = prev
        active.remove(s)
    return {"t": tstat.tolist(), "mean": m.tolist(), "p_adj": p_adj.tolist(), "reject": (p_adj <= alpha).tolist()}


def decomposition(st: Study, sh: str = "R3sh2") -> dict:
    """Exact per strategy and window: R3 - R1 = (R2 - R1) + (sh - R2) + (R3 - sh). Means per strategy."""
    R1, R2, R3, SH = (st.envs[e] for e in ("R1", "R2", "R3", sh))
    d = {"cost": R2 - R1, "fidelity": SH - R2, "endogenous": R3 - SH, "total": R3 - R1}
    assert np.allclose(d["cost"] + d["fidelity"] + d["endogenous"], d["total"], equal_nan=True)
    return {k: dict(zip(st.strategies, v.mean(1).tolist())) for k, v in d.items()}


def twoleg_predictions(st: Study, B: int = 10000, seed: int = 20261111, alpha: float = 0.05) -> dict:
    """D1-D3 (docs/fase2/PREREG.md §6.1), same day-block bootstrap; Holm within the family."""
    blocks = day_blocks(st.windows)
    idx = bootstrap_indices(blocks, B, seed)
    ix = {s: st.strategies.index(s) for s in ("M2", "P1a", "P1b", "P2")}
    hl = [st.strategies.index(s) for s in st.headline]
    R2, R3 = st.envs["R2"], st.envs["R3"]

    def stat(I):
        v = lambda X, s: float(np.var(X[ix[s], I], ddof=1))
        d1 = v(R3, "P1a") / v(R3, "M2") - v(R2, "P1a") / v(R2, "M2")
        m2, m3 = R2[hl][:, I].mean(1), R3[hl][:, I].mean(1)
        j = st.headline.index("P2")
        d2 = rankdata(m3)[j] - rankdata(m2)[j]
        d3 = (R3[ix["P1b"], I] - R3[ix["P1a"], I]).mean() - (R2[ix["P1b"], I] - R2[ix["P1a"], I]).mean()
        return d1, d2, d3
    point = stat(np.arange(len(st.windows)))
    bs = np.array([stat(I) for I in idx])
    ps = {f"D{j + 1}": float(np.mean(bs[:, j] <= 0)) for j in range(3)}
    holm = holm_adjust(ps)
    return {"point": dict(zip(("D1", "D2", "D3"), point)), "p": ps, "p_holm": holm,
            "reject": {k: holm[k] <= alpha for k in ps},
            "ci95": {f"D{j + 1}": [float(np.percentile(bs[:, j], 2.5)), float(np.percentile(bs[:, j], 97.5))] for j in range(3)}}
