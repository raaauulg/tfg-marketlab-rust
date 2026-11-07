#!/usr/bin/env python3
"""Draw the MarketLab banner and the architecture diagram, in a light and a dark variant.

Writes, under docs/assets/:

  logo-light.svg, logo-dark.svg                  banner (mark + name) for the top of the README
  architecture-light.svg, architecture-dark.svg  how a run is wired: kernel, exchange, agents, reference feed

Text is converted to paths, so the files render the same everywhere and need no fonts. The README picks the
variant with <picture> and prefers-color-scheme. Pass --png DIR to also write PNG previews (not committed).

Requires matplotlib (see scripts/figures/requirements.txt). Run from the repository root:

  python3 scripts/figures/brand.py
"""
from __future__ import annotations

import argparse
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.patches import FancyArrowPatch, FancyBboxPatch, Rectangle  # noqa: E402

OUT = Path("docs/assets")

THEMES = {
    "light": {
        "fg": "#1f2328",
        "muted": "#59636e",
        "bid": "#1a7f64",
        "ask": "#c2410c",
        "accent": "#0969da",
        "box": "#f6f8fa",
        "edge": "#d1d9e0",
        "core": "#ddf4ff",
        "core_edge": "#54aeff",
    },
    "dark": {
        "fg": "#e6edf3",
        "muted": "#9198a1",
        "bid": "#3fb950",
        "ask": "#f0883e",
        "accent": "#4493f8",
        "box": "#151b23",
        "edge": "#3d444d",
        "core": "#0c2d6b",
        "core_edge": "#4493f8",
    },
}

FONT = "DejaVu Sans"


def setup() -> None:
    plt.rcParams.update({"svg.fonttype": "path", "font.family": FONT, "svg.hashsalt": "marketlab"})


def save(fig, name: str, png_dir: Path | None) -> None:
    path = OUT / f"{name}.svg"
    fig.savefig(path, transparent=True, metadata={"Date": None, "Creator": None})
    if png_dir is not None:
        fig.savefig(png_dir / f"{name}.png", dpi=110, facecolor="#ffffff" if "light" in name else "#0d1117")
    plt.close(fig)
    print(path)


def mark(ax, x0: float, y0: float, s: float, t: dict) -> None:
    """Order-book glyph: bid depth on the left, ask depth on the right, the mid between them."""
    heights = [0.30, 0.48, 0.64, 0.82, 1.0]
    w = s * 0.085
    gap = s * 0.16
    cx = x0 + s / 2
    for i, h in enumerate(heights):
        hb = h * s * 0.78
        xb = cx - gap / 2 - (i + 1) * w - i * w * 0.45
        xa = cx + gap / 2 + i * w + i * w * 0.45
        ax.add_patch(Rectangle((xb, y0), w, hb, color=t["bid"], lw=0))
        ax.add_patch(Rectangle((xa, y0), w, hb, color=t["ask"], lw=0))
    ax.add_patch(Rectangle((cx - s * 0.012, y0), s * 0.024, s * 0.98, color=t["fg"], lw=0))
    ax.add_patch(Rectangle((x0 - s * 0.04, y0 - s * 0.06), s * 1.08, s * 0.035, color=t["fg"], lw=0))


def banner(theme: str, png_dir: Path | None) -> None:
    t = THEMES[theme]
    fig = plt.figure(figsize=(6.0, 1.3))
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, 600)
    ax.set_ylim(0, 130)
    ax.axis("off")
    mark(ax, 22, 22, 92, t)
    word = ax.text(140, 62, "Market", color=t["fg"], fontsize=40, fontweight="bold", va="center", ha="left")
    # Place "Lab" right after "Market", measured in data coordinates.
    fig.canvas.draw()
    bb = word.get_window_extent().transformed(ax.transData.inverted())
    ax.text(bb.x1 - 9, 62, "Lab", color=t["accent"], fontsize=40, fontweight="bold", va="center", ha="left")
    ax.text(142, 24, "deterministic market microstructure laboratory", color=t["muted"], fontsize=11.5,
            va="center", ha="left")
    save(fig, f"logo-{theme}", png_dir)


