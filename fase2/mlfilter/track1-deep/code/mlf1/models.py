"""Compact models for the signal filter. All take (ctx (B, L, 11) or None, tab (B, 31)) and return a dict of heads:
mu (expected canonical gross, bp), log_sigma (scale), p_logit (P(net > 0)), and optionally gate_logit / reserve.

Sizes are kept at 10^4 - 10^5 parameters so that one call costs well under a millisecond on one CPU thread.
"""
from __future__ import annotations

import math

import torch
import torch.nn as nn
import torch.nn.functional as F


class Heads(nn.Module):
    def __init__(self, d: int, gambler: bool = False, gate: bool = False, n_h: int = 0):
        super().__init__()
        self.mu = nn.Linear(d, 1)
        self.ls = nn.Linear(d, 1)
        self.p = nn.Linear(d, 1)
        self.mu_h = nn.Linear(d, n_h) if n_h > 0 else None       # alpha term structure (bp at each horizon)
        self.ls_h = nn.Linear(d, n_h) if n_h > 0 else None
        self.gambler = nn.Linear(d, 3) if gambler else None     # win / lose / reserve
        self.gate = nn.Linear(d, 1) if gate else None
        nn.init.zeros_(self.mu.bias)
        nn.init.constant_(self.ls.bias, 0.0)

    def forward(self, h):
        out = {"mu": self.mu(h).squeeze(-1), "log_sigma": self.ls(h).squeeze(-1).clamp(-3.0, 4.0),
               "p_logit": self.p(h).squeeze(-1)}
        if self.mu_h is not None:
            out["mu_h"] = self.mu_h(h)
            out["ls_h"] = self.ls_h(h).clamp(-3.0, 5.0)
        if self.gambler is not None:
            out["gambler"] = self.gambler(h)
        if self.gate is not None:
            out["gate_logit"] = self.gate(h).squeeze(-1)
        return out


class TabMLP(nn.Module):
    name = "mlp"

    def __init__(self, n_tab: int = 31, d: int = 64, depth: int = 2, dropout: float = 0.1, **hk):
        super().__init__()
        layers, din = [], n_tab
        for _ in range(depth):
            layers += [nn.Linear(din, d), nn.GELU(), nn.Dropout(dropout)]
            din = d
        self.body = nn.Sequential(*layers)
        self.heads = Heads(d, **hk)

    def forward(self, ctx, tab):
        return self.heads(self.body(tab))


class CausalConv(nn.Module):
    def __init__(self, cin, cout, k, dil):
        super().__init__()
        self.pad = (k - 1) * dil
        self.conv = nn.Conv1d(cin, cout, k, dilation=dil)

    def forward(self, x):
        return self.conv(F.pad(x, (self.pad, 0)))


class TCNBlock(nn.Module):
    def __init__(self, c, k, dil, dropout):
        super().__init__()
        self.c1 = CausalConv(c, c, k, dil)
        self.c2 = CausalConv(c, c, k, dil)
        self.norm = nn.GroupNorm(1, c)
        self.drop = nn.Dropout(dropout)

    def forward(self, x):
        h = F.gelu(self.c1(x))
        h = self.drop(F.gelu(self.c2(h)))
        return self.norm(x + h)


