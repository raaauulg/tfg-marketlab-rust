#!/usr/bin/env python3
"""Draw the README figure: the simulated BTCUSDT spot market of the reference model against the real perpetual.

Inputs are a run directory of the reference window and the perpetual aggTrades zip that drove it. To regenerate
docs/assets/hero-{light,dark}.png from scratch (about half a minute of simulation on one core):

  scripts/download_aggtrades.sh 2026-09-21
  python3 scripts/make_intensity.py --zip data/replay/binance-um-aggtrades/BTCUSDT-aggTrades-2026-09-21.zip \
      --window-start 2026-09-21T12:00:00Z --hours 6 --out data/replay/intensity/BTCUSDT-20260921T12Z.json
  ./target/release/marketlab sim run --config configs/c99h1/c99h1-20260921T12Z.yaml --duration 10m \
      --event-log hash-only --l1-change-log --out runs/hero
  python3 scripts/figures/hero.py --run runs/hero/<run directory> \
      --zip data/replay/binance-um-aggtrades/BTCUSDT-aggTrades-2026-09-21.zip

The run has log_hash b16cd9a7...0bb3 (see docs/MODEL-CARD.md). Left panel: one-second simulated mid and the real
perpetual, shifted by the median spot-perpetual difference of the window. Right panel: the largest one-second
perpetual move of the window, with the simulated best bid and ask as they changed (l1_changes.parquet).

Requires matplotlib and pyarrow (scripts/figures/requirements.txt).
"""
from __future__ import annotations

import argparse
import bisect
import datetime as dt
import io
import json
import zipfile
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import pyarrow.parquet as pq  # noqa: E402

THEMES = {
    "light": {"bg": "#ffffff", "fg": "#1f2328", "muted": "#59636e", "grid": "#e5e8eb",
              "sim": "#2a78d6", "perp": "#eb6834"},
    "dark": {"bg": "#0d1117", "fg": "#e6edf3", "muted": "#9198a1", "grid": "#262c34",
             "sim": "#3987e5", "perp": "#d95926"},
}
TICK = 0.01  # USDT per tick of the bundled BTCUSDT symbol file


def perp_prints(zpath: Path, lo_ms: int, hi_ms: int) -> tuple[list[float], list[float]]:
    """(seconds from lo_ms, price) of the aggTrades rows in [lo_ms, hi_ms)."""
    ts, px = [], []
    with zipfile.ZipFile(zpath) as z:
        (member,) = z.namelist()
        with io.TextIOWrapper(z.open(member), encoding="ascii") as f:
            header = f.readline().strip().split(",")
            ci, ct = header.index("price"), header.index("transact_time")
            for line in f:
                p = line.split(",")
                t = int(p[ct])
                if t >= hi_ms:
                    break
                if t >= lo_ms:
                    ts.append((t - lo_ms) / 1000)
                    px.append(float(p[ci]))
    return ts, px


