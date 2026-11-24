# Extending the dashboard: models, instruments, phases and calendars

## Resumen en español

El panel de MarketLab tiene cuatro costuras para crecer sin rehacer el protocolo, las grabaciones ni los paneles.
Ninguna construye un modelo ni un mercado nuevo, y con sus valores por defecto nada de lo que hoy se produce o se
ve cambia: las tramas y los eventos de las sesiones de referencia son idénticos byte a byte a los del borrador 6,
`verify` sigue dando 3 de 3 y las grabaciones anteriores se siguen leyendo.

1. **Registro de modelos** (`crates/marketlab-live/src/model.rs`). Cada modelo aporta su registro de
   comportamientos en el núcleo, su catálogo de parámetros, sus preajustes y sus ejecuciones de referencia con los
   hashes fijados. C99H1 (la v1.0) es el modelo por defecto. La v1.1 está registrada como segundo modelo
   experimental y solo se ofrece si `dashboard.toml` lo pide (`experimental_models = ["v11"]`). `GET /api/meta`
   lista los modelos y cada preajuste dice el suyo. En el Laboratorio aparece una lista «Modelo» solo si hay más de
   uno.
2. **Instrumento** como dimensión del protocolo (`mlf/1`, borrador 7, §2.5). Cada fuente declara sus instrumentos
   en `hello`. Una trama de un instrumento distinto del 0 lleva `inst`. El perpetuo de referencia es el
   instrumento 1, de tipo cinta externa.
3. **Fase de mercado y calendario.** Hay un evento `phase` (continuo, subasta, cerrado o suspendido) con precio y
   volumen indicativos opcionales, y un calendario opcional por instrumento. Por defecto no se emite nada.
4. **Front.** El front tiene almacenes por instrumento. La barra de sesión muestra la fase cuando no es
   «continuo». Los gráficos de tiempo y el rebobinador sombrean lo que el calendario deja cerrado.

Queda sin resolver, y se explica en la última sección:

- Los asientos se alojan en t = 0.
- El acoplamiento de intensidad está precalculado.
- Un perpetuo endógeno necesita un modelo nuevo en Rust y un segundo libro en el núcleo.
- Las subastas necesitan casar por precio único en el núcleo.
- Los ejes de tiempo sombrean los huecos de cierre, pero todavía no los comprimen.

---

The rest of this document is the reference: for each seam, what it assumes today, where it lives, its defaults
and the tests that cover it. Recipes and open problems follow. The contract between server and clients is
`protocol/mlf1.md`. This document does not repeat it; it says where each part of it is implemented.

## Seam 1: the model registry

**What it assumes today.** A *model* is a population of agents and behaviours that the simulator core runs. It
does not include the core itself, which every model shares: the exchange, the kernel, latencies and the order
book. Building a world takes a `WorldSpec`. The spec names its model by id (`spec.model`), and the model
registers what the world needs:

- agent types in the core's `AgentRegistry`;
- extension behaviours in its `ExtRegistry`.

The model also says:

- which parameters the Laboratorio may change;
- how to read and patch them in a configuration and its sidecar;
- which presets it offers;
- which reference runs pin its hashes.

**Where it lives.**

- `crates/marketlab-live/src/model.rs` has:
  - the trait `Model`;
  - `PresetDef` and `PresetInputs`, where a preset is built from repository files (`Repo`), a window of the study
    (`Window`) or the 26 September reference window (`ReferenceWindow`);
  - `ReferenceRoots`;
  - the two models, `C99h1` and `V11`;
  - the registry (`all`, `get`, `DEFAULT_MODEL`);
  - `repo_spec`.
- `crates/marketlab-live/src/build.rs` (`make_factory`) asks the model of the spec to register itself. Before the
  registry, the C99H1 behaviours were registered by hand at this point.
- `crates/marketlab-live/src/config.rs` and `params.rs` patch and read parameters through the model of the spec,
  never through a fixed catalogue.
