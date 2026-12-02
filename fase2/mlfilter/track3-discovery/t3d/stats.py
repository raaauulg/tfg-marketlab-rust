"""Multiple-testing control over the trial registry (trials x windows PnL matrix).

- PBO by combinatorially symmetric cross-validation (Bailey, Borwein, Lopez de Prado and Zhu, 2017).
- Deflated Sharpe ratio (Bailey and Lopez de Prado, 2014) with an effective N (participation ratio of the eigenvalues
  of the covariance across trials, and correlation clustering) and with N = number of trials (conservative bound).
- Day bootstrap for the CI of the per-window mean.
All PnL inputs are per window, in bp of the clip notional.
"""
from __future__ import annotations

from itertools import combinations

import numpy as np
from scipy.special import ndtr, ndtri
from scipy.stats import kurtosis, skew

EULER = 0.5772156649015329


def cscv_pbo(M: np.ndarray, S: int = 16, criterion: str = "mean", max_combos: int | None = None, seed: int = 0,
             C: np.ndarray | None = None, mu0: float = 0.0, k: float = 100.0) -> dict:
    """M: (n_trials, n_windows) PnL per window. Contiguous blocks of windows (S blocks, all S/2-subsets as in-sample).
    Returns PBO (fraction of splits where the in-sample best ranks below the OOS median, logit < 0) and summary
    statistics of the logit distribution. criterion: 'mean' (IS mean), 'sharpe', or 'edge' = shrunk mean net PnL per
    trade (sum PnL + k*mu0) / (sum accepted + k), the same statistic the search selects on (requires C = accepted
    per window)."""
    n, T = M.shape
    blocks = np.array_split(np.arange(T), S)
    B = np.stack([M[:, b].sum(1) for b in blocks], 1)             # sums per block (n, S)
    B2 = np.stack([(M[:, b] ** 2).sum(1) for b in blocks], 1)
    L = np.array([len(b) for b in blocks], float)
    if criterion == "edge":
        assert C is not None
        BC = np.stack([C[:, b].sum(1) for b in blocks], 1).astype(float)
    combos = list(combinations(range(S), S // 2))
    if max_combos and len(combos) > max_combos:
        rng = np.random.default_rng(seed)
        combos = [combos[i] for i in rng.choice(len(combos), max_combos, replace=False)]
    logits = np.empty(len(combos))
    oos_of_best = np.empty(len(combos))
    for c, IS in enumerate(combos):
        IS = list(IS)
        OOS = [b for b in range(S) if b not in IS]
        nI, nO = L[IS].sum(), L[OOS].sum()
        mI = B[:, IS].sum(1) / nI
        mO = B[:, OOS].sum(1) / nO
        if criterion == "edge":
            eI = (B[:, IS].sum(1) + k * mu0) / (BC[:, IS].sum(1) + k)
            eO = (B[:, OOS].sum(1) + k * mu0) / (BC[:, OOS].sum(1) + k)
            j = int(np.argmax(eI))
            rank = (eO < eO[j]).sum() + 0.5 * (eO == eO[j]).sum()
            oos_of_best[c] = eO[j]
        elif criterion == "sharpe":
            vI = B2[:, IS].sum(1) / nI - mI ** 2
            sI = np.where(vI > 0, mI / np.sqrt(np.maximum(vI, 1e-18)), -np.inf)
            j = int(np.argmax(sI))
            vO = B2[:, OOS].sum(1) / nO - mO ** 2
            sO = np.where(vO > 0, mO / np.sqrt(np.maximum(vO, 1e-18)), 0.0)
            rank = (sO < sO[j]).sum() + 0.5 * (sO == sO[j]).sum()
            oos_of_best[c] = sO[j]
        else:
            j = int(np.argmax(mI))
            rank = (mO < mO[j]).sum() + 0.5 * (mO == mO[j]).sum()
            oos_of_best[c] = mO[j]
        w = (rank + 0.5) / (n + 1)
        logits[c] = np.log(w / (1 - w))
    ref = mu0 if criterion == "edge" else 0.0
    return {"pbo": float((logits < 0).mean()), "n_trials": int(n), "n_combos": len(combos), "S": S,
            "logit_mean": float(logits.mean()), "oos_best_mean": float(oos_of_best.mean()),
            "frac_oos_best_pos": float((oos_of_best > ref).mean())}


def sharpe(x: np.ndarray) -> float:
    """Per-window Sharpe ratio (not annualized)."""
    s = x.std(ddof=1)
    return float(x.mean() / s) if s > 0 else 0.0


def expected_max_sharpe(var_sr: float, n: int) -> float:
    """Expected maximum Sharpe ratio of n independent trials with Sharpe variance var_sr (Bailey & Lopez de Prado)."""
    if n <= 1 or var_sr <= 0:
        return 0.0
    return float(np.sqrt(var_sr) * ((1 - EULER) * ndtri(1 - 1.0 / n) + EULER * ndtri(1 - 1.0 / (n * np.e))))


def psr(x: np.ndarray, sr_ref: float) -> float:
    """Probabilistic Sharpe ratio: P(SR > sr_ref) with skewness and kurtosis correction (per period)."""
    T = len(x)
    sr = sharpe(x)
    g3 = float(skew(x, bias=False)) if T > 2 else 0.0
    g4 = float(kurtosis(x, fisher=False, bias=False)) if T > 3 else 3.0
    den = np.sqrt(max(1e-12, 1 - g3 * sr + (g4 - 1) / 4 * sr ** 2))
    return float(ndtr((sr - sr_ref) * np.sqrt(T - 1) / den))


def effective_trials(M: np.ndarray, rho: float = 0.7, max_rows: int = 4000, seed: int = 0) -> dict:
    """Two estimates of the number of independent trials: participation ratio of the covariance of the trials
    (tr(C)^2 / tr(C^2)) and number of clusters from hierarchical clustering (average linkage, cut at 1 - rho) on the
    correlations. Constant rows (rules that accept nothing) are discarded."""
    sd = M.std(1)
    M = M[sd > 0]
    n = len(M)
    if n == 0:
        return {"n_active": 0, "n_pr": 0, "n_clusters": 0}
    rng = np.random.default_rng(seed)
    if n > max_rows:
        M = M[rng.choice(n, max_rows, replace=False)]
    Z = (M - M.mean(1, keepdims=True)) / M.std(1, keepdims=True)
    C = (Z @ Z.T) / Z.shape[1]
    ev = np.linalg.eigvalsh(C)
    ev = np.clip(ev, 0, None)
    pr = float(ev.sum() ** 2 / (ev ** 2).sum()) if (ev ** 2).sum() > 0 else 1.0
    from scipy.cluster.hierarchy import fcluster, linkage
    from scipy.spatial.distance import squareform
    D = np.clip(1 - C, 0, 2)
    np.fill_diagonal(D, 0)
    Zl = linkage(squareform(D, checks=False), method="average")
    lab = fcluster(Zl, t=1 - rho, criterion="distance")
    k = int(len(np.unique(lab)))
    scale = n / len(M)                                 # linear extrapolation if subsampled
    return {"n_active": int(n), "n_pr": pr * scale, "n_clusters": k * scale, "subsampled": len(M) < n}


def deflated_sharpe(x: np.ndarray, M: np.ndarray, n_trials: int | None = None) -> dict:
    """x: per-window PnL of the selected rule; M: matrix of all trials (for the trial-SR variance V and effective N).
    Reports the DSR under three trial counts: all active trials ('all' or `n_trials`), participation ratio ('pr')
    and clusters."""
    sd = M.std(1)
    srs = np.array([sharpe(r) for r in M[sd > 0]])
    var_sr = float(srs.var(ddof=1)) if len(srs) > 1 else 0.0
    eff = effective_trials(M)
    out = {"sr": sharpe(x), "T": int(len(x)), "var_sr_trials": var_sr, **eff}
    for name, n in (("all", n_trials or int((sd > 0).sum())), ("pr", max(1, int(round(eff["n_pr"])))),
                    ("clusters", max(1, int(round(eff["n_clusters"]))))):
        sr0 = expected_max_sharpe(var_sr, n)
        out[f"N_{name}"] = n
        out[f"sr0_{name}"] = sr0
        out[f"dsr_{name}"] = psr(x, sr0)
    return out


def day_bootstrap(x: np.ndarray, days: list, B: int = 10000, seed: int = 20261111) -> dict:
    """Block bootstrap resampling whole days: mean, 95 % percentile CI (lo, hi) and P(mean <= 0)."""
    days = np.asarray(days)
    ud = np.unique(days)
    idx = [np.flatnonzero(days == d) for d in ud]
    rng = np.random.default_rng(seed)
    bs = np.empty(B)
    for b in range(B):
        pick = rng.integers(0, len(ud), len(ud))
        ii = np.concatenate([idx[j] for j in pick])
        bs[b] = x[ii].mean()
    return {"mean": float(x.mean()), "lo": float(np.percentile(bs, 2.5)), "hi": float(np.percentile(bs, 97.5)),
            "p_le0": float((bs <= 0).mean())}
