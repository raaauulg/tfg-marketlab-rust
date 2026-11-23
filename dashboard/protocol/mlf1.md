# MarketLab feed protocol, version 1 (`mlf/1`)

Status: draft 5. The server (`marketlab-dash`) and the front end (`web/`) both implement this document. The
same messages are sent over the WebSocket and stored in a recording, so a recording plays back in the browser
without a server.

## 1. Conventions

- **Encoding.** Every message is one [MessagePack](https://msgpack.org) map. The key `t` holds the message type.
  Unknown keys must be ignored; a new key is always optional. An incompatible change bumps `proto`.
- **Units.** Time is in nanoseconds since the start of the session window (`t = 0`). Prices are in ticks and
  quantities in lots; `tick_size` and `lot_size` are in the feed description. Sides and aggressors are `+1`
  (buy / bid) and `-1` (sell / ask).
- **Numeric arrays.** A numeric array travels as a MessagePack `bin` holding little-endian values. The suffix of
  the key gives the element type: `_i8`, `_u8`, `_u16`, `_i32`, `_u32`, `_f32`, `_f64`. Times and quantities use
  `_f64` (exact integers up to 2^53). Prices use `_i32`, as an offset from `price_base` of the feed.
- **Feeds.** A session carries one or more feeds (for example the simulated market and its counterfactual, or a
  real tape and its simulation). Every data message names its feed by a small integer id.
- **Absolute dates and price levels** appear only in the session description (`hello`), never in the market
  data. The one exception is the own desk: the prices of its orders and fills (`seats[].open[].price`,
  `seats[].reports[].price`, §2.2) and the `limit_price` of its orders (§3, and the action log in
  `hello.session.spec.actions`) are absolute ticks. A view that hides dates and rescales prices rewrites `hello`
  and, when the session has seats, those fields.

  *Decision (draft 4).* The desk's prices stay absolute in `mlf/1`: a person types an order at a price, the
  action log that reproduces a session (and every recording already saved) stores it that way, and the desk
  panels show those prices as they are. Offsets from `price_base` for them would be a new optional field next
  to each one (`price_off`), added when a client that must not see absolute prices (an external agent) needs it.

## 2. Server → client

### 2.1 `hello`

Sent first, and again whenever the session description changes (a feed is added, a world is swapped).

```
{ t: "hello", proto: 1, server: "<version>",
  session: {
    id, name, kind: "live" | "recording",
    quantum_ns,                # sampling grid of the frames (100 ms)
    horizon_ns,                # the session never goes past this instant
    warmup_ns,                 # leading part shown as warm-up (600 s by default, 0 if none)
    spec: { preset, window, seed, seats, overrides, probes, actions },   # what reproduces the session
    caveats?: [ "intensity_fixed" | "outside_domain" | "stress", ... ],   # warnings the front end shows
    feeds: [ Feed, ... ] } }

Feed = { feed: 0, label, source: "sim" | "real",
         symbol, base?, quote?,                                # asset names ("BTC", "USDT"); optional
         tick_size, lot_size, price_base,
         ref_base_ticks?,                                     # basis subtracted from reference prints to get V; see below
         caps: { interactive, groups, order_counts, l3, accounts, reference, hashes },
         groups: [ { g: 0, name: "zi", kind, count, first_agent, latency: {inbound, outbound} }, ... ],
         window: { label, t0_abs_ns? },
         since_q?,                                            # live sessions: see §3.1
         spec? }                                              # feed 1 only: what reproduces B (§3.2)
```

`caveats` (absent when empty): `"intensity_fixed"`, the action log has a `perp_shock` (§3); `"outside_domain"`, a
parameter lies outside its `calibrated` range (§5); `"stress"`, the session is a stress test rather than the
calibrated model: a parameter that changes the world is overridden (any but `desk.latency` and the seed), or the
log has a `perp_shock` or a `liquidity_withdrawal`. A changed seed alone is not a caveat.

`ref_base_ticks` is the constant the model subtracts from the reference (perpetual) price to obtain its
fundamental value V = ref − base, in ticks; absent when the feed has no reference or the basis is not defined.

`caps` tells the panels what the feed can offer. A real tape has no groups, no order counts, no accounts and no
hashes; panels that need them show an explanation instead of data.

### 2.2 `f` — frame

One frame covers `n` consecutive quanta of one feed, starting at quantum index `q0` (so it spans
`[q0 * quantum_ns, (q0 + n) * quantum_ns)`). At real-time speed a frame usually holds one quantum; when the
session runs faster, or while history is being filled in, a frame holds several. Every per-quantum array has `n`
elements; every event array carries the quantum offset `k` (0 ≤ k < n) of each row where it matters.

```
{ t: "f", feed, q0, n,
  l1:   { bb_i32, bq_f64, ba_i32, aq_f64 },                 # touch at the END of each quantum; price -2^31 = empty side
  book: { key: true|absent,                                  # true: key frame, see below
          k_u16, s_i8, p_i32, q_f64 },                       # level rows: quantity after the change (0 removes the level)
  tr:   { ts_f64, p_i32, q_f64, a_i8, tg_u8, mg_u8,          # one row per trade, never merged
          pb_i32, pa_i32, fl_u8 },                           # touch just before the trade (-2^31 = empty side); flags: 1 own seat, 2 injected
  ref:  { ts_f64, p_i32, s_i8 },                             # prints of this feed's reference (perpetual); price offset from price_base
  flow: { k_u16, g_u8, kind_u8, c_u32 },                     # order messages by group and kind, see below
  slow: { ... },                                            # optional, see below
  due_ms?                                                    # wall-clock instant the frame was due, see below
}
```

- **Level rows.** A row says that, at the end of quantum `q0 + k`, the level (side, price) holds quantity `q`.
  Updates inside one quantum are merged: the last update of a (side, price) wins. Rows are sorted by `k`
  (non-decreasing); so are the rows of every other array that carries `k` or `ts`.
- **Key frame** (`key: true`; an ordinary frame omits `key`, and a reader treats `key: false` as absent). The rows with `k = 0` list the complete book at the end of quantum `q0`: the
  client drops every level they do not mention. The rows with `k ≥ 1` are ordinary updates. The server sends a
  key frame at the start of a session, every 5 s of simulated time, and as the first frame a client receives
  (on connection, after a `subscribe`, after a `swap`, and after the client fell behind and frames were dropped).
- **Continuity.** Frames of a feed are contiguous: `q0` of a frame equals `q0 + n` of the previous one. A client
  that receives a frame that is neither contiguous nor a key frame discards it and waits for the next key frame.
- Trades are never merged or sampled.
- **`due_ms`** (optional, a float: milliseconds since the Unix epoch). Only on the frames of a live session paced
  against the wall clock: the instant at which the end of the frame (the end of quantum `q0 + n − 1`) was due on
  screen. Absent during the warm-up, in steps, when the session runs as fast as possible and in `record`. A client
  on the same machine as the server shares its clock and computes, when it paints, `now − due_ms` of the last
  frame it applied: how late what is on screen is (transport, decoding, queueing and the wait for the paint
  included). A client on another machine cannot (its clock differs); the front end reports the figure as not
  measurable when frames arrive before they were due. A recording keeps the field as the session sent it.
- **Group ids.** `tg` / `mg` (and `g` in `flow`, `lat`, `own`) are the group ids of `hello`, plus three reserved
  values: `253` the own desk (any seat), `254` the initial liquidity seeded by the exchange (not an agent), `255`
  unknown (a feed without groups, such as a real tape).
- **Reference.** A feed has at most one reference series (the perpetual that drives it); `ref` holds its prints
  inside the frame's quanta, so it needs no feed index of its own. `s` is the aggressor side of the print when
  known, else `0`.
- **Flow.** `kind`: `0` submit, `1` cancel, `2` amend, `3` reject. A row counts the requests of one group in
  quantum `q0 + k`, by requester (the agent that sent it); a reject is counted for the agent the exchange
  attributes it to (the order's owner, or the requester when the order no longer rests). The exchange's
  withdrawal of the initial liquidity is not a request of any agent and is not reported. Rows with `c = 0` are
  omitted.

`slow` is attached about once per simulated second:

```
slow: { acct: { quote_f64, base_f64, mkr_f64, tkr_f64, feeq_f64, feeb_f64 }, # balances, notional, fees
        lat:  { g_u8, dir_u8, bin_u8, c_u32 },               # latency samples since the last slow block
        own:  { s_i8, p_i32, g_u8, q_f64 },                  # who owns the resting liquidity near the touch
        hash: { log, events },                               # running log hash and event count
        perf: { speed, lag_ms, events_per_s },               # achieved speed, lag behind the pacing target
        seats: [ { seat, pos_f64, cash_f64, open: [...], reports: [...] } ] }

open    = [ { order_id, cid, side, price?, remaining } ]          # open orders of the seat now
reports = [ { ts, order_id, cid, status, qty, price?, remaining, reason? } ]   # since the previous slow block
```

- **`acct`.** Row `i` is the agent with id `i` (units: asset units, not ticks or lots); ids are dense from `0` (the groups of `hello` cover them with
  `first_agent` and `count`, and seats follow the population). Balances in units of the quote and of the base
  asset; `mkr` / `tkr` are cumulative traded notional in quote units as maker and as taker; `feeq` / `feeb` are the cumulative
  fees the agent paid to the exchange in the quote asset and in the base asset, each in its own asset units (a rebate
  is negative). The balances already include those fees, so the P&L marked at a price `m` under another fee schedule
  S is `quote + feeq + (base + feeb)·m − S(mkr, tkr) − baseline`, and it adds up exactly to `−S` over a closed market.
  Both are optional: a feed without them cannot re-price fees.
- **`lat`.** `dir`: `0` towards the agent (execution reports, market data and reference prints reaching it: the
  probe's *outbound* latency), `1` towards the exchange (the agent's requests reaching it: the probe's *inbound*
  latency, which the glossary calls «latencia de entrada»). The `latency` of a group in `hello` keeps the probe's
  names: `inbound` is agent → exchange, `outbound` is exchange → agent. `bin`: half-octave bins of nanoseconds, 96 in all: bin `0` holds 0 ns and bin `b ≥ 1` holds
  `[2^((b−1)/2), 2^(b/2))` ns; the last bin also takes everything beyond. Rows with `c = 0` are omitted.
- **`own`.** The 20 best price levels of each side; one row per (side, price, group) with the quantity that group
  rests there, so the rows of a level add up to its quantity.
- **`hash`.** `log` is the running log hash as 64 lowercase hex characters; `events` the number of events
  dispatched so far (an integer below 2^53).
- **`perf`.** `speed`: simulated seconds per wall second achieved over the last wall second (0 when the session is
  not paced); `lag_ms`: how far the simulation is behind its pacing target, in wall milliseconds, never negative
  (it does not include transport or painting: see `due_ms` for that); `events_per_s`: events logged per simulated
  second since the previous block. These depend on the wall clock, so they differ between two runs of the same
  session.
- **`seats`.** One entry per desk seat, absent without seats. `pos_f64` (one element): the seat's position in
  lots, relative to the start; `cash_f64` (one element): its cash in tick·lot units (price in ticks times
  quantity in lots), relative to the start. These are not the units of `acct` (asset units). `open`: `order_id` of
  the exchange (what `cancel` takes), `cid` the desk's own id (`desk-<seat>-<n>`), `side` `+1`/`-1`, `price` the
  limit in **absolute ticks** (absent for a market order), `remaining` in lots. `reports`: `ts` exchange time in ns,
  `status` (`ACCEPTED`, `PARTIALLY_FILLED`, `FILLED`, `CANCELED`, `REJECTED`, …), `qty` filled by this report in
  lots, `price` of the fill in **absolute ticks**, `remaining` in lots, `reason` when rejected.

### 2.3 `ev` — session event

```
{ t: "ev", ts, kind, ... }
```

`kind` is one of:

| `kind` | Fields |
|---|---|
| `status` | `state`: `"warming"`, `"running"`, `"paused"`, `"finished"` or `"materialising"`; `progress?` in [0, 1]; `speed` (the pacing factor, `0` = as fast as possible) |
| `action` | `action` (the action record, see below), `ok`, `reason?` (when `ok` is false), `q` (boundary quantum at which it was applied) |
| `swap` | `feed`, `reason` (the visible world was replaced; a key frame follows) |
| `verify` | `log_hash`, `econ_hash`, `events`, `horizon_ns` (the horizon of the session), `finished` (whether the world reached it), `reference?` (name of the reference run), `expected?` (`{log_hash, econ_hash, events}` pinned for it), `match?`, `twin?` (`{log_hash, econ_hash, events}` of B, with a twin) |
| `error` | `message` |

`ts` is the boundary at which the event was published, in ns. Events and frames go out in time order, with one
exception: right after every `hello` the server sends the state of the session now (a `status`, or the `error`
of a failed session), stamped now, before the history (§5).

**Action record.** An accepted action is recorded as `{ boundary_ns, at_ns, action, cid?, order_ids?, cids? }`:
`boundary_ns` the boundary at which it was applied (`at_ns` the same, for actions that take effect later),
`action` the control message's `action` as sent, `cid` the desk's id of a `large_order`, `order_ids` the exchange
ids a `cancel` or `cancel_all` reached and `cids` the desk's ids of the same orders, in the same order. A replay
resolves a cancel by `cids` (the exchange ids of a rebuilt world need not be the same; `order_ids` is the
fallback of records without `cids`). A refused action is reported as `{ action }` with `ok: false` and
`reason`. The accepted records, in order, are the session's action log (`hello.session.spec.actions` of a saved
recording).

### 2.4 `ack`

Answer to a control message: `{ t: "ack", id, ok, reason?, code?, data? }` (codes in §3).

## 3. Client → server

Control messages are JSON text frames: `{ id, op, ... }`.

| `op` | Fields | Meaning |
|---|---|---|
| `play`, `pause` | | Start or stop the pacing. |
| `speed` | `x` | Pacing factor (simulated seconds per wall second); `0` means as fast as possible. |
| `step` | `quanta` | Advance a paused session by that many quanta. |
| `inject` | `action` | See below. |
| `fork` | `on` | Keep or drop the counterfactual twin (§3.2). |
| `respec` | `overrides?`, `seats?`, `seed?`, `twin?` | Rebuild the session with another specification (§3.1). |
| `unschedule` | `at_ns`, `kind` | Withdraw an action held for later (§3). |
| `subscribe` | `feeds`, `from_q` | Choose feeds and ask for the stream again from a quantum index (§5). |

Actions follow the names of the strategy protocol of the ranking study:

```
{ kind: "large_order", seat, side, qty, limit_price?, at_ns? }      # qty in lots; limit_price in absolute ticks
{ kind: "cancel", seat, order_id } | { kind: "cancel_all", seat }   # order_id as reported in `seats.open`
{ kind: "perp_shock", at_ns?, bp, duration_ns?, ramp_ns? }
{ kind: "liquidity_withdrawal", at_ns?, groups, fraction, duration_ns }
```

Every accepted action is appended to the action log of the session with the boundary at which it was applied.
The pair (specification, action log) reproduces the session: `POST /api/sessions` with `actions` (§5) and
`marketlab-dash verify --recording <file>` replay it and must give the same `log_hash`.

- **`large_order`**: `qty` travels in lots of the feed; its range in `/api/meta` `limits.inject.large_order` is
  `qty_base`, in units of the base asset (BTC), so that it does not depend on the feed: the front end sends
  `round(qty_base / lot_size)` and the server refuses a `qty` outside the range (`out_of_range` with `field: "qty"`
  and the bounds in lots).
- **`large_order`** in a session without seats: the server first rebuilds it with one seat (§3.1, `twin` false,
  the default seat of `/api/meta`), checks that the market trajectory is unchanged (`trajectory_digest`), swaps,
  and then applies the order; the `ack` comes after the order is applied, or with `ok: false` and the reason.
- **`perp_shock`**: the perpetual's prices are shifted by `bp` basis points from `at_ns` on (`ramp_ns`: reached
  linearly over that time, `0` or absent = a step), for `duration_ns` (absent = to the end of the tape), on both
  routes by which the perpetual reaches the agents. It needs a world built with that tape, so the server rebuilds
  the session (§3.1) and swaps before `at_ns`. `at_ns` absent means as soon as possible: the server picks the
  first instant it can reach in time and records it. An `at_ns` it cannot reach in time is refused with a reason
  that says the earliest instant it can take. The intensity of the agents' activity is an input file computed
  in advance, so it does not react to the shock: `hello.session.caveats` says so (`"intensity_fixed"`).