- `crates/marketlab-live/src/reference.rs` holds the reference runs: the three C99H1 ones and
  `v11_synthetic_90s`.
- `crates/marketlab-dash/src/settings.rs` builds the presets of every offered model (`Presets::detect`,
  `Preset::of`). `Settings::models()` is the reference model plus the experimental ones named in
  `experimental_models`. `models_json()` is the `models` list of `/api/meta`.
- `crates/marketlab-dash/src/params.rs`: validation (`check_overrides`) and the `params` of `/api/meta` use the
  model of the preset.
- `crates/marketlab-dash/src/verify.rs`: `marketlab-dash verify --model <id>` runs the reference runs of a model.
  Without the option it runs the three C99H1 ones, as before.
- `crates/marketlab-dash/src/session.rs` (`respec`) and `rerun.rs` (`verify --recording`) rebuild with the model
  the recording names. A recording without `spec.model` is C99H1.
- Front:
  - `web/src/core/api.ts` has `ModelInfo`, `modelsOf`, `modelOfPreset` and `DEFAULT_MODEL`. A server before draft
    7 is read as one model with every preset.
  - `web/src/screens/lab/models.ts` names models and fills the «Preajuste» chip.
  - `web/src/panels/lab-parameters/NewSession.tsx` shows the «Modelo» list when there is more than one model.

**Defaults.**

- `spec.model` is `c99h1`, and `experimental_models` is empty. `/api/meta` then has one model, and the Laboratorio
  shows nothing new.
- `spec.model` and `presets[].model` are additive keys of `hello` and `/api/meta`. The frames do not change.
- C99H1 produces the same bytes as before the registry. This is checked by:
  - `verify` 3/3, with the same `log_hash`, `economic_hash` and event counts;
  - the H0 hash tests;
  - recording four sessions with the binary before and after, and comparing them message by message
    (`tests/seams.rs`, `recordings_of_two_builds_compare_equal`).

**The second model (v1.1).** `marketlab-v11` registers one agent type (`V11HftArb`) on top of the C99H1
behaviours. Registering it takes a few lines. Its default run (synthetic perpetual, seed 1, 90 s) reproduces the
published hashes, with and without probes:

| `log_hash` | `econ_hash` | events |
|---|---|---|
| `0aec0f0c…` | `1079a81f…` | 8 520 607 |

It is offered only behind `experimental_models = ["v11"]`, because it is not validated against the real market.
Its Laboratorio catalogue holds only the seed and the desk latency. Its other parameters live in its own
configuration keys, and the C99H1 patches do not apply to them.

**Tests.**

- `crates/marketlab-live/tests/models.rs`:
  - the default model of every spec;
  - v1.1 reproducing its pinned hashes through the registry;
  - a configuration that needs its own model;
  - the catalogue belonging to the model.
- `crates/marketlab-live/src/model.rs` (unit tests): unique ids and presets, and the v1.1 catalogue.
- `crates/marketlab-dash/tests/seams.rs` (`the_second_model_is_offered_only_when_asked`):
  - the flag;
  - the v1.1 parameters and their refusals;
  - a two-second v1.1 session whose `hello` names the model.
- `web/src/screens/lab/models.test.ts`.

## Seam 2: the instrument as a dimension of the protocol

**What it assumes today.** Every world has one order book: instrument 0, the feed's own book. Its prices are
offsets from the feed's `price_base`. The perpetual that drives it is an external tape whose prints travel in the
`ref` block of the frames of instrument 0. Draft 7 names both:

- Every feed declares `instruments` in `hello`. Instrument 0 is `book: "own"`, `role: "traded"`. When the feed has
  a reference, instrument 1 is `kind: "perp"`, `role: "reference"`, `book: "tape"`, `of: 0`, with `base_ticks`.
- A frame of an instrument other than 0 carries `inst`. The key is never written for instrument 0.
- Frames of another instrument follow the frame of instrument 0 for the same quanta, the way feed 1 follows feed
  0. Because of that, the hub, the history from `from_q` and the chunking of recordings, which cut at the key frames
  of instrument 0, need no change.

