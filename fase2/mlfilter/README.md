# mlfilter: ML signal filtering on top of frozen taker strategies (study 2)

Study 2 asks whether a learned filter can turn the microstructure taker signals of study 1 (`../xover`) from losing to
profitable under realistic fees. The three frozen takers are **T3** (level-1 order-flow imbalance), **T4** (perp -> spot
lead-lag) and **T5** (microprice / L1 imbalance). Each trades often and pays a round-trip cost of 4.6 bp (VIP9 taker
fees), more than its predictable gross edge. A *filter* decides, for every signal event of a base strategy, whether to
execute it, with which size, exit rule and order type (market or passive), or to abstain.

Four independent approaches (tracks) were developed against the same harness, each with its own literature review,
iterative design and preregistration, and evaluated by one common evaluator on the same windows.

| Dir | Role |
|---|---|
| `common/` | shared harness: `mlfcommon` package, tests, examples, tools (this document, "Harness") |
| `track0-metalabel/` | track 0: meta-labelling with gradient boosting (LightGBM) on triple-barrier / net-PnL labels; the baseline. Owns the official evaluation and the baseline reference |
| `track1-deep/` | track 1: deep sequence models over book/flow context bars (TCN and variants, GPU training), plus a mechanistic perp-dislocation rule for T4 |
| `track2-rl/` | track 2: contextual bandits / reinforcement learning with fee-net reward (direct-method linear policy over execution/exit/hold arms) |
| `track3-discovery/` | track 3: typed genetic programming for rule discovery with multiple-testing control (PBO via CSCV, deflated Sharpe) |
| `gpu/` | Vertex AI custom-job scripts for track-1 GPU training (see `gpu/README.md`) |

Each track directory also holds `official.json` (the evaluated entries) and `FROZEN` (sha256 of its preregistration).
Tracks 1 to 3 are documented in their own directories.

## How a filter plugs into xover

`mlfcommon.wrapper` registers the `MLF` strategy in the xover SDK registry. `MLF` wraps one frozen base taker (T3, T4
or T5) unchanged and gates only its entry decision:

1. When the base is flat, out of lockout and its signal fires, the wrapper builds a `SignalEvent`
   (`mlfcommon.events`): side, the feature vector `FEATURES` at decision time, the book, and the last seconds of 100 ms
   context bars. No date or absolute price is ever exposed.
2. It asks the filter (`mlfcommon.filter.SignalFilter.decide`) for a size, or for a `Decision` (interface v2,
   `mlfcommon.actions`): size, exit rule (`base`, `time`, `barrier` tp/sl/trailing, `model` via `on_position`) and
   market or passive execution of each leg (post-only, TTL, expiry behaviour).
3. Size 0 means abstain: the base takes its usual lockout and the next event comes later. A default decision is executed
   by the base itself; any other by the wrapper's managed-trade machine. With `{"builtin": "accept_all"}` the wrapper is
   bit-for-bit the base strategy (checked by `common/tests`).

A filter is a Python class in a module file plus optional artifacts; module and artifacts are loaded by absolute path
with a pinned sha256, so a spec identifies exactly one frozen filter. Spec:

```
{"base": "T5", "size_max": 1.0,
 "filter": {"module": "/abs/filter.py", "sha256": "...", "class": "MyFilter", "params": {...},
            "artifacts": {"model": {"path": "/abs/model.bin", "sha256": "..."}}}}
```

Built-in filters for tests and references: `accept_all`, `reject_all`, `threshold`. Worked examples are in
`common/examples/` (v1 logistic filter with an `.npz` artifact, v2 passive/barrier filter, entry specs with paths
relative to the JSON file).

## Harness (`common/mlfcommon`)