- **`liquidity_withdrawal`**: a `fraction` (0–1] of the agents of `groups` (group names of `hello`, market makers
  by default: `["mm", "mmq"]`) cancel their resting orders at `at_ns` (absent = the next boundary) and stop
  quoting for `duration_ns`; what they receive meanwhile is delivered to them in order afterwards and they resume
  by themselves. It needs a session with probes (`spec.probes`); without them it is refused. `duration_ns` is
  required (the default of `limits.inject` is the front end's to send). The agents taken are deterministic: within
  each group they are ranked by a hash of their agent id (with salt `0`) and the first `round(fraction × count)`
  are taken, so the same withdrawal takes the same agents in every world and every replay (and two withdrawals of
  a group take the same agents, the smaller fraction a subset of the larger).
- **`at_ns`** of `large_order` and `liquidity_withdrawal`: absent = the next boundary; later = the server holds
  the action and applies it at the first boundary at or after `at_ns` (it is recorded then). A held action can be
  withdrawn with `{ op: "unschedule", at_ns, kind }` while it has not been applied; a `perp_shock` already built
  into the world cannot (the `ack` says so: `code: "not_scheduled"`, `data: { built: true }`). A held action is
  answered at once with `ack` `ok: true` and `data: { scheduled: true, at_ns }`; its `action` event comes when it
  is applied (or refused then). An accepted `perp_shock` is answered with `data: { at_ns }`, the instant it takes
  (the one the server picked when `at_ns` was absent).
- Validation: every field is checked (ranges of `/api/meta` `limits.inject`); a refusal says which field and why.
- **Refusals** (`ack` and the `action` event with `ok: false`) carry, besides `reason` (English text), a stable
  `code` and, when useful, `data`: `out_of_range` (`field`, `min`, `max`), `too_late` (`earliest_ns`),
  `needs_probes`, `needs_seat`, `busy` (a rebuild is running), `invalid_overrides` (`errors` as
  `/api/validate`), `not_scheduled`, `unknown_seat`, `unknown_order`, `bad_request`. The front end translates by
  `code` and shows `reason` when it does not know the code.

### 3.1 Rebuilding (`respec`)

`{ op: "respec", overrides?: { <param id>: value, ... }, seats?: n, seed?: n, twin?: bool }` replaces the
parameter overrides, the number of seats and/or the seed of the specification (absent = unchanged; `overrides: {}`
= the preset's values). The seed is not one of the overrides (`spec.seed` and `spec.overrides` are apart): `seed`
absent keeps the session's seed whatever `overrides` says; a `seed` key inside `overrides` is taken too, and the
`seed` field wins over it. Parameters are read when the population is created, so the server builds a new world from `t = 0` with
the new specification and the session's action log, in a second thread, up to the instant the session has
reached (about 25 times faster than real time); meanwhile the session keeps running or paused as it was, and
the server sends `status` with `state: "materialising"` and `progress`. When the new world has caught up it
becomes feed `0`, the server sends `swap`, a new `hello` and a key frame. With `twin: true` the world it
replaces stays as feed `1` (the base, B; §3.2).

**History across a swap.** The stream keeps what was published: the frames before a swap are those of the world
it replaced, and `subscribe { from_q }` replays them. A rebuild for a seat (the first `large_order`) or a
`perp_shock` checks that the market of the new world is the same as the old one up to the swap, so the history
before it is also the history of the new world. After a `respec` it is not: each feed carries `since_q`, the
first quantum whose frames are of the world of that feed. Before `since_q`, the frames of feed `0` are of the
world the `respec` replaced, and feed `1` (B) was feed `0`: a client that shows B before its `since_q` takes
feed `0` (after a `fork`, B is A until the fork; after `respec` with `twin: true`, B *is* the replaced world).
A recording keeps the same stream; `spec` and the action log reproduce each world from `t = 0`. A possible
continuation, not in this version: a *generation* per feed in the stream and in the recording, so that after a
`respec` the rebuild publishes the frames of the new world from `t = 0` (they cost about as much to build as the
replay itself, and some 5 KB per simulated second to keep) and a client can ask for the history of A' as well.

**A paused session at a swap** advances one quantum on the new world: the key frames that show it are built at
the end of a quantum, so without it the client would keep showing the replaced world until the next `step` or
`play`. That quantum is an ordinary step: it is not an action and is not in the action log (a `step` never is);
the log keeps its boundaries, so a replay reaches the same worlds. A seat swap applies its `large_order` before
that quantum, at the boundary of the swap.

Overrides are validated first (as `POST /api/validate`); an
invalid set is refused with the errors of every field and nothing is rebuilt. A `respec` while another rebuild
runs is refused.

### 3.2 Counterfactual twin (`fork`)

`{ op: "fork", on: true }` clones feed `0` at the next boundary into feed `1`, labelled B: from then on,
injections and `respec` apply to A (feed `0`) only, and B runs the same specification without them, in step
with A. `on: false` drops B. `hello` lists the feeds; frames and `slow` blocks of B carry `feed: 1` and B's own
agents, hashes and trades. A recording of a forked session keeps both feeds. The difference A − B of any series
is the effect of what was done to A.

## 4. Recording (`.mlrec`)

```
magic "MLREC1\n"
u32 header_len, header (JSON): { proto, hello: <the hello message as JSON>, index: [ [q0, offset, length], ... ],
                                 stats, end_q?, end_qs? }
chunks: each chunk is a gzip member holding consecutive messages, each prefixed by a u32 length
```

- Every `u32` is little-endian.
- `offset` and `length` are bytes of the compressed chunk; `offset` counts from the first byte after the header.
- `q0` is the first quantum of the key frame that opens the chunk; `end_q` is one past the last quantum of the
  recording, and `end_qs` the same for every chunk (in the order of `index`). A reader without them takes the end
  from the last chunk.
- `hello` is the session description at the end of the recording; a saved live session carries its action log
  in `hello.session.spec.actions`.
- `stats` is meant to carry, per series, the quantiles needed for relative alert thresholds; the server writes it
  empty (`{}`) for now.

A chunk covers about 10 s of simulated time. The first frame of every chunk is a key frame, so playback can start
at any chunk. The first chunk may begin with events stamped before its key frame (the first `status` events of a
session); a reader applies them in order. Frames before the first key frame of a session are not recorded. The
header is written last: a recording in progress keeps it in a side file (`header.json`, with `in_progress: true`)
next to the chunks (`chunks.bin`).

## 5. Transport

The server (`marketlab-dash serve`) listens on a loopback address only (`127.0.0.1:8501` by default; reach it from
another machine through an SSH tunnel).

**HTTP.** `GET /api/meta` (version, limits, presets, parameters), `POST /api/validate`, `GET|POST /api/sessions`,
`DELETE /api/sessions/{id}`,
`POST /api/sessions/{id}/save`, `GET /api/recordings`, `GET /api/recordings/{name}` (single `bytes=` ranges), and
the files of the front end. Every request, the WebSocket included, is refused with `403` unless its `Host` is
`127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (the port the server listens on) and its `Origin`, when
there is one, is the server's own (`http://` and that `Host`; `serve --allow-origin <origin>` adds one, for a
development server of the front end). A `POST` without `Content-Type: application/json` gets `415`; with nothing
to say, its body is `{}`.

**WebSocket** `GET /ws/sessions/{id}` (`404` for a session that does not exist). Binary messages from the server
are the messages of §2; text messages from the client are the control messages of §3. On connection the server
sends `hello`, the state now (§2.3), then the history and the live stream with nothing lost or repeated in
between. Two query parameters choose where the history starts:

- `history_s=<s>`: that many simulated seconds before the end of what was published (the server's `history_s`
  setting when absent);
- `from_q=<q>` (wins over `history_s`): a client that reconnects names one past the last quantum it received. The
  stream restarts at the key frame of the recorded chunk that holds `q` (the client drops the quanta it already
  has), and the events stamped before `q · quantum_ns` are left out: the client has them. An event stamped exactly
  at that boundary may come again; the client recognises it (same bytes, same stamp).

**Parameters.** `GET /api/meta` carries `params`: the controls of the Laboratorio, per preset,
`{ id, group, kind: "int" | "float", unit, default, ui: [min, max], calibrated?: [min, max], step, fixed? }`
(`default` is the value of the preset, v1.0 for the C99H1 ones; `ui` the range the controls allow;
`calibrated` the domain the model was calibrated on, beyond which the front end marks «outside the validated
domain»; `fixed`: shown but not editable, with the reason as `note`). Texts are the front end's, keyed by `id`.
`limits.inject` gives the ranges of the injections. `POST /api/validate` with `{ preset, overrides }` builds the
configuration dry with the strict reader of the simulator and answers `{ ok, errors: [ { param?, message } ],
outside: [ <param id>, ... ] }`. `POST /api/sessions` takes `overrides`, `probes` (bool) and `actions` (an action
log to replay) besides the fields of a plain session; with an `actions` log the session is rebuilt up to its last
action before it is handed out.

`subscribe` does the same on an open connection (`from_q` as above; `feeds` names the feeds wanted, `0` and, with a twin, `1`) and is answered with `ack`. A client that falls behind by more than the server's queue
(`client_queue` messages) loses messages: the server stops sending it ordinary frames and sends it the next key
frame of the live stream; the client, seeing a gap before that key frame, asks with `subscribe` for the stream
from its last quantum, so it keeps its history.