**Where it lives.**

- Server:
  - `crates/marketlab-dash/src/instrument.rs`: `declare` builds the list from the feed. It also has the phase
    constants, `phase_event` and `Calendar`.
  - `wire.rs` (`Frame.inst`, skipped when `None`).
  - `framer.rs` (`Framer::for_instrument`).
  - `engine.rs` (`feed_json` declares the instruments; an action with `inst` other than 0 is refused).
  - `realtape.rs` (the real feed declares the same two instruments, the perpetual as `BTCUSDT-PERP`).
  - `rerun.rs` (`verify --recording` compares the frames of instrument 0 and skips the others).
- Front:
  - `web/src/core/protocol/types.ts` (`InstrumentDescription`, `FrameMessage.inst`).
  - `decode.ts`: invalid `instruments` are dropped and `inst` is checked.
  - `peek.ts` (`inst` in the envelope).
  - `instruments.ts`:
    - `instrumentsOf` derives the list for recordings of earlier drafts;
    - `instrumentFeed` is the description a store of another instrument works with.
  - `web/src/core/session.ts`: `FeedSession.store(feed, inst)`, with one `FeedStore` per own-book instrument other
    than 0 (`instrumentStores`). Frames are routed by `inst`.
  - `web/src/core/sources/liveSource.ts`: continuity and key frames are tracked per instrument.

**Defaults.** One instrument with its own book, and the perpetual as a tape. No frame carries `inst`, so frames
and events are the bytes of draft 6. `hello` gains only the `instruments` key.

The panels read the store of instrument 0. The frames of another instrument go to their own store and never touch
it. A panel that wants another instrument asks `session.store(feed, inst)`. No panel offers a choice of instrument
yet: no model has a second book.

**Tests.**

- `crates/marketlab-dash/tests/seams.rs`:
  - `the_recordings_of_earlier_drafts_are_written_again_byte_for_byte`: every message of the draft-6 fixtures in
    `protocol/fixtures/legacy/` is equal, byte for byte, to today's. `hello` is equal once the draft-7 keys are
    removed.
  - `the_synthetic_recording_of_the_seams_is_up_to_date_and_reads_back`: it writes
    `protocol/fixtures/seams/two-instruments-phases.mlrec` and reads it back. That file has two own-book
    instruments, a calendar and phase changes. Regenerate it with `MLF_UPDATE_FIXTURES=1`.
- `crates/marketlab-dash/src/instrument.rs` (unit tests).
- `web/src/core/protocol/seams.test.ts`:
  - one store per instrument, with its own units and book;
  - the draft-6 recordings replayed into today's stores;
  - the derived instruments equal to the declared ones.
- `web/src/core/sources/liveInstruments.test.ts`: the live source passes both instruments on.

## Seam 3: market phase and calendar

**What it assumes today.** The market of every model trades without interruption: one phase, continuous, and no
calendar. Draft 7 adds two things:

- A `phase` event: `feed?`, `inst?`, `phase`, `indicative?` `{p, q}` and `until_ns?`.
- An optional `calendar` per instrument in `hello`: `{sessions: [[open, close], …], auctions?: [[from, to], …]}`,
  in ns of the session.

A client that has seen no `phase` event since the session started, or since it jumped, takes the phase the
calendar implies at the instant shown. Without a calendar it takes continuous trading.

**Where it lives.**

- Server: `crates/marketlab-dash/src/instrument.rs`:
  - `PHASE_*` and `PHASES`;
  - `phase_event(ts, feed, inst, phase, indicative, until_ns)`, which leaves out `feed` and `inst` when they are 0;
  - `Calendar::{to_json, closed_gaps}`.