class TCN(nn.Module):
    """Dilated causal temporal convolution over the context bars + tabular branch."""
    name = "tcn"

    def __init__(self, n_ctx: int = 11, n_tab: int = 31, c: int = 32, k: int = 3, n_blocks: int = 4, d: int = 64,
                 dropout: float = 0.1, **hk):
        super().__init__()
        self.inp = nn.Conv1d(n_ctx, c, 1)
        self.blocks = nn.ModuleList([TCNBlock(c, k, 2 ** i, dropout) for i in range(n_blocks)])
        self.tab = nn.Sequential(nn.Linear(n_tab, d // 2), nn.GELU())
        self.mix = nn.Sequential(nn.Linear(2 * c + d // 2, d), nn.GELU(), nn.Dropout(dropout))
        self.heads = Heads(d, **hk)

    def forward(self, ctx, tab):
        x = self.inp(ctx.transpose(1, 2))          # (B, c, L)
        for b in self.blocks:
            x = b(x)
        h = torch.cat([x[:, :, -1], x.mean(2), self.tab(tab)], dim=1)
        return self.heads(self.mix(h))


class GRUEnc(nn.Module):
    name = "gru"

    def __init__(self, n_ctx: int = 11, n_tab: int = 31, c: int = 32, d: int = 64, dropout: float = 0.1, **hk):
        super().__init__()
        self.gru = nn.GRU(n_ctx, c, batch_first=True)
        self.tab = nn.Sequential(nn.Linear(n_tab, d // 2), nn.GELU())
        self.mix = nn.Sequential(nn.Linear(c + d // 2, d), nn.GELU(), nn.Dropout(dropout))
        self.heads = Heads(d, **hk)

    def forward(self, ctx, tab):
        _, h = self.gru(ctx)
        h = torch.cat([h[-1], self.tab(tab)], dim=1)
        return self.heads(self.mix(h))


class TinyTransformer(nn.Module):
    """Causal transformer over the bars (MBOFormer-like budget: d = 16-32, 2 blocks)."""
    name = "tfm"

    def __init__(self, n_ctx: int = 11, n_tab: int = 31, dm: int = 24, n_layers: int = 2, n_heads: int = 4,
                 L: int = 100, d: int = 64, dropout: float = 0.1, **hk):
        super().__init__()
        self.emb = nn.Linear(n_ctx, dm)
        self.pos = nn.Parameter(torch.zeros(1, L, dm))
        nn.init.normal_(self.pos, std=0.02)
        layer = nn.TransformerEncoderLayer(dm, n_heads, 2 * dm, dropout, activation="gelu", batch_first=True,
                                           norm_first=True)
        self.enc = nn.TransformerEncoder(layer, n_layers)
        self.register_buffer("mask", torch.triu(torch.full((L, L), float("-inf")), diagonal=1))
        self.tab = nn.Sequential(nn.Linear(n_tab, d // 2), nn.GELU())
        self.mix = nn.Sequential(nn.Linear(2 * dm + d // 2, d), nn.GELU(), nn.Dropout(dropout))
        self.heads = Heads(d, **hk)

    def forward(self, ctx, tab):
        L = ctx.shape[1]
        x = self.emb(ctx) + self.pos[:, -L:]
        x = self.enc(x, mask=self.mask[-L:, -L:])
        h = torch.cat([x[:, -1], x.mean(1), self.tab(tab)], dim=1)
        return self.heads(self.mix(h))


MODELS = {"mlp": TabMLP, "tcn": TCN, "gru": GRUEnc, "tfm": TinyTransformer}


def build(name: str, **kw) -> nn.Module:
    return MODELS[name](**kw)


def n_params(m: nn.Module) -> int:
    return sum(p.numel() for p in m.parameters())


class Exported(nn.Module):
    """Self-contained inference module: scaler + model + decision constants as buffers, for torch.jit.script.
    Input: canonical raw tab (B, 31) float32 and canonical ctx (B, L, 11) float32. Output: (mu, sigma, p, size)."""

    def __init__(self, model: nn.Module, med, scale, clip: float, fee_rt: float, margin: float, ctx_bars: int,
                 size_mode: str = "binary", size_max: float = 1.0, kelly_k: float = 0.0):
        super().__init__()
        self.model = model
        self.register_buffer("med", torch.as_tensor(med, dtype=torch.float32))
        self.register_buffer("scale", torch.as_tensor(scale, dtype=torch.float32))
        self.clip = float(clip)
        self.fee_rt = float(fee_rt)
        self.margin = float(margin)
        self.ctx_bars = int(ctx_bars)
        self.size_max = float(size_max)
        self.kelly_k = float(kelly_k)
        self.binary = size_mode == "binary"

    def forward(self, tab_raw: torch.Tensor, ctx: torch.Tensor):
        z = (tab_raw - self.med) / self.scale
        z = torch.nan_to_num(z, nan=0.0, posinf=0.0, neginf=0.0).clamp(-self.clip, self.clip)
        out = self.model(ctx, z)
        mu = out["mu"]
        sigma = torch.exp(out["log_sigma"])
        p = torch.sigmoid(out["p_logit"])
        edge = mu - self.fee_rt - self.margin
        if self.binary:
            size = (edge > 0).to(torch.float32)
        else:
            size = torch.clamp(self.kelly_k * edge / (sigma * sigma + 1e-6), min=0.0, max=self.size_max)
            size = torch.where(edge > 0, size, torch.zeros_like(size))
        mu_h = out["mu_h"] if "mu_h" in out else torch.zeros(mu.shape[0], 0)
        return mu, sigma, p, size, mu_h
