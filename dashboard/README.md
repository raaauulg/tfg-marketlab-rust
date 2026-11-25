# MarketLab terminal

**A web terminal for the simulated market of MarketLab: the reference model 1.0 (C99H1, 365 agents, BTCUSDT spot)
running live in the browser, with the full order book, microstructure studies, alerts, a laboratory to change the
model and inject events, the comparison with real tapes and the published results of the thesis.**

[Quick start](#quick-start) · [Screens](#screens-and-panels) · [Commands](#commands) ·
[Reproducibility](#reproducibility) · [Tests](#tests) · [Extending](#architecture-and-extending) ·
[Español](README.es.md)

<p align="center">
  <img src="docs/img/market-en.webp" alt="The Market screen in the Timeline layout with a live session of the reference model on the window of 21 September 2026 from 12:00 UTC: stacked lanes on one time axis (depth over time as a heat map with the trades, candles, perp minus spot, spread, aggressor flow by family and four studies) with the marks of the alerts that fired, the notice of the last one at the top, the book and the tape of the instant on the right and the rewinder of the session below; the bars on top show the screens, the session, the transport, the simulated clock, the hash and the speed achieved" width="100%">
</p>

The terminal lives in the `dashboard/` directory of the simulator repository. It adds two crates
(`marketlab-live`, a stepping API around the unchanged simulator, and `marketlab-dash`, the server) and a front end
in `web/`. Nothing outside `dashboard/` is modified: with default parameters and no injections, a session of the
terminal is the same run as the official `marketlab` binary, bit for bit (see [Reproducibility](#reproducibility)).

## What it is, and what it is not

- **Market.** A live session of the reference model: the book level by level, depth over time, the tape, price,
  spread, the perpetual against the spot, the flow and inventory of every agent family, latencies, nine studies
  (VPIN, book imbalance, resilience, order-to-trade ratio, trade-flow imbalance, OFI, volatility, depth, |mid − V|)
  and alerts on them. Three layouts of the same panels. The same screen plays recordings and real tapes.
- **Laboratory.** Change the parameters of the model within their safe ranges, inject a large own order, a shock
  to the perpetual or a withdrawal of liquidity, and see the world that received the change (A) against its twin
  without it (B), with the measured impact. An own desk with a ticket trades inside the simulated market.
- **Real versus simulated.** One window of the study seen twice on a common clock: the real tape replayed and the
  model driven by the same perpetual, with twelve measures of the span side by side.
- **Validation, R1/R2/R3 cross, Filtering.** The published results of the thesis (the validation of model 1.0,
  the ranking crossover of the three backtesting environments and the machine-learning signal filtering), every
  figure read from a document of the repository.
- **Sessions.** The library of recordings (`.mlrec`): save, import, verify, replay, export.

What it is not:

- **Not a validated stress simulator.** Changed parameters, injections and withdrawals are stress analysis
  *within* the model: the terminal marks every session that leaves the validated domain, and the model card of
  version 1.0 lists stress scenarios, large orders and permanent impact among the uses it rules out.
- **Model 1.1 is experimental.** It is offered only behind a setting (`experimental_models`, below), is labelled
  experimental wherever it appears and is never marked «identical to v1.0».
- **Not a market predictor.** The output is simulated; nothing here is financial advice.

## Quick start

### Requirements

- **Rust.** The repository's `rust-toolchain.toml` selects the stable channel with `rustfmt` and `clippy`; any
  compiler from 1.88 builds it. The reference hashes were obtained with **rustc 1.99.1**: to reproduce them under
  exactly the same compiler, install it (`rustup toolchain install 1.99.1`) and build with `cargo +1.99.1`.
- **Node 26 LTS and npm** (the version used is 26.13.1; `package.json` asks for 26.13.1 or newer). The exact
  versions of every package are in `web/package-lock.json`.
- About 1 GB of disk for `dashboard/target` (3.2 GB once the tests are built) and 0.2 GB for `web/node_modules`
  (0.4 GB once the end-to-end tests have unpacked their browser).

Nothing else: no system packages, no database, no external service. The headless browser of the end-to-end
tests also comes from npm ([Tests](#tests)).

### Build and run

From the root of a clone of the repository, on the branch that carries `dashboard/`:

```sh
cd dashboard/web
npm ci                      # the exact versions of package-lock.json
npm run build               # type check and build of the front end, into dashboard/web/dist
cd ..
cargo build --release -p marketlab-dash
./target/release/marketlab-dash serve
```

`serve` lists the presets it found, with the reason for any that is unavailable, and the address it listens on:

```text
preset sintetico                available
preset referencia-26sep         unavailable: cannot read …/cfg_20260926T00Z.yaml: No such file or directory (os error 2)
…
listening on http://127.0.0.1:8501
```

Open <http://127.0.0.1:8501/> in a browser. The interface starts in Spanish; the `ES · EN` switch at the right
of the top bar changes the language (or open <http://127.0.0.1:8501/?lang=en>). A guided tour of the Market screen
opens the first time; «Help» → «Guided tour of Market» opens it again.

The page opens on the in-browser synthetic market. To run the simulator, start a live session: in «Session» (left
of the second bar), under «New session on the server», choose a preset and press «New session»; or use the form
at the foot of Sessions, or «New live session» in the Laboratory. A new session first runs its warm-up (the first
600 simulated seconds at full speed, with its progress on screen; from half a minute to a few minutes, depending
on the machine and its load) and then plays at 1×. The server keeps
one live session at a time unless `--max-live` says otherwise; the screens offer to close the open one.

The server listens only on a loopback address (`--addr` refuses any other). From another computer, open an SSH
tunnel to the machine that runs it and use the same address locally:

```sh
ssh -N -L 8501:127.0.0.1:8501 <user>@<host>
```

`Ctrl+C` stops the server. The live sessions it was recording are removed when it stops or starts again; the
library is kept.

### What works with the repository alone

With nothing but this repository the terminal offers:

- the **synthetic preset** (`sintetico`): the reference model on the synthetic perpetual of `data/synthetic-perp/`,
  live in Market, the Laboratory and Sessions (horizon up to one hour);
- the **in-browser synthetic market** of the Market screen (the source «Synthetic», no server needed), which is
  what the page shows before a session is chosen;
- the **results** screens (Validation, R1/R2/R3 cross, Filtering), built into the front end;
- the **recordings** of `dashboard/protocol/fixtures/` (`synthetic-2s-seed1.mlrec`, `real/real-600s-3s.mlrec` and
  others), which Sessions can import and Market can play;
- `verify` with its two runs of the repository ([Reproducibility](#reproducibility)).

What needs **research inputs** that are not part of the repository:

| Preset or screen | Inputs |
|---|---|
| `referencia-26sep` (the 600 s reference window of 26 September, seed 101) | configuration and sidecar of the window, the research base directory its relative paths point to, the replayed perpetual |
| `ventana-<window>` (seven sample windows of six hours: four official windows of 21–28 September, three out of sample of 16 October – 2 November) | the same for each window; the out-of-sample ones also read their intensity profile and the daily archive of the perpetual |
| Real versus simulated, `convert-real` | the real spot tape of the window (`<window>.npz`), besides the inputs of its simulated side |

A preset whose inputs are missing is still listed, marked unavailable with the reason (in the new-session form
and in `GET /api/meta`); everything else keeps working.

### Settings: `dashboard.toml`

The locations of the inputs and of the sessions are settings. Copy the example and edit it:

```sh
cp dashboard.example.toml dashboard.toml
./target/release/marketlab-dash serve --data dashboard.toml
```

Every key is optional and an unknown key is an error. The example documents each one; the main ones:

| Key | What |
|---|---|
| `research_base_dir`, `reference_configs_dir`, `reference_replay_dir` | the reference window and the official windows |
| `window_configs_dir`, `window_replay_dir`, `window_intensity_dir`, `perp_archive_dir` | the out-of-sample windows |
| `real_tapes_dir` | the real tapes (Real versus simulated) |
| `extra_roots` | more directories a session may read from |
| `state_dir`, `library_dir`, `cache_dir` | live recordings, the library and the cache of comparison tracks; by default `sessions/live`, `sessions/library` and `sessions/cache` in the directory **that contains** the repository |
| `max_session_mib`, `max_import_mib`, `cache_max_mib` | size limits |
| `experimental_models` | `["v11"]` also offers model 1.1 (experimental, not validated), as the preset `v11-sintetico` |

Without `--data` the server uses its built-in defaults, which are the data locations of the machine the terminal
was developed on: elsewhere they do not exist and the presets that need them are listed as unavailable.

A server removes the unsaved live recordings it finds in `state_dir` when it starts: two servers running at the
same time (one of them `--offline`, say) need different `state_dir`s.

### The seal guard

Part of the market data is sealed: it is held out for a single pre-registered test of the models and must not be
read before it. Every input of a session (configuration, sidecar, replay directory, every file a configuration
names, every real tape) goes through one guard before anything is opened, and the guard refuses:

- any symbol other than `BTCUSDT`, and any name that refers to an `ETH` market;
- any window that ends after 2026-11-08T00:00Z, and any daily file dated after 2026-11-07;
- any path outside the data roots of the settings (the directories of the table above, `extra_roots` and the
  repository), once every `..` and symbolic link is resolved;
- any path inside the directories the build declares forbidden, without ever resolving a link into them.

A refused window answers with the code `sealed` (or `unknown_window` for a window that is not one of the 180 of
the study), and the interface says so in words. The guard is in `crates/marketlab-dash/src/guard.rs` and its tests
in `crates/marketlab-dash/tests/guard_real.rs`.

## Screens and panels

Every panel has a «?» that explains what it shows, how to read it and in which units, with links to the glossary.
Panels can be moved, tabbed, floated or popped out to another window. The summaries below come from those help
texts (`web/src/content/panel-help.{es,en}.json`). Prices are in USDT (tick 0.01), quantities in BTC (lot
0.00001), time in session time since the start of the window; 1 bp = 0.01 %.

### Common bar

| Element | What it does |
|---|---|
| Screens | Market, Laboratory, Real versus simulated, Validation, R1/R2/R3 cross, Filtering, Sessions (each has its own address: `#laboratorio`, `#real-simulado`, `#validacion`, `#cruce`, `#filtrado`, `#sesiones`) |
| Session | the source: the in-browser synthetic market, a recording (address or file) or a live session of the server, and a new session from a preset |
| Transport | pause and play, step one quantum (100 ms) while paused, speed (up to 20× and «max») |
| Clock | simulated time of the session |
| Hash | running `log_hash` of the session and its event count; a click copies the whole hash |
| Source state | achieved speed and lag behind the requested pace |
| Paint | JavaScript time of the last animation frame and frames received per second |
| Record | records what the page receives and downloads it as `.mlrec` when stopped (not for a recording) |
| Layout | the layout of Market (below) |
| Alerts | the bell: firings not seen yet; opens the alerts panel |
| Help | the help of the active panel, and the guided tour |
| Glossary | about a hundred terms of the model, the studies and the thesis, with search |
| ES · EN | the language of the whole interface, numbers and dates included |
| Phase | a badge with the market phase (auction, closed, halted) when it is not continuous trading |

**Keyboard** (`web/src/app/shortcuts.ts`): `Space` pause and play · `.` step · `+` / `-` faster and slower · `?`
help of the active panel · `g` glossary · `Alt+1`, `Alt+2`, `Alt+3` the three layouts of Market · `←` / `→` move
the fixed instant by 100 ms (with `Shift`, 1 s; without an instant, `←` fixes one) · `Esc` releases it. Shortcuts
are quiet while typing in a field, the arrows stay with the controls that use them (sliders, menus, tabs) and `Tab`
keeps its usual role.

**Address parameters:** `lang=es|en`, `layout=terminal-denso|libro-protagonista|linea-de-tiempo`, `tour=0|1`, and
the source: `source=synthetic&seed=N`, `rec=<URL of a .mlrec>&t=<s>`, `session=<id>`.

### Market

The layout picker of the top bar holds three arrangements of the same panels and data; the choice is remembered
by the browser, and changing it neither restarts the session nor loses the floating panels:

- **Timeline** (`linea-de-tiempo`, the default): stacked lanes on a common time axis with a shared cursor, the
  book and the tape of the instant on the right and the rewinder of the session below. To follow an episode.
- **Dense terminal** (`terminal-denso`): every panel in view in a fixed grid. To watch everything at once on a
  large screen.
- **Book first** (`libro-protagonista`): the book in the centre in three zones (before, now and cumulative),
  studies and price on the right, the agents in tabs below. To study the queue and the depth.

| Panel | Shows | Units |
|---|---|---|
| Book (ladder) | the full book level by level, with running totals from the touch; grouping by price step; colour by owning agent family (simulated sources) | USDT, BTC |
| Depth curve | cumulative quantity on each side of the mid, within ±1, ±5, ±10, ±50 bp or the whole book | USDT and bp; BTC |
| Depth over time | heat map of the resting quantity by price and time, with trades, best bid and ask, mid and perpetual on top | session time; USDT; BTC per cell (log scale) |
| Tape | trades as they happen, newest first, with aggressor side; size filter | USDT, BTC |
| Price | candles of 1 s, 5 s or 1 min with the mid and the perpetual's reference price | USDT |
| Spread | best ask − best bid over time with its recent mean | ticks |
| Perp vs spot | the perpetual at spot level (V) against the mid, as V − mid or both prices | bp; USDT; basis in ticks |
| Flow by agent type | aggressor volume, order messages per second and a taker × maker matrix by family (background, makers, noise, perpetual, own desk) | BTC; messages/s |
| Inventory and P&L | net position and P&L by group and agent, with the model's fees or an accounting schedule (retail, VIP9, lp_rebate, zero) | BTC; USDT; bp per side |
| Latencies | distribution of inbound and outbound latencies by group | µs and ms, log scale |
| Studies strip | one tile per study: latest value, change, sparkline and alert state; «+» opens more | those of each study |
| VPIN · Book imbalance · Resilience · Order-to-trade ratio · Trade-flow imbalance · OFI · 60 s volatility · Depth within 1/5/10 bp · \|mid − V\| | one chart per study, with its presets; the definitions are in their help | dimensionless (VPIN 0–1, imbalances −1 to +1, resilience 0–1, OFI as z), bp, bp/√s, USDT of notional, messages per trade |
| Alerts | active rules and the history of firings; a rule is a condition on a study (operator, threshold, how long it holds) plus notify, mark and pause | units of the study; s |
| Own desk | your seat in the simulated market: position, P&L, live orders and the ticket | BTC; USDT; ms |
| Order book (Book first) | before (heat map), now (quantity per level) and cumulative, on one price axis | USDT; BTC |
| Spread and perp (Book first) | the spread and perp − spot side by side on one time axis | ticks; bp |
| Timeline (Timeline) | the session as lanes: book, candles, perp − spot, spread, flow by family, four studies, events | session time; per lane |
| Rewinder (Timeline) | the whole session in memory: warm-up shaded, mid, injections, alerts and the visible window | session time |
| Drawer of panels (Timeline) | the panels that do not fit in the lanes (agents, latencies, alerts, desk), each with a summary | those of each panel |

**Fixed instant.** A click on a lane of the Timeline, on the heat map, on the price or on the spread (and
`Shift`+click on the rewinder, or «Go to» with a time `hh:mm:ss` or `hh:mm:ss.d`) fixes one instant shared by every
panel of Market, in the three layouts: a dashed line marks it on every time axis, the session bar names it in a chip
(«Instant 00:14:27.3 · ✕») and the book, the depth curve, the tape, the book-first order book and the studies strip
show the exact state at it, with «at 00:14:27.3» in their header; the tape ends at the last trade before it. The book
is rebuilt from a periodic copy plus the level changes after it (`web/src/core/store/bookJournal.ts`), within an
explicit memory limit (at most about 26 MiB of changes and 24 MiB of copies, some 10 minutes of a busy book); a panel
that can no longer show the instant says so instead of showing the present. The instant stays put while the session
runs live; in a recording, the seek bar marks it and a seek releases it. `←` / `→`, `Shift` and `Esc` move and
release it (see **Keyboard**).

### Laboratory

<p align="center">
  <img src="docs/img/lab-en.webp" alt="The Laboratory screen after a withdrawal of 50 % of the market makers for 10 s: on the left the parameters of the model by group with their ranges; in the centre the market A, which received the withdrawal, against its twin B without it (mid, spread and depth of each, two heat maps with the marks of the withdrawals), the timeline of the session with its two injections and the impact A − B; on the right the panel to inject an order, a shock of the perpetual or a withdrawal of liquidity, and the own desk" width="100%">
</p>

The Laboratory acts on the live session of the server (`?session=<id>#laboratorio`); on any other source it is
read only and offers «New live session». «Turn on twin B» forks the counterfactual twin; injections can then be
applied now or scheduled, and the impact is measured against B.

| Panel | Shows | Units |
|---|---|---|
| Parameters | the parameters that can be changed, by group (population, intensities, latencies, market makers, fees, seed, window and desk), with the v1.0 value and the allowed range; «Apply and restart» rebuilds the session, values outside the validated domain are marked | agents, events/s, µs and ms, ticks, USDT, bp, × |
| Inject event | a large own order (0.01–50 BTC, market or passive limit), a shock to the perpetual (±1–200 bp, step or ramp, temporary or permanent) or a liquidity withdrawal (10–100 % of the makers for 1–300 s), now or scheduled | BTC; bp; s; % |
| A/B comparison | A, with the change or the injection, against B, the baseline or the counterfactual twin: mid, spread, depth within 1 and 5 bp and a heat map each | USDT; ticks; BTC |
| Laboratory timeline | the whole session: warm-up, the span compared, the present and the injections applied and scheduled | session time |
| Impact (A − B) | shift of the mid, cost of the order, change of spread and depth, recovery time | bp; ticks; BTC; s |
| Studies A · B | VPIN, book imbalance and resilience on A and on B at the same time | dimensionless |
| Own desk | as in Market | BTC; USDT; ms |

A session with injections is fully determined by its specification and its action log: run again from them it
gives the same hashes (`verify --recording`, below).

### Real versus simulated

<p align="center">
  <img src="docs/img/compare-en.webp" alt="The Real versus simulated screen: the window of 21 September 2026 from 12:00 UTC with its span and seed; on the left the real tape replayed (heat map of the book with trades, ladder, price and tape), on the right the model 1.0 driven by the same perpetual with the same panels, on one clock; below, the comparison of the span with the ratio simulated over real of twelve measures" width="100%">
</p>

Choose a window (one of the seven sample windows), a span inside it (10:00–25:00 by default) and a seed, then «Open
the comparison». The first time, the server simulates the window from its start to the span at full speed, with its
progress (under a minute for the default span on the development machine; a later span takes longer); the simulated
and converted tracks are cached (`cache_dir`) for the next time. A window whose inputs are missing says so instead
of opening.

| Panel | Shows | Units |
|---|---|---|
| Real column | the tape replayed step by step: the book rebuilt every 100 ms within the band the server sends (about 19–31 bp from the best price; beyond it the heat map is shaded), the trades and the perpetual | USDT; BTC |
| Simulated column | model 1.0 on the same window and seed, driven by the real perpetual; the perpetual drawn minus the basis of the window | USDT; BTC |
| Comparison of the span | twelve measures for both columns with the ratio simulated / real on a log scale from ÷16 to ×16; «Show table» gives the values and their sample counts | %, BTC, bp; dimensionless |

Stretches where the real tape has no valid book are shaded and left out of the measures of both columns.

### Validation, R1/R2/R3 cross and Filtering

<p align="center">
  <img src="docs/img/validation-en.webp" alt="The Validation screen: the state of the model (valid in the design evaluation, not confirmed out of sample, holdout pending), the 18 of 21 stylised-fact criteria with the cards of those that fail, the pass-through of the perpetual to the spot at 1, 10 and 60 seconds for the model and the real market, and the comparison of real against model" width="100%">
</p>

The three results screens show what the repository publishes, block by block; each block has its help and the
documents it comes from. Their data are generated from the documents by `node web/scripts/results/extract.mjs`,
which stops if a source document changes until its fingerprint is reviewed.

| Screen | Blocks | Units |
|---|---|---|
| Validation | criteria (18 of 21 stylised facts and the cards of those that fail); pass-through of the perpetual at 1, 10 and 60 s; real against model; out-of-sample claims A1–A8 (criteria v1 and the post hoc v2 reading); standardised error of the 17 moments (C99H1 and θ̂); horizon of long runs (24, 96, 336 h); segments (x_dev, pass-through, depth, \|mid − V\|); what the model is for and what it is not | dimensionless beta, ms, bp, z, counts |
| R1/R2/R3 cross | rankings R1 → R2 → R3sh2 → R3; the four hypotheses with CI and Holm p-values; concordance (Spearman ρ, Kendall τ_b); P&L by strategy and environment; decomposition R3 − R1 into costs, fidelity and response; turnover against P&L; execution E1–E5; latency annex; conclusions. A fee selector (retail, VIP9, LP with rebate, no fees) and the set of strategies (17 headline or 22) | bp of the clip notional per six-hour window; bp over arrival |
| Filtering | gross edge against the round-trip cost; gross by predicted quantile; net P&L by entry and environment; improvement over not filtering; passive fill and adverse selection; the case of the dislocation; summary by track | bp per trade; bp per six-hour window; % |

### Sessions

<p align="center">
  <img src="docs/img/sessions-en.webp" alt="The Sessions screen: the current live session on top, then the library of recordings with source, window, seed, duration, injections, hash and verification state, with search and filters; on the right the detail of the chosen recording with its specification, hashes and exports, and below the form for a new session" width="100%">
</p>

| Panel | Shows | Units |
|---|---|---|
| Recorded sessions | the library: simulated sessions, real tapes and comparisons, with window, seed, duration, injections, `log_hash` and verification state; the live session on top; search and filters | simulated time; window as UTC day and hour; file size |
| Detail of a recording | source and model, window, seed, horizon, desk and latency, warm-up, changed parameters, injections, both hashes; actions (play in Market, open in the Laboratory, duplicate, verify, rename, describe, remove) and exports (the recording, its specification, tape and book as CSV, the studies) | simulated time; ms; kB or MB |
| New session | model, window, seed, horizon, own desk and fast warm-up (the first 600 s at full speed) | simulated time |

«Verify» runs a recording again on the server from its specification and action log and compares the hashes; the
states are explained under [Reproducibility](#reproducibility).

## Commands

`marketlab-dash --help` and `marketlab-dash <command> --help` list every option. `--repo-root` (every command)
points at another checkout of the simulator; by default it is the one the binary was built from.

| Command | What it does |
|---|---|
| `serve` | serves the terminal (front end, HTTP API, WebSocket) on `127.0.0.1:8501` (`--addr`, loopback only). `--data <dashboard.toml>` the settings; `--offline` serves only the recordings and the results, no simulation; `--max-live <n>` most live sessions at a time (1 by default); `--web <dir>` another build of the front end; `--allow-origin <origin>` another origin allowed to call it (the development server of the front end, `http://127.0.0.1:8502`) |
| `record` | runs a session to its horizon at full speed and writes its recording: `--preset`, `--seed`, `--duration` (`120s`, `10m`, `1h`), `--seats`, `--actions <log.json>`, `--data`, `--out <file.mlrec>`. The same arguments give the same file, byte for byte |
| `convert-real` | converts a span of a real tape into a recording, through the seal guard: `--window 20260921T12Z`, `--from 600s --to 1500s`, `--depth full` or `band:<bp>` (`band:25` by default), `--data`, `--out` (without it, converts and measures only) |
| `verify` | runs the reference runs and compares `log_hash`, `economic_hash` and event count with the pinned values; non-zero exit status on any difference. `--model v11` the run of model 1.1; `--recording <file.mlrec>` instead rebuilds that recording from its header and compares its hashes; `--skip-real`, `--no-probes`, `--data <dashboard.toml>` (the data roots of the guard and the presets of `--recording`) |
| `export-static` | writes a static site (below): `--out <new or empty dir>`, `--recordings a.mlrec,b.mlrec` or `--all` (from the library), `--web`, `--data` |
| `measure`, `pace`, `check-real` | the measurements the design was decided with, the pacing of a live session, and a check of the real tapes |

### Offline server and static site

`serve --offline` starts no simulator: Sessions lists, plays, imports, renames, describes, downloads and removes
recordings, Market plays them, and the results screens work. Everything that simulates or converts (new
sessions, verify, save, the Laboratory and Real versus simulated) is disabled with the reason; those two screens
explain how to start the server.

`export-static` writes a site that needs no server at all:

```sh
./target/release/marketlab-dash export-static --out site --all
python3 -m http.server --bind 127.0.0.1 --directory site 8080     # or any other file server
```

`export-static` prints a summary (files, recordings, bytes) as JSON. The site is the compiled front end with the
recordings in `recordings/`, their rows in `recordings/index.json` and `static.json`, which tells the page it is
static. Market (playing the recordings or the in-browser synthetic market), Validation, R1/R2/R3 cross, Filtering
and Sessions (read only: list, play, export in the browser) work in it; the Laboratory and Real versus simulated
show why they need the server. The site can be opened anywhere, also on another machine; ranges are not required
from the file server.

### Recordings (`.mlrec`)

A recording holds the same messages as the live WebSocket: a header (the session description with its
specification and action log, an index of chunks), then gzip chunks of about ten simulated seconds, each opening
with a key frame so playback can start at any chunk. Live sessions record from the start; «Save» in Sessions keeps
one in the library; `record` and `convert-real` write them from the command line. The format is in
[`protocol/mlf1.md`](protocol/mlf1.md) §4; every recording written so far stays readable.

## Reproducibility

`verify` runs the reference runs of the model as a live session runs (stepped in quanta of 100 ms, every agent
wrapped in a probe) and compares the three values pinned by version 1.0:

| Run | Inputs | log_hash / economic_hash | Events |
|---|---|---|---:|
| C99H1, synthetic perpetual, 2 s, seed 1 | the repository | `89128788…` / `31ca2f2a…` | 127,754 |
| `configs/sim/default.yaml`, 5 s, seed 1 | the repository | `8ad92ae9…` / `f52b3451…` | 25,121 |
| C99H1, window of 26 September 00Z, 600 s, seed 101 | research inputs | `083b9541…` / `d3204e8b…` | 26,289,402 |

The first two always run. The third needs the inputs of the window, named by three environment variables:

```sh
export MARKETLAB_LIVE_REF_CONFIG=<configurations>/cfg_20260926T00Z.yaml   # its sidecar .ext.yaml next to it
export MARKETLAB_LIVE_REF_BASE_DIR=<research base directory>
export MARKETLAB_LIVE_REF_REPLAY_DIR=<replayed perpetual of the window>
./target/release/marketlab-dash verify
```

```text
c99h1-20260926T00Z-600s-seed101  (600 s simulated, seed 101, probes on, 20.5 s of wall time)
  log_hash       obtained 083b9541d0be8007f24f7f70bca745b876ce1699e7c9dca8553dd8f5cc4ac3ae
                 expected 083b9541d0be8007f24f7f70bca745b876ce1699e7c9dca8553dd8f5cc4ac3ae  OK
  economic_hash  obtained d3204e8b6f2f6dbbae6fe4aec024ef22d1184698021439b22db4d891136bc736
                 expected d3204e8b6f2f6dbbae6fe4aec024ef22d1184698021439b22db4d891136bc736  OK
  event_count    obtained 26289402
                 expected 26289402  OK
  => OK
3 of 3 reference runs match
```

Without them the third run is reported as `SKIPPED (the location of the real window is not configured …)` and the
summary says `2 of 2 reference runs match`. These paths pass through the seal guard with the data roots of the
settings: those of `--data <dashboard.toml>` when given, else the built-in ones (the repository and the default
locations). The whole check takes about half a minute. `verify --model v11` checks the one
90 s run of model 1.1.

**«Identical to v1.0» and «reproducible».** These are the two good outcomes of verifying a recording (in Sessions
or with `verify --recording`):

- **reproducible**: run again from its specification and action log, the recording gives the same hashes it
  carries. Every simulated session should be: parameters, injections and an own desk are all in the log.
- **identical to v1.0**: besides, the session *is* one of the pinned reference runs (the reference model, the
  same window, seed and horizon, no changed parameters, no injections, no desk), so its hashes are those of version
  1.0. A session that differs in any of these can be reproducible but is never identical; neither is a session of
  an experimental model.

The `log_hash` depends on the horizon (each print of the perpetual schedules the next one), so hashes are only
compared at the end of a session and with the same horizon. Real tapes and comparisons carry no specification to
run again: their verification is «not applicable».

## Tests

From `dashboard/`:

```sh
cargo test --release --workspace                # server, stepping API, guard, protocol fixtures
(cd web && npm test)                            # front end: decoder, stores, studies, alerts, i18n
node --test web/scripts/results/                # extraction of the published results, with sentinels
```

With the three `MARKETLAB_LIVE_REF_*` variables set, the tests of the real window run too; the longest ones are
`#[ignore]` and run with `cargo test --release --workspace -- --ignored`. Some integration tests of the server
(presets, guard, comparison, seams) read the research inputs at the built-in data locations and assert that they
are there: on a machine without those inputs they fail, and they say which input is missing.

**End to end** (`web/e2e/`): scripts that start the server, open the pages in a headless browser, drive them and
take screenshots, each audited for text that does not fit. The browser is the headless Chromium of the
`@sparticuz/chromium` npm package (with its own libraries, software WebGL and a fallback font), so nothing has to
be installed with the system's package manager: `npm ci` fetches it and the first run unpacks it, about 210 MB,
into `web/node_modules/.cache/chromium-headless` (`MARKETLAB_BROWSER_DIR` moves it). Build the front end and the
server first.

| Script | What it checks |
|---|---|
| `live/run.mjs` | a live session: 1× and 10×, pause, step, reconnection, the painted ladder against the kernel's book (`--skip-reference` without the inputs of the 26 September window) |
| `lab/real.mjs` | the Laboratory against the server: parameters, injections, twin, impact, `verify --recording` |
| `compare/real.mjs` | Real versus simulated (needs the real tapes) |
| `sessions/server.mjs`, `offline.mjs`, `static.mjs`, `tour.mjs` | Sessions against the server, `serve --offline`, a site of `export-static`, the guided tour |
| `results/results.mjs` | the results screens and their sentinels (served with `npx vite preview`) |
| `visual-matrix.mjs`, `visual-states.mjs` | the three layouts × two languages × 1440×900 and 1920×1080 × states, with the overflow audit |
| `shot.mjs` | one screenshot of any address, with the overflow audit |

The scripts take their options on the command line (the header of each lists them) and read these variables:

| Variable | Default | What |
|---|---|---|
| `CARGO_TARGET_DIR` | `dashboard/target` | where the server binary is (`release/marketlab-dash`) |
| `DASH_E2E_DIST` | `web/dist` | the build of the front end |
| `DASH_E2E_SHOTS` | `web/shots` | where screenshots go |
| `DASH_E2E_TMP` | the system's temporary directory | scratch directories of the servers they start (removed at the end) |

For example:

```sh
cd web
node e2e/live/run.mjs --skip-reference
node e2e/shot.mjs --url "http://127.0.0.1:8501/?lang=en#validacion" --out /tmp/validation.png --width 1440 --height 900 --lang en
```

## Architecture and extending

```text
 marketlab-live (crate)            marketlab-dash (crate, binary)                 web/ (TypeScript, React)
 World: the unchanged simulator  → sessions, recorder, guard, library   ⇄ WebSocket ⇄  stores → panels, studies,
 stepped in 100 ms quanta,          HTTP API, WebSocket (MessagePack)    mlf/1        alerts; results screens
 probes, desk, injections, twin                                                       from the published documents
```

- **`crates/marketlab-live`**: the world by steps. It builds a `Kernel` from a configuration exactly as the
  official runner does, advances it quantum by quantum, reads the book and the accounts, hosts the own desk,
  applies injections and forks the counterfactual twin. The model registry (`model.rs`) declares each model with
  its parameters, presets and reference runs.
- **`crates/marketlab-dash`**: the server (axum and tokio). One simulation thread per live session, a recorder,
  the library, the converter of real tapes and the seal guard.
- **Protocol `mlf/1`** ([`protocol/mlf1.md`](protocol/mlf1.md)): binary WebSocket messages in MessagePack, with
  frames of one 100 ms quantum (book deltas, trades, references, agents), a key frame every 5 s, session events and
  the HTTP API. The same messages are what a recording stores. Samples in `protocol/fixtures/`.
- **`web/`**: React, dockview for the workspace, WebGL2 and Canvas2D renderers of our own for the book, the heat
  map and the tape, uPlot for time series, SVG with d3 for the results. Every visible string comes from the
  dictionaries of `web/src/i18n/` (Spanish and English) and the long texts from `web/src/content/`.

**Seams** for what comes next (another model on the same core, an external or hybrid source that emits `mlf/1`,
a linked instrument such as an endogenous perpetual with its own book, market phases and a trading calendar) are
in place and documented in [`docs/EXTENDING.md`](docs/EXTENDING.md), with recipes and what is not solved.

### Adding a study

Studies are plugins of the page: they run on every source (live, recordings, real tapes) and the strip, the
charts and the alert editor pick them up from the registry. The full guide, with a template, is
[`web/src/studies/README.md`](web/src/studies/README.md). In short:

1. `web/src/studies/<id>/index.ts`, default-exporting a `StudyDefinition` (id, order, parameters and presets,
   outputs with units and ranges, views, default alert rules and `create(params, source)` returning an
   `update(input, values, progress)` called once per quantum, with no look-ahead and no allocation per quantum).
2. Its strings in `web/src/i18n/studies.es.ts` and `studies.en.ts` (the type check fails if one is missing).
3. Its panel, `web/src/panels/study-<id>/index.tsx`: `export default studyPanel("<id>");`, and its help in
   `web/src/content/panel-help.es.json` and `.en.json`.
4. `web/src/studies/<id>/<id>.test.ts`: a case worked out by hand, a batch reference on the recorded session and
   the warm-up; `npx vitest run src/studies/perf.test.ts --silent=false` prints the cost per quantum.

### Adding a panel

Every `web/src/panels/<id>/index.tsx` that default-exports a `PanelPlugin` is a panel; nothing else registers it.

```tsx
// web/src/panels/my-panel/index.tsx
import type { ReactElement } from "react";
import { useI18n } from "../../i18n";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { MyRenderer } from "./renderer";          // draws on a canvas from the store, once per frame at most

function MyPanel(): ReactElement {
  const store = useFeedStore();                   // the feed of the session: book, trades, series, agents
  const { t, fmt } = useI18n();
  const { containerRef } = useRenderer((container) => new MyRenderer(container, store, t, fmt), [store]);
  return <PanelFrame panelId={plugin.id} title={plugin.title} bodyRef={containerRef} />;
}

const plugin: PanelPlugin = { id: "my-panel", title: "panel.myPanel.title", Component: MyPanel };
export default plugin;
```

Then: the title and any other string in both dictionaries (`web/src/i18n/es.ts` and `en.ts`); its help under
`panels.my-panel` in both `panel-help` files and its id in the list of panels of
`web/scripts/results/content.test.mjs`, which checks that both languages have the same panels; and its place in a
layout of `web/src/workspace/layouts/market.ts` (`{ panels: ["my-panel"] }`). `PanelFrame` gives it the header,
the «?» help, the pop-out and the legend; `web/src/panels/spread/` is a small complete example. Colours come
only from the tokens of `web/src/ui/tokens.css`.

## Publishing

Nothing is published by default: the server listens on loopback only. The options, from the simplest to share to
the most open:

1. **Static site** (recommended to show it): `export-static` with the chosen recordings, served by any file server
   or static hosting. No simulator and no open port of the machine; Market, the recordings and the results work,
   the Laboratory and Real versus simulated do not.
2. **An identity-aware proxy in front of the live server**: users sign in before any request reaches the
   service, which keeps listening on loopback behind the proxy. Everything works; it costs a load balancer or a
   proxy to run, and the machine's CPU is shared by whoever is connected (`--max-live`).
3. **An IP allow list** in the firewall in front of a proxy to the server: the simplest, and the least safe.

## License

As the rest of the repository: the code under the [PolyForm Noncommercial License 1.0.0](../LICENSE), the
documentation and figures under [CC BY-NC 4.0](../LICENSE-DOCS). The front end bundles the Inter typeface (SIL Open
Font License 1.1).
