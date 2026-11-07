#!/usr/bin/env python3
"""Draw the reference-model figures from the published numbers in scripts/figures/data/.

  docs/assets/passthrough-{light,dark}.png   pass-through of perpetual moves into the spot price, model vs real
  docs/assets/calibration-validation-z-{light,dark}.svg   mean standardised error per moment on the validation blocks

The numbers are copied from docs/MODEL-CARD.md and docs/CALIBRATION.md (each CSV names its source).
Requires matplotlib (scripts/figures/requirements.txt). Run from the repository root:

  python3 scripts/figures/model.py
"""
from __future__ import annotations

import csv
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

DATA = Path("scripts/figures/data")
OUT = Path("docs/assets")
THEMES = {
    "light": {"bg": "#ffffff", "fg": "#1f2328", "muted": "#59636e", "grid": "#e5e8eb",
              "s1": "#2a78d6", "s2": "#eb6834"},
    "dark": {"bg": "#0d1117", "fg": "#e6edf3", "muted": "#9198a1", "grid": "#262c34",
             "s1": "#3987e5", "s2": "#d95926"},
}


def rows(name: str) -> list[dict[str, str]]:
    with open(DATA / name, encoding="utf-8") as f:
        return list(csv.DictReader(line for line in f if not line.startswith("#")))


def style(ax, c) -> None:
    ax.set_facecolor(c["bg"])
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    for side in ("left", "bottom"):
        ax.spines[side].set_color(c["muted"])
    ax.tick_params(colors=c["muted"], labelsize=9)
    ax.set_axisbelow(True)


def passthrough() -> None:
    r = rows("passthrough.csv")
    h = [int(x["horizon_s"]) for x in r]
    model = [float(x["model"]) for x in r]
    real = [float(x["real"]) for x in r]
    for theme, c in THEMES.items():
        fig, ax = plt.subplots(figsize=(6.4, 3.4))
        fig.patch.set_facecolor(c["bg"])
        style(ax, c)
        ax.grid(True, axis="y", color=c["grid"], lw=0.8)
        xs = range(len(h))
        w = 0.36
        ax.bar([x - w / 2 - 0.01 for x in xs], model, w, color=c["s1"], label="MarketLab 1.0 (C99H1)")
        ax.bar([x + w / 2 + 0.01 for x in xs], real, w, color=c["s2"], label="real BTCUSDT spot")
        lo, hi = float(r[0]["model_lo"]), float(r[0]["model_hi"])
        ax.errorbar([-w / 2 - 0.01], [model[0]], yerr=[[model[0] - lo], [hi - model[0]]], fmt="none",
                    ecolor=c["fg"], elinewidth=1.2, capsize=3)
        for x, m, rv in zip(xs, model, real):
            top = hi if x == 0 else m
            ax.text(x - w / 2 - 0.01, top + 0.025, f"{m:.2f}", ha="center", va="bottom", color=c["fg"], fontsize=9)
            ax.text(x + w / 2 + 0.01, rv + 0.025, f"{rv:.2f}", ha="center", va="bottom", color=c["fg"], fontsize=9)
        ax.set_xticks(list(xs), [f"{v} s" for v in h])
        ax.set_ylim(0, 1.12)
        ax.set_ylabel("pass-through beta", color=c["muted"])
        ax.set_xlabel("horizon", color=c["muted"])
        ax.set_title("Spot response to perpetual moves", color=c["fg"], loc="left", fontsize=11.5,
                     fontweight="bold")
        ax.legend(loc="upper left", frameon=False, fontsize=9, labelcolor=c["fg"], ncol=2)
        fig.tight_layout()
        path = OUT / f"passthrough-{theme}.png"
        fig.savefig(path, dpi=150, facecolor=c["bg"], metadata={"Software": None})
        plt.close(fig)
        print(path)


def validation_z() -> None:
    r = rows("validation_z.csv")[::-1]
    names = [x["moment"] for x in r]
    a = [float(x["c99h1"]) for x in r]
    b = [float(x["theta_hat"]) for x in r]
    for theme, c in THEMES.items():
        fig, ax = plt.subplots(figsize=(8.2, 5.6))
        fig.patch.set_facecolor(c["bg"])
        style(ax, c)
        ax.grid(True, axis="x", color=c["grid"], lw=0.8)
        ys = range(len(names))
        hgt = 0.38
        ax.barh([y + hgt / 2 + 0.01 for y in ys], a, hgt, color=c["s1"], label="C99H1 (MarketLab 1.0)")
        ax.barh([y - hgt / 2 - 0.01 for y in ys], b, hgt, color=c["s2"], label="calibration candidate θ̂ (not released)")
        ax.axvline(0, color=c["fg"], lw=0.8)
        for v in (-2, 2):
            ax.axvline(v, color=c["muted"], lw=0.8, ls=(0, (3, 3)))
        ax.set_yticks(list(ys), names, fontsize=9, color=c["fg"])
        ax.set_xlabel("mean z = (simulated − real) / between-block sd of the real moment", color=c["muted"])
        ax.set_title("Out-of-sample error per moment, 37 one-hour blocks (6–15 Oct 2026)", color=c["fg"], loc="left",
                     fontsize=11, fontweight="bold")
        ax.legend(loc="lower left", frameon=False, fontsize=9, labelcolor=c["fg"])
        fig.tight_layout()
        path = OUT / f"calibration-validation-z-{theme}.svg"
        fig.savefig(path, facecolor=c["bg"], metadata={"Date": None, "Creator": None})
        plt.close(fig)
        print(path)


def main() -> None:
    plt.rcParams.update({"font.family": "DejaVu Sans", "svg.fonttype": "path", "svg.hashsalt": "marketlab"})
    OUT.mkdir(parents=True, exist_ok=True)
    passthrough()
    validation_z()


if __name__ == "__main__":
    main()
