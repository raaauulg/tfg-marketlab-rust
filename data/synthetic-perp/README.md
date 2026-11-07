# Synthetic perpetual-futures trades

`BTCUSDT-aggTrades-2026-09-21.zip` is **100 % synthetic**. It contains no market data, and nothing in it was read or
copied from any exchange. It only has the shape (CSV columns, one file per UTC day) of a Binance USD-M futures
`aggTrades` daily file, so that the replay fundamental of the example configurations can run out of the box.

* The date in the file name is only a label: it matches the replay window of the example configurations. The real
  Binance file of the same name (used by `configs/c99h1/c99h1-20260921T12Z.yaml`) lives in
  `data/replay/binance-um-aggtrades/` and has a different sha256; the simulator tells them apart by digest.
* Coverage: 11:00:00 to 13:00:00 UTC of the label day (166 434 trades, about 23 trades per second), enough for runs of
  up to one hour from a window start at 12:00.
* Process: log-normal random walk for the price (0.7 bps per square-root second), Poisson arrivals with a three-state
  Markov rate (6 / 20 / 60 trades per second), a Markov chain for the aggressor side (P(same side) = 0.7) and
  log-normal quantities (median 0.02) on the 0.001 grid.
* SHA-256 of the zip: `a2a2e976359af5314fe487718e895f7e2a8c792acdc2fc2da150b84e35b5e5be`
  (also in `BTCUSDT-aggTrades-2026-09-21.zip.sha256.txt`). It is the digest configured in `configs/c99h1/c99h1.yaml`
  and `configs/sim/heavy-synthetic.yaml`.

Regenerate it (the output is byte-for-byte reproducible; the first script needs `numpy`, the second only the standard library) with:

```bash
python3 scripts/make_synthetic_perp.py --hours 2 --out data/synthetic-perp
python3 scripts/make_synthetic_intensity.py   # configs/c99h1/inputs/intensity.json, derived from this zip
```

Use it with `--replay-dir data/synthetic-perp` (or `MARKETLAB_REPLAY_DIR`).