| Module | Role |
|---|---|
| `events.py` | `FEATURES` vector, 100 ms context bars (`ContextRecorder`), `SignalEvent`, `TradeOutcome` |
| `filter.py` | `SignalFilter` interface, sha256-pinned loader, built-in filters |
| `actions.py` | interface v2: `Decision`, `PositionView`, allowed hold set |
| `wrapper.py` | the `MLF` strategy, managed trades (barrier / model exits, passive legs), development-record mode |
| `dataset.py` | builds the development dataset: every signal event of T3/T4/T5 in R2 over the calibration and pilot windows, with features, execution labels, forward returns, triple-barrier labels and passive-fill times; data card; export |
| `data.py` | loading events and context bars; `ctx_matrix` (identical offline and online); label-only helpers `forward_path`, `dev_tape` |
| `cv.py` | day-block purged / embargoed CV (Lopez de Prado 2018), offline policy PnL, day-block bootstrap CI |
| `passive.py` | offline simulator of post-only fills following the R1 / R2 rules |
| `devreplay.py` | quick replay of filter specs on development windows in R1 / R2 (same code path as the official run) |
| `official.py` | the official evaluation (below) |

Development discipline: the development set covers 21 Sep - 15 Oct 2026 (calibration + pilot windows). Development tools
refuse every evaluation window (token date > 20261015). Recommended protocol: model selection with purged day folds on
calibration, one look at the pilot, `devreplay` in R2, then freeze.

## Track 0 (`track0-metalabel/`)

Meta-labelling (Lopez de Prado 2018, ch. 3 and 10) with LightGBM. Per event, one regressor per action predicts the net
bp at the target fee; the policy takes the best action if its prediction exceeds a threshold `theta` chosen by purged
CV on calibration, and abstains otherwise (abstaining always is in the grid). The action menu (`code/actions.py`)
spans the base rule, market entry with timed exit and passive entries/exits; labels use triple-barrier outcomes and
the passive-fill simulator.

| File | Role |
|---|---|
| `filter_t0.py` | `MetaLabelGBM` filter (loads one LightGBM model per action) |
| `code/features.py` | design matrix shared by training and the online filter |
| `code/actions.py` | action menu, offline labels, net bp, sequential policy evaluation |
| `code/cv_select.py` | purged CV, theta selection, one pilot look (variants `v1` entry-only, `x` extended menu) |
| `code/cv_clf.py` | textbook classifier variant (triple-barrier / sign labels, probability threshold) |
| `code/train_final.py` | refit of the chosen entries on calibration + pilot, with sha256 manifest |
| `code/explore.py`, `code/explore_h.py` | exploratory regressions (is there a tail above cost? does a longer horizon help?) |
| `official.json`, `FROZEN` | frozen entries (`t0_T3/T4/T5`, filter `reject_all`) and preregistration hash |

Commands (from `track0-metalabel/`, with a venv holding lightgbm; needs the development dataset):

```
python code/cv_select.py T5 x --fee vip9 --out runs/cv
python code/cv_clf.py T3 --out runs/cv
python code/train_final.py T5 x
```

## Frozen and hash-pinned files

The official evaluation consumes frozen records. These files are referenced by sha256 in the preregistrations and in
the `official.json` specs, and must stay byte-identical; they are archival and keep their original absolute paths:

- every `official.json` and `FROZEN`, and everything under `*/artifacts/`;
- the filter modules: `track1-deep/code/mlf1/filter_deep.py` (TorchScript deep filter),
  `track1-deep/code/mlf1/filter_gap.py` (T4 perp-dislocation rule),
  `track2-rl/filter.py` (contextual-policy filter) and `track3-discovery/t3d/filter_rule.py` (evaluates a discovered
  rule program from a JSON artifact).

The recorded paths (`/data/scratch-operator/...`) are research-machine paths. `mlfcommon.official` remaps them at load
time (see below); the specs are never edited and the sha256 of every module and artifact is still verified.

## Official evaluation