- Front:
  - `web/src/core/protocol/instruments.ts`: `calendarPhase`, `closedGaps`, `PhaseState` and `phaseOfEvent`.
  - `web/src/core/session.ts`: `FeedSession.phase(feed, inst, tNs)`. Phases are cleared on a jump and on a new
    session.
  - `web/src/app/MarketPhaseBadge.tsx`: the session bar shows the phase while it is not continuous. The bar has
    room for the name only. The indicative price and volume, and the end of the phase, go in its title.
  - `web/src/app/appState.ts` (`markCalendar`) turns the closed gaps into `closed` time marks
    (`web/src/core/marks`).
  - The marks are shaded in:
    - `web/src/panels/shared/marks.ts`, for every chart built on it;
    - `web/src/studies/ui/chart.ts`;
    - the rewinder (`web/src/panels/rewinder/renderer.ts`).
  - Strings: `web/src/i18n/seams.es.ts` and `seams.en.ts`.

**Defaults.** No event is emitted and no calendar is declared. The badge stays hidden and nothing is shaded.

**Tests.**

- Unit tests in `instrument.rs`.
- `seams.test.ts`:
  - the phases follow auction → continuous → closed for both instruments;
  - the indicative price and the end are kept;
  - the calendar speaks after a jump.
- `web/e2e/seams/phases.mjs`, a screen test on the synthetic recording:
  - the bar shows the auction, with its indicative price and volume in the title, then nothing during continuous
    trading, then «closed»;
  - the rewinder shades the closed span;
  - there are no page errors and no overflow.

## Seam 4: panels aware of instrument and phase

This seam is covered by the front parts above:

- stores per instrument;
- frames routed by `inst`;
- the badge of the phase;
- the shading of closed spans.

Two choices were made:

- **Shading rather than compression.** The time axes shade closed gaps. They do not compress them: compressing
  needs a piecewise mapping of time to pixels in every chart, and no market has a calendar yet.
  `closedGaps` already gives the spans such a mapping would remove.
- **A small phase reader.** The phase is read by `FeedSession.phase`, so any panel can show it in its own place.
  An example is a ladder that greys out during an auction and draws the indicative price.

Neither changes anything with the defaults. This was checked with before and after captures of Mercado,
Laboratorio and «Real frente a simulado», in both languages and at both sizes, and with the overflow checker
(`web/e2e/overflow.mjs`).

## Recipes

### A model on the same core

1. Write its agents and behaviours in a crate of their own, outside `dashboard/`. Expose a `register` function, as
   `marketlab-v11` does. Add it to `dashboard/Cargo.toml` as a path dependency.
2. In `crates/marketlab-live/src/model.rs`, implement `Model`:
   - `id`, `label` and `experimental` (true until it is validated);
   - `register`, which registers its agent types and behaviours (reusing the C99H1 behaviours if it builds on
     them);
   - `catalog`, `check`, `read`, `patch_config` and `patch_sidecar`, for the parameters the Laboratorio may change.
     Start with the seed and the desk latency, which every model shares, as `V11` does.
   - `presets`, which names the configuration, the sidecar, the replay directory and the defaults;
   - `references`, which returns its pinned runs.
3. Add the model to `MODELS`. Add its reference run to `reference.rs`, with hashes obtained from its own runner
   (not from the dashboard).
4. Test it:
   - add a test like `a_second_model_reproduces_its_pinned_hashes`, with and without probes;
   - run `marketlab-dash verify --model <id>`;
   - set `experimental_models = ["<id>"]` in `dashboard.toml` and open the Laboratorio.
5. Give it a name in the dictionaries (`model.<id>` in `seams.es.ts` and `seams.en.ts`). Without one, the label of
   the server is shown.

### An external or hybrid source that emits mlf

1. Produce the messages of `protocol/mlf1.md`:
   - a `hello` with `source: "real"` or `"sim"`, `caps` saying what the feed offers, and its `instruments`;
   - frames that start with a key frame and are contiguous per instrument;
   - optional `ev` events.
   `marketlab-dash/src/realtape.rs` is a complete example built from a tape of trades and book updates.
   `framer.rs` builds frames from a book.
2. Write a recording with `recording::header` and `recording::write_file`, cutting a chunk at each key frame of
   instrument 0. Any recording opens in the front (`?source=recording&rec=<url>`) and in the server's library.