def last_at(ts: list[float], px: list[float], t: float) -> float:
    i = bisect.bisect_right(ts, t) - 1
    return px[max(i, 0)]


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", type=Path, required=True)
    ap.add_argument("--zip", type=Path, required=True)
    ap.add_argument("--out", type=Path, default=Path("docs/assets"))
    ap.add_argument("--zoom-s", type=float, default=12.0, help="width of the right panel, seconds")
    a = ap.parse_args()

    manifest = json.loads((a.run / "manifest.json").read_text())
    ws = manifest["window_start"]
    t0_ms = int(dt.datetime.strptime(ws, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc).timestamp()) * 1000
    dur_s = manifest["duration_ns"] / 1e9

    ms = pq.read_table(a.run / "market_samples.parquet").to_pydict()
    rows = [(t / 1e9, m * TICK) for t, m in zip(ms["ts_ns"], ms["mid_ticks"]) if m is not None]
    t_mid = [t for t, _ in rows]
    mid = [m for _, m in rows]
    pts, ppx = perp_prints(a.zip, t0_ms, t0_ms + int(dur_s * 1000))
    diffs = sorted(m - last_at(pts, ppx, t) for t, m in zip(t_mid, mid))
    basis = diffs[len(diffs) // 2]
    perp_shift = [p + basis for p in ppx]

    # Largest one-second move of the perpetual, away from the first and last minute.
    best, t_jump = 0.0, 300.0
    for s in range(60, int(dur_s) - 60):
        d = abs(last_at(pts, ppx, s + 1) - last_at(pts, ppx, s))
        if d > best:
            best, t_jump = d, float(s)
    z0, z1 = t_jump - a.zoom_s * 0.35, t_jump + a.zoom_s * 0.65

    l1 = pq.read_table(a.run / "l1_changes.parquet").to_pydict()
    lt = [t / 1e9 for t in l1["ts_ns"]]
    i0, i1 = bisect.bisect_left(lt, z0) - 1, bisect.bisect_right(lt, z1)
    i0 = max(i0, 0)
    zt = [z0] + lt[i0 + 1:i1] + [z1]
    zb = [l1["best_bid_ticks"][i0] * TICK] + [b * TICK for b in l1["best_bid_ticks"][i0 + 1:i1]]
    za = [l1["best_ask_ticks"][i0] * TICK] + [x * TICK for x in l1["best_ask_ticks"][i0 + 1:i1]]
    zb.append(zb[-1])
    za.append(za[-1])
    j0, j1 = bisect.bisect_left(pts, z0), bisect.bisect_right(pts, z1)
    zpt = [z0] + pts[j0:j1] + [z1]
    zpp = [last_at(pts, perp_shift, z0)] + perp_shift[j0:j1]
    zpp.append(zpp[-1])

    plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 10})
    for theme, c in THEMES.items():
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 3.9), gridspec_kw={"width_ratios": [1.75, 1]})
        fig.patch.set_facecolor(c["bg"])
        for ax in (ax1, ax2):
            ax.set_facecolor(c["bg"])
            for side in ("top", "right"):
                ax.spines[side].set_visible(False)
            for side in ("left", "bottom"):
                ax.spines[side].set_color(c["muted"])
            ax.tick_params(colors=c["muted"], labelsize=9)
            ax.grid(True, color=c["grid"], lw=0.8)
            ax.set_axisbelow(True)
            ax.ticklabel_format(axis="y", useOffset=False, style="plain")

        ax1.plot([t / 60 for t in pts], perp_shift, color=c["perp"], lw=1.0, alpha=0.9)  # lines[0]
        ax1.plot([t / 60 for t in t_mid], mid, color=c["sim"], lw=2.0)
        ax1.axvspan(z0 / 60, z1 / 60, color=c["muted"], alpha=0.12, lw=0)
        ax1.set_xlim(0, dur_s / 60)
        ax1.set_xlabel("minutes after 12:00 UTC, 21 Sep 2026", color=c["muted"])
        ax1.set_ylabel("USDT", color=c["muted"])
        ax1.set_title("Simulated spot follows the replayed perpetual", color=c["fg"], loc="left", fontsize=11.5,
                      fontweight="bold")
        ax1.legend(handles=[ax1.lines[1], ax1.lines[0]],
                   labels=["simulated spot: mid each second (left), best bid and ask (right)",
                           "real BTCUSDT perpetual prints, shifted by the median basis"],
                   loc="upper left", frameon=False, fontsize=9, labelcolor=c["fg"])

        ax2.step(zpt, zpp, where="post", color=c["perp"], lw=1.2, label="perpetual prints")
        ax2.fill_between(zt, zb, za, step="post", color=c["sim"], alpha=0.25, lw=0)
        ax2.step(zt, zb, where="post", color=c["sim"], lw=1.6, label="simulated best bid / ask (1-tick spread)")
        ax2.step(zt, za, where="post", color=c["sim"], lw=1.6)
        ax2.set_xlim(z0, z1)
        ax2.set_xlabel("seconds after 12:00 UTC", color=c["muted"])
        ax2.set_title(f"Zoom: {a.zoom_s:.0f} s around a fast move", color=c["fg"], loc="left",
                      fontsize=11.5, fontweight="bold")

        fig.text(0.01, 0.01, "MarketLab 1.0, reference model C99H1, seed 103. The perpetual is the only exogenous "
                 "price input; the spot book is generated by 365 agents.", color=c["muted"], fontsize=8.5)
        fig.tight_layout(rect=(0, 0.04, 1, 1))
        a.out.mkdir(parents=True, exist_ok=True)
        path = a.out / f"hero-{theme}.png"
        fig.savefig(path, dpi=150, facecolor=c["bg"], metadata={"Software": None})
        plt.close(fig)
        print(path)
    print(f"basis {basis:.2f} USDT, zoom on t = {t_jump:.0f} s (one-second perpetual move {best:.2f} USDT)")


if __name__ == "__main__":
    main()