`python -m mlfcommon.official` evaluates frozen tracks on the 83 evaluation windows (16 Oct - 7 Nov 2026) with the
study-1 protocol, in R1 and R2 (real tape), R3 (bridge to the matching engine, 2 ms latency) and R3sh1 / R3sh2 (R1 / R2
rules on the shadow tape of the same window and seed), at four fee tables, with day-block bootstrap CIs (B = 10000).
Unfiltered T3/T4/T5 of study 1 and the track-0 baseline are the references.

```
python -m mlfcommon.official plan TRACKDIR [TRACKDIR...] --batch NAME   # verify freezes, write the job list
python -m mlfcommon.official launch NAME [--par 8]                      # run (resumable; STOP after a job fails twice)
python -m mlfcommon.official status NAME
python -m mlfcommon.official report TRACKDIR                            # tables under runs/official/<track>/report
```

Track contract: `TRACKDIR/official.json`, `TRACKDIR/FROZEN` (sha256 of `PREREG.md`), and a `PREREG.md` (the copy in
`docs/fase2/mlfilter/<track>/` is used when the track directory has none) that contains the sha256 of `official.json`.
An entry whose frozen filter is exactly `{"builtin": "reject_all"}` takes the "never trades" shortcut (R3 verified on
every 17th window, others substituted by 0).

Path remapping (`official.py`): any path under the recorded root `/data/scratch-operator/mlfilter` resolves under
`MLFILTER_ROOT`, any under `/data/scratch-operator/xover` under `XOVER_ROOT`; a recorded interpreter that does not exist
is replaced by `MLF_PYTHON` or `sys.executable`.

### Environment variables

| Variable | Meaning | Default |
|---|---|---|
| `MLFILTER_ROOT` | local root of this tree | `fase2/mlfilter` of the repository |
| `XOVER_ROOT` | local root of study 1 | `fase2/xover` |
| `XOVER_DATA` | market tapes and caches | `$XOVER_ROOT/cache` |
| `XOVER_R3_BIN` | R3 bridge binary | `<repo>/target/release/xover-r3` |
| `MLF_PYTHON` | interpreter for official jobs | `sys.executable` |
| `MLF_CPU_WRAPPER` | optional command prefix per job (e.g. `nice -n 19`, or `common/tools/cpu.sh`) | none |
| `MLF_OFFICIAL_DRY` | dry run on two pilot windows, separate output | unset |
| `GCP_PROJECT`, `GCP_REGION`, `GCS_BUCKET`, `GCP_ACCOUNT` | required by `gpu/` scripts | none |

## Running

```
common/tools/mkvenv.sh                      # venv that sees fase2/xover and fase2/mlfilter/common (no install of either)
.venv/bin/pip install numpy pandas pyarrow scipy pyyaml tabulate pytest lightgbm      # plus torch for track 1
python -m pytest -q common/tests            # harness tests (tape-dependent ones skip without market data)
python -m mlfcommon.dataset build TOKEN     # development dataset, one window (needs the tape)
python -m mlfcommon.devreplay common/examples/entries_example.json --windows pilot --envs R2
```

R3 runs additionally need the Rust bridge binary of `xover` (`XOVER_R3_BIN`).

## Data

Market data (tapes, the development dataset `common/data/dev/`, `common/data/export/`) is **not redistributed**. Without
it only the unit-level tests, the spec/path/hash checks and the code itself can be exercised. The development dataset is
rebuilt from the real tapes of the 97 development windows with `mlfcommon.dataset`; its layout and columns are described
by the generated `DATA_CARD.md`.

## Design, preregistration and results

The design documents, literature reviews, preregistrations, frozen `official.json` records, results and official tables
are in Spanish under [`docs/fase2/mlfilter/`](../../docs/fase2/mlfilter/README.md) (overview and results summary;
`arnes/HARNESS.md` for the harness; `trackN/{LITERATURA,DISENO,PREREG,RESULTS}.md` and `trackN/tablas/` per track).
Headline result: with VIP9 taker fees no track beats abstaining; the structural ceiling is a predictable gross edge of
about 1 to 1.4 bp per trade against a 4.6 bp round trip.
