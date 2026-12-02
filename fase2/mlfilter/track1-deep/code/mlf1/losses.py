"""Training objectives.

* `t_nll`      heavy-tailed regression of the canonical gross (Student-t, fixed nu) with learned scale;
* `bce`        meta-label P(net_vip9 > 0);
* `gambler`    Deep Gamblers abstention loss on {win, lose} + reserve (Liu et al. 2019): -log(p_y + p_res / o);
* `direct_pnl` cost-aware size: -E[s(x) (g - fee)] + lam E[s(x)], s = sigmoid(gate) (Lim et al. 2019 style).
The multi-task loss used by default is t_nll + w_bce * bce (the heads share the trunk).
"""
from __future__ import annotations

import math

import torch
import torch.nn.functional as F


def t_nll(y, mu, log_sigma, nu: float = 3.0):
    z = (y - mu) / torch.exp(log_sigma)
    return (log_sigma + 0.5 * (nu + 1.0) * torch.log1p(z * z / nu)).mean()


def huber(y, mu, delta: float = 2.0):
    return F.huber_loss(mu, y, delta=delta)


def bce(p_logit, y, pos_weight: float | None = None):
    pw = None if pos_weight is None else torch.tensor(float(pos_weight), device=p_logit.device)
    return F.binary_cross_entropy_with_logits(p_logit, y, pos_weight=pw)


def gambler(logits3, y_win, o: float = 2.5):
    """logits3: (B, 3) = win, lose, reserve; y_win in {0,1}."""
    p = torch.softmax(logits3, dim=1)
    gain = torch.where(y_win > 0.5, p[:, 0], p[:, 1])
    return -(torch.log(gain + p[:, 2] / o + 1e-8)).mean()


def direct_pnl(gate_logit, gross, fee_rt: float, lam: float = 0.0, clip: float = 15.0):
    s = torch.sigmoid(gate_logit)
    g = gross.clamp(-clip, clip)
    return -(s * (g - fee_rt)).mean() + lam * s.mean()


def t_nll_masked(Y, MU, LS, nu: float = 3.0):
    ok = torch.isfinite(Y)
    Yc = torch.where(ok, Y, MU.detach())
    z = (Yc - MU) / torch.exp(LS)
    l = LS + 0.5 * (nu + 1.0) * torch.log1p(z * z / nu)
    return (l * ok).sum() / ok.sum().clamp(min=1)


def multitask(out, y_gross, y_win, cfg: dict, y_h=None):
    """cfg: {"reg": "t"|"huber"|"none", "nu", "w_bce", "pos_weight", "gambler_o" (0 = off), "direct_lam" (None = off),
    "fee_rt"}."""
    total = torch.zeros((), device=y_gross.device)
    parts = {}
    reg = cfg.get("reg", "t")
    if reg == "t":
        parts["t"] = t_nll(y_gross, out["mu"], out["log_sigma"], cfg.get("nu", 3.0))
    elif reg == "huber":
        parts["huber"] = huber(y_gross, out["mu"], cfg.get("delta", 2.0))
    if y_h is not None and "mu_h" in out and cfg.get("w_h", 0) > 0:
        parts["h"] = cfg["w_h"] * t_nll_masked(y_h.clamp(-cfg.get("clip_h", 60.0), cfg.get("clip_h", 60.0)),
                                               out["mu_h"], out["ls_h"], cfg.get("nu", 3.0))
    w = cfg.get("w_bce", 0.5)
    if w > 0:
        parts["bce"] = w * bce(out["p_logit"], y_win, cfg.get("pos_weight"))
    if cfg.get("gambler_o", 0) and "gambler" in out:
        parts["gambler"] = cfg.get("w_gambler", 1.0) * gambler(out["gambler"], y_win, cfg["gambler_o"])
    if cfg.get("direct_lam") is not None and "gate_logit" in out:
        parts["direct"] = cfg.get("w_direct", 1.0) * direct_pnl(out["gate_logit"], y_gross, cfg["fee_rt"],
                                                                 cfg["direct_lam"])
    for v in parts.values():
        total = total + v
    return total, {k: float(v.detach()) for k, v in parts.items()}