3. A live source runs as a session of the server (`session.rs`, `hub.rs`): the hub only needs the `Envelope` of
   each message.
4. `verify --recording` can only replay what a model of the registry built. A hybrid source that is not
   reproducible from a spec should declare `caps.hashes: false`.

### A linked instrument, such as an endogenous perpetual

1. In the core, which is not done (see below), the world needs a second book and the agents need to trade on it.
2. In `marketlab-live`, `WorldMeta` and the world's market data need the second book.
3. In `marketlab-dash`:
   - declare instrument 1 with `book: "own"` (`instrument::declare` takes the description of the feed, so extend
     it with the second book);
   - build a second `Framer` with `.for_instrument(1)`;
   - publish its frame right after the frame of instrument 0 for the same quanta;
   - send its `ref` with the frames of the instrument it drives.
4. The front creates the store for it on `hello`. A panel shows it through `session.store(feed, 1)`. A choice of
   instrument in the panel header is the remaining step.
5. `verify --recording` compares the frames of instrument 0. Extend `rerun.rs` when instrument 1 must be compared
   too.

### Phases and a calendar

1. Declare the calendar in `instruments[i].calendar` with `Calendar::to_json()`.
2. Emit `instrument::phase_event` at each change, at the boundary it takes effect, through the same event path as
   `status`. During an auction, announce `indicative` again as it changes.
3. The front shows the phase and shades the closed gaps with no further change. A panel that should behave
   differently during an auction reads `session.phase(feed, inst)`.
4. The synthetic recording `protocol/fixtures/seams/two-instruments-phases.mlrec` and `web/e2e/seams/phases.mjs`
   are the models for tests.

## What is not solved, and why

- **Seats hosted at t = 0.**
  - A desk seat is an agent hosted when the world is built, the last of the population. Hosting an agent consumes
    a sequence number, so a seat cannot join a world that is already running.
  - The first order of a session without seats rebuilds the world from t = 0 with one seat, and checks that the
    market trajectory is unchanged. An external agent that joins late (through MCP or REST) has the same cost.
  - Solving it needs the core to host agents after t = 0 without changing the sequence of events of the others.
- **Precomputed intensity coupling.**
  - The intensity of the agents' activity is an input file computed in advance from the perpetual tape.
  - A `perp_shock` moves the prices the agents see, but not how often they act. `hello.session.caveats` says so
    (`intensity_fixed`).
  - Coupling them needs the model to compute intensity inside the simulation, which is a model change, not a
    dashboard one.
- **An endogenous perpetual.**
  - In v1.0 the perpetual is an exogenous tape.
  - A perpetual with its own book, traded by the agents, needs a new model in Rust and a second order book in the
    core, with the routing of orders and market data per book. The v1.0 core has one book per world.
  - The protocol, the recordings and the front are ready for it. The core and the model are not.
- **Auctions.** An auction needs the exchange of the core to:
  - accept orders without matching them during the call;
  - compute an indicative price and volume, and publish them;
  - uncross at one price when the call ends;
  - refuse or queue orders while the market is closed or halted.
  The agents must also know the phase, since a market maker does not quote into a closed book. None of this
  exists in the core. The protocol carries its outcome (`phase` events, `indicative`, a calendar).
- **Compressing closed gaps.** The time axes shade them. Compressing them is left for when a market has a
  calendar (see Seam 4).
- **Words of the reference model in the Laboratorio.** A few texts of the Laboratorio name v1.0 whatever the
  model: «Restablecer v1.0», «Sin cambios: la v1.0» and the «v1.0» of the key of ranges. With the defaults only
  v1.0 is offered, so they are right. When a second model leaves the experimental flag, they should take the name
  of the model of the session, as the «Preajuste» chip already does (`screens/lab/models.ts`).
- **Model choice in a rebuild.** `respec` keeps the model of the session. To change the model, open a new session
  from a preset of the other model. Mixing models in one rebuild would need a migration of the action log, which
  has no use yet.