def box(ax, x, y, w, h, title, lines, t, core=False):
    ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0,rounding_size=10",
                                fc=t["core"] if core else t["box"], ec=t["core_edge"] if core else t["edge"], lw=1.4))
    ax.text(x + w / 2, y + h - 22, title, color=t["fg"], fontsize=12.5, fontweight="bold", ha="center", va="center")
    for i, line in enumerate(lines):
        ax.text(x + w / 2, y + h - 48 - i * 19, line, color=t["muted"], fontsize=9.6, ha="center", va="center")


def arrow(ax, p, q, t, label=None, lp=None, rad=0.0, color=None, ha="center"):
    ax.add_patch(FancyArrowPatch(p, q, arrowstyle="-|>", mutation_scale=13, lw=1.5,
                                 color=color or t["fg"], connectionstyle=f"arc3,rad={rad}", shrinkA=2, shrinkB=2))
    if label:
        ax.text(lp[0], lp[1], label, color=t["muted"], fontsize=9, ha=ha, va="center", style="italic")


def architecture(theme: str, png_dir: Path | None) -> None:
    t = THEMES[theme]
    fig = plt.figure(figsize=(10.4, 5.0))
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, 1040)
    ax.set_ylim(0, 500)
    ax.axis("off")

    # Reference perpetual (top), kernel (centre), exchange (left), agents (right), outputs (bottom).
    box(ax, 370, 392, 300, 92, "Reference perpetual",
        ["replayed aggTrades (Binance USD-M format)", "or the bundled synthetic series"], t)
    box(ax, 370, 170, 300, 170, "Discrete-event kernel",
        ["one queue ordered by (time_ns, seq)", "per-agent inbound / outbound latency",
         "L1 / L2 / trade subscriptions, fan-out", "canonical event log + SHA-256 log_hash",
         "per-entity random streams"], t, core=True)
    box(ax, 10, 190, 240, 130, "Exchange",
        ["price-time matching engine", "accounts, locks, maker/taker fees", "Binance-spot order types, STP"], t)
    box(ax, 790, 190, 240, 130, "Agents",
        ["zero-intelligence, noise, chartist", "fundamentalists, market makers",
         "your own types (AgentRegistry)"], t)
    box(ax, 370, 16, 300, 100, "Run directory",
        ["events, trades, 1 s market samples", "final balances, manifest.json",
         "(log_hash, economic_hash)"], t)

    # Agents <-> kernel <-> exchange.
    arrow(ax, (790, 292), (670, 292), t, "actions", (730, 306))
    arrow(ax, (670, 218), (790, 218), t, "reports, market data,", (730, 202))
    ax.text(730, 186, "reference prints", color=t["muted"], fontsize=9, ha="center", va="center", style="italic")
    arrow(ax, (370, 292), (250, 292), t, "orders, cancels", (310, 306))
    arrow(ax, (250, 218), (370, 218), t, "fills, book changes", (310, 202))
    # Reference feed into the kernel, which delivers it to the subscribed agents.
    arrow(ax, (520, 392), (520, 340), t, "replayed prints", (568, 366), color=t["accent"])
    # Kernel to outputs.
    arrow(ax, (520, 170), (520, 116), t, "every event", (560, 143))
    save(fig, f"architecture-{theme}", png_dir)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--png", type=Path, default=None, help="also write PNG previews to this directory")
    a = ap.parse_args()
    setup()
    OUT.mkdir(parents=True, exist_ok=True)
    if a.png:
        a.png.mkdir(parents=True, exist_ok=True)
    for theme in THEMES:
        banner(theme, a.png)
        architecture(theme, a.png)


if __name__ == "__main__":
    main()
