# MarketLab feed protocol, version 1 (`mlf/1`)

Status: draft 8 (adds §7, the library of recordings, the offline server and the static site: new HTTP routes and
codes and an optional `description` key in the header of a recording, §4; nothing of draft 7 changes, and the
frames, events and recordings of every session are those of draft 7, byte for byte). Its revision fills
`spec.actions` and adds `injections` in the sessions of `GET /api/sessions`, gives the code `max_live` to a session
past the limit (§5), answers a save with the row of the library (§7.2) and has `verify --recording` write its
outcome next to a recording of the library (§7.1); only keys are added. Draft 7 added §2.5, instruments, market phases and calendars, and the models of `/api/meta`, §5; nothing
of draft 6 changes: the frames and events of a session that uses none of it are those of draft 6, byte for byte,
and `hello` only gains optional keys). Its revision adds `hello.session.experimental` and the `model` of `verify`
(§2.1, §2.3), the repetition of the phase in force and the chunks cut at key frames of instrument `0` (§2.5, §4),
and what the `inst` of an action means (§2.5); with the reference model and its defaults none of it is sent.
Draft 6 added §6, comparison sessions and real tapes. The server
(`marketlab-dash`) and the front end (`web/`) both implement this document. The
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
    spec: { preset, model?, window, seed, seats, overrides, probes, actions },   # what reproduces the session
    caveats?: [ "intensity_fixed" | "outside_domain" | "stress", ... ],   # warnings the front end shows
    experimental?: true,       # draft 7: the model of the session is experimental (§5); absent = false
    feeds: [ Feed, ... ] } }

Feed = { feed: 0, label, source: "sim" | "real",
         symbol, base?, quote?,                                # asset names ("BTC", "USDT"); optional
         tick_size, lot_size, price_base,
         ref_base_ticks?,                                     # basis subtracted from reference prints to get V; see below
         instruments?: [ Instrument, ... ],                   # draft 7, §2.5; absent in earlier recordings
         caps: { interactive, groups, order_counts, l3, accounts, reference, hashes },
         groups: [ { g: 0, name: "zi", kind, count, first_agent, latency: {inbound, outbound} }, ... ],
         window: { label, t0_abs_ns? },
         since_q?,                                            # live sessions: see §3.1
         spec?,                                               # feed 1 only: what reproduces B (§3.2)
         span?, depth?, invalid?, valid_fraction?, origin?, gaps?, resyncs? }   # real feeds only, §6.3
```

A comparison session (§6) also carries `session.compare` and `session.spec.compare`.

`spec.model` (draft 7) is the id of the model of the market the session runs (`/api/meta` `models`, §5): `c99h1`,
the reference model (v1.0), when absent. A replay builds the world with that model, and refuses a model it does
not have. `experimental: true` says that this model is experimental, not validated against the real market (the
`experimental` of `/api/meta` `models`, §5); it travels in `hello` so that a recording played without the server
says it too. It is written only when true.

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
{ t: "f", feed, inst?, q0, n,                                # inst: draft 7, §2.5; absent = 0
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
| `verify` | `log_hash`, `econ_hash`, `events`, `horizon_ns` (the horizon of the session), `finished` (whether the world reached it), `reference?` (name of the reference run), `expected?` (`{log_hash, econ_hash, events}` pinned for it), `match?`, `twin?` (`{log_hash, econ_hash, events}` of B, with a twin), `model?` (draft 7: the model the session runs, whose reference run `reference` is; absent = `c99h1`), `experimental?` (draft 7: `true` when that model is experimental; absent = false) |
| `error` | `message` |
| `jump` | `from_ns`, `to_ns`: a comparison session jumped (§6.2); key frames of every feed at `to_ns` follow |
| `phase` | `feed?`, `inst?` (absent = `0`), `phase`: `"continuous"`, `"auction"`, `"closed"` or `"halted"`; `indicative?` (`{p, q}`), `until_ns?` (draft 7, §2.5) |

`ts` is the boundary at which the event was published, in ns. Events and frames go out in time order, with one
exception: right after every `hello` the server sends the state of the session now (a `status`, or the `error`
of a failed session), stamped now, before the history (§5).

A `verify` names the reference run by the model: `match: true` says that the session reproduced the pinned run of
*its* model (`model`), which is the validated reference model only when `model` is absent. A client must not
present the match of an `experimental` model as a match of v1.0.

**Action record.** An accepted action is recorded as `{ boundary_ns, at_ns, action, held_ns?, cid?, order_ids?,
cids? }`: `boundary_ns` the boundary at which it was applied (`at_ns` the same, for actions that take effect
later), `action` the control message's `action` as sent, `held_ns` the boundary at which an action held for
later (`at_ns` ahead, §3) was accepted, `cid` the desk's id of a `large_order`, `order_ids` the exchange ids a
`cancel` or `cancel_all` reached and `cids` the desk's ids of the same orders, in the same order. A replay
resolves a cancel by `cids` (the exchange ids of a rebuilt world need not be the same; `order_ids` is the
fallback of records without `cids`). A refused action is reported as `{ action }` with `ok: false` and
`reason`. The accepted records, in order, are the session's action log (`hello.session.spec.actions` of a saved
recording).

### 2.4 `ack`

Answer to a control message: `{ t: "ack", id, ok, reason?, code?, data? }` (codes in §3).

### 2.5 Instruments, market phases and calendars (draft 7)

A feed is one world (or one real tape) and may carry more than one instrument. The reference model has one
book, which the feed shows, and an external tape that drives it (the perpetual, whose prints are `ref`); it
trades without interruption. This section describes what a feed with more instruments, or with a market that
opens, closes and runs auctions, sends. With the defaults nothing of it appears in the frames or the events.

```
Instrument = { inst: 0, symbol, kind: "spot" | "perp" | <other>, role: "traded" | "reference" | <other>,
               book: "own" | "tape",
               tick_size, lot_size?, price_base,
               of?,                    # role "reference": the instrument it drives
               base_ticks?,            # role "reference": the basis (`ref_base_ticks` of the feed)
               calendar? }             # see below; absent = always open, continuous trading

Calendar = { sessions: [ [open_ns, close_ns], ... ],     # sorted, disjoint; outside them the market is closed
             auctions?: [ [from_ns, to_ns], ... ] }      # call auctions inside the sessions
```

- **Instruments.** Every feed declares them in `hello` (`feeds[].instruments`). `inst` ids are small integers,
  dense from `0`; instrument `0` is the feed's own book (`book: "own"`) and has the `symbol`, `tick_size`,
  `lot_size` and `price_base` of the feed. An instrument with `book: "own"` has frames of its own; one with
  `book: "tape"` is an external tape of prints and has none: its prints are the `ref` of the frames of the
  instrument it drives (`of`). Today the server declares instrument `0` and, for a feed with a reference
  (`caps.reference`), instrument `1`, the perpetual (`kind: "perp"`, `role: "reference"`, `book: "tape"`, `of: 0`,
  its `symbol` the reference's, `base_ticks` the feed's `ref_base_ticks`). A client reading a recording of an
  earlier draft derives the same list from the feed (the perpetual named `<symbol>-PERP` unless it knows better).
- **Frames of another instrument.** A frame of an instrument other than `0` carries `inst` (a frame of instrument
  `0` never does). Its prices are offsets from the `price_base` of that instrument, in its `tick_size`; its
  quantities in its `lot_size`. Its frames obey the rules of §2.2 on their own (a key frame first, continuity per
  instrument). They follow the frame of instrument `0` that covers the same quanta (as the frames of feed `1`
  follow those of feed `0`), so a chunk of a recording (§4) and the history from `from_q` (§5) start at a key frame
  of instrument `0` and carry the other instruments' frames for the same quanta. The key frames of another
  instrument need not fall on those of instrument `0`: chunks and the history are cut only at key frames of
  instrument `0`, so the first frame of another instrument in them may be an ordinary one, which a client that
  starts there discards until that instrument's next key frame (§2.2). The server keeps the continuity of what it
  sends a client per feed and instrument: an ordinary frame of an instrument goes out when it continues the last
  frame of that same instrument the client got. Only instrument `0` carries
  `slow` (accounts, latencies and the desk are of the world, not of one book), and `ref` belongs to the frames of
  the instrument the tape drives.
- **Phases.** `phase` events announce the phase of an instrument from their `ts` on: `continuous` (the default,
  never announced by a market that has no other), `auction` (orders are collected and matched at one price when
  it ends; `indicative` gives the price, in ticks from the instrument's `price_base`, and the volume, in lots, it
  would match at now, and the server may announce it again as they change), `closed` (nothing is accepted) and
  `halted` (trading suspended outside the calendar). `until_ns` is the instant the phase is due to end, when known.
  A client that has seen no `phase` event of an instrument since the session started or it jumped takes the phase
  its calendar implies at the instant shown (closed outside the sessions, an auction inside an auction, otherwise
  continuous) and, without a calendar, continuous trading. Time charts shade the spans the calendar keeps closed.
- **The phase in force is repeated.** So that a client that starts in the middle of the stream knows the phase
  without the events before it, the server repeats the last `phase` event of every instrument that has announced
  one (`continuous` included), exactly as it was sent (the same bytes, with the `ts` of the change):
  - at the head of every chunk of a recording but the first, before its key frame (§4); the history a connection
    or a `subscribe` gets (§5) starts at such a chunk, so it starts with the phase in force there, as a player
    that seeks in a recording does;
  - right after the `hello` and the state of a connection whose history is empty (it then starts with the live
    stream), and right after every `hello` the stream itself carries (a swap, §3.1);
  - after the `jump` of a comparison session (§6.2), before the key frames of the target: the last phase announced
    at or before the target, for every instrument (the client has just cleared its phases).
  A repeated event is stamped before the frames that follow it and is the same as the one the client may already
  have (same bytes, same stamp): applying it again changes nothing. An instrument that never announced a phase is
  not repeated, so with the defaults nothing is sent.
- **Actions.** An action of §3 may name with `inst` the instrument it acts on (*decision of draft 7*: the
  instrument the action changes, not the place it is executed from): the book an order goes to (`large_order`,
  `cancel`, `cancel_all`), the book whose makers withdraw (`liquidity_withdrawal`), the reference tape whose
  prices a `perp_shock` shifts. Absent, it is the instrument of the kind of action: `0` for every action except
  `perp_shock`, whose instrument is the reference of the feed (`1`, `role: "reference"`). A world of this server
  has one book (instrument `0`) and one reference tape (instrument `1`): a `large_order`, `cancel`, `cancel_all`
  or `liquidity_withdrawal` with an `inst` other than `0`, and a `perp_shock` with an `inst` other than `1`, are
  refused (`bad_request`). An accepted action keeps `inst` in its record as it was sent;
  a replay reads it the same way, and `perp_shock` with or without `inst: 1` builds the same world.
- **Not yet in the engine.** No model of the server publishes a second book, a phase or a calendar today: the
  simulator has one book per world, and an auction needs the exchange to collect orders without matching them
  and to uncross at one price. The synthetic recording `fixtures/seams/two-instruments-phases.mlrec` exercises
  all of it for the clients.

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
| `seek` | `t_ns` | Comparison sessions only: jump to the key frame at or before `t_ns` (§6.2). |

Actions follow the names of the strategy protocol of the ranking study:

```
{ kind: "large_order", seat, side, qty, limit_price?, post_only?, at_ns? }   # qty in lots; limit_price in absolute ticks
{ kind: "cancel", seat, order_id } | { kind: "cancel_all", seat }   # order_id as reported in `seats.open`
{ kind: "perp_shock", at_ns?, bp, duration_ns?, ramp_ns? }
{ kind: "liquidity_withdrawal", at_ns?, groups, fraction, duration_ns }
```

Every accepted action is appended to the action log of the session with the boundary at which it was applied.
The pair (specification, action log) reproduces the session: `POST /api/sessions` with `actions` (§5) and
`marketlab-dash verify --recording <file>` replay it and must give the same `log_hash`; `verify --recording` also
checks that the accepted `action` events of the stream, in order, are the records of the log applied after the
stream began.

- **`large_order`**: `qty` travels in lots of the feed; its range in `/api/meta` `limits.inject.large_order` is
  `qty_base`, in units of the base asset (BTC), so that it does not depend on the feed: the front end sends
  `round(qty_base / lot_size)` and the server refuses a `qty` outside the range (`out_of_range` with `field: "qty"`
  and the bounds in lots).
- **`large_order`** with `post_only: true` (it needs `limit_price`; without it the order is refused,
  `bad_request` with `field: "post_only"`) is a passive limit: it must not take liquidity. If at the boundary it
  is applied at it would cross the book (a buy at or above the best ask, a sell at or below the best bid), it is
  refused there with `code: "would_cross"` and `data: { field: "limit_price", touch }` (`touch` the opposite best
  price, in absolute ticks), and nothing is sent; a held one is refused when it falls due, in its `action`
  event. Otherwise it goes to the exchange as a post-only GTC limit: if the book has moved by the time it arrives
  (the desk's latency) and it would take, the exchange rejects it, and `seats.reports` carries `REJECTED` with
  `reason: "POST_ONLY_WOULD_TAKE"`. Without `post_only` a limit order may cross and take liquidity.
- **`large_order`** in a session without seats: the server first rebuilds it with one seat (§3.1, `twin` false,
  the default seat of `/api/meta`), checks that the market trajectory is unchanged (`trajectory_digest`), swaps,
  and then applies the order; the `ack` comes after the order is applied, or with `ok: false` and the reason.
  An order with an `at_ns` ahead is held from the boundary it is accepted at (its `held_ns`): while the seat is
  built, the session does not step past the boundary at which it falls due, as before a pending shock, and after
  the swap the new world applies it at that boundary (or holds it, if the swap comes first; the `ack` then says
  `scheduled`).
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
  a group take the same agents, the smaller fraction a subset of the larger). Hence two withdrawals that share a
  group must not overlap: a withdrawal whose span `[start, start + duration_ns]` (`start` the boundary it is
  applied at) meets, ends included, that of another one of the session on a group they share, applied or held,
  is refused with `code: "overlap"` and `data: { field: "at_ns", other: { at_ns, until_ns, groups } }` (the span
  and groups of the other one). Withdrawals of different groups may overlap.
- **`at_ns`** of `large_order` and `liquidity_withdrawal`: absent = the next boundary; later = the server holds
  the action and applies it at the first boundary at or after `at_ns` (it is recorded then). A held action can be
  withdrawn with `{ op: "unschedule", at_ns, kind }` while it has not been applied; a `perp_shock` already built
  into the world cannot (the `ack` says so: `code: "not_scheduled"`, `data: { built: true }`). A held action is
  answered at once with `ack` `ok: true` and `data: { scheduled: true, at_ns }`; its `action` event comes when it
  is applied (or refused then), and its record carries `held_ns`. An accepted `perp_shock` is answered with
  `data: { at_ns }`, the instant it takes (the one the server picked when `at_ns` was absent).
- **Held actions and rebuilds.** Every accepted action ends in the action log and in the world the session shows,
  and a replay of the log gives the same worlds. While a rebuild runs (§3.1), the session does not step past the
  boundary at which a held action falls due: it stops there (the wall clock goes on without it, as before a
  pending shock; `status` stays `materialising`), the rebuild catches up with it, the session swaps, and the world
  that stays applies the action at that boundary, the one it would have taken without the rebuild. Its `action`
  event and its record come then. If the rebuild fails instead, the world the session had applies it at the
  same boundary. Nothing held can be added or withdrawn during a rebuild (`busy`).
- Validation: every field is checked (ranges of `/api/meta` `limits.inject`); a refusal says which field and why.
- **Refusals** (`ack` and the `action` event with `ok: false`) carry, besides `reason` (English text), a stable
  `code` and, when useful, `data`: `out_of_range` (`field`, `min`, `max`), `too_late` (`earliest_ns`),
  `needs_probes`, `needs_seat`, `busy` (a rebuild is running), `invalid_overrides` (`errors` as
  `/api/validate`), `not_scheduled`, `unknown_seat`, `unknown_order`, `would_cross` (`field`, `touch`), `overlap`
  (`field`, `other`), `sealed` and `unknown_window` (`window`; §6.5), `bad_request`. The front end translates by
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
invalid set is refused with the errors of every field and nothing is rebuilt. A fixed parameter (`fixed` in
`/api/meta`) is accepted with its own value, which changes nothing; any other value of it is refused. A
`respec` while another rebuild runs is refused.

**Held actions during a rebuild** stop the session at the boundary where they fall due, and the world that
stays applies them after the swap (§3, "Held actions and rebuilds"). **A failed takeover** (the rebuilt worlds
cannot be assembled at the boundary of the swap) ends the session as a failure of the simulation does: an
`error` event, the session `failed`, and the `ack` of what asked for the rebuild with `ok: false`; a rebuild
that fails before the swap leaves the session going on with its world, and that `ack` says why.

### 3.2 Counterfactual twin (`fork`)

`{ op: "fork", on: true }` clones feed `0` at the next boundary into feed `1`, labelled B: from then on,
injections and `respec` apply to A (feed `0`) only, and B runs the same specification without them, in step
with A. Actions held before the `fork` that fall due after it are applied to A only: B is A without anything
applied to A after the fork (its log is the first `actions_prefix` records of A's), and the record of such an
action says so by its `held_ns`, before the fork, and its `boundary_ns`, after it. To have it in both worlds,
apply it before the fork. `on: false` drops B. `hello` lists the feeds; frames and `slow` blocks of B carry `feed: 1` and B's own
agents, hashes and trades. A recording of a forked session keeps both feeds. The difference A − B of any series
is the effect of what was done to A.

## 4. Recording (`.mlrec`)

```
magic "MLREC1\n"
u32 header_len, header (JSON): { proto, hello: <the hello message as JSON>, index: [ [q0, offset, length], ... ],
                                 stats, end_q?, end_qs?, description? }
chunks: each chunk is a gzip member holding consecutive messages, each prefixed by a u32 length
```

- Every `u32` is little-endian.
- `offset` and `length` are bytes of the compressed chunk; `offset` counts from the first byte after the header.
- `q0` is the first quantum of the key frame (of instrument `0`, §2.5) that opens the chunk; `end_q` is one past the last quantum of the
  recording, and `end_qs` the same for every chunk (in the order of `index`). A reader without them takes the end
  from the last chunk.
- `hello` is the session description at the end of the recording; a saved live session carries its action log
  in `hello.session.spec.actions`.
- `stats` is meant to carry, per series, the quantiles needed for relative alert thresholds; the server writes it
  empty (`{}`) for now.
- `description` (draft 8, optional): the text given when the session was saved (§7); absent without one. The
  library keeps the description it shows in a side file (§7), so this is the one the recording carries when it
  is downloaded, imported elsewhere or exported.

A chunk covers about 10 s of simulated time. The first frame of every chunk is a key frame of instrument `0`, so
playback can start at any chunk; a chunk is cut only at such a key frame, and the frames of another instrument in
it may begin with an ordinary frame (§2.5). The first chunk may begin with events stamped before its key frame
(the first `status` events of a session); every other chunk may begin with the `phase` events in force at its
key frame, repeated (§2.5), also stamped before it. A reader applies them in order. Frames before the first key frame of a session are not recorded. The
header is written last: a recording in progress keeps it in a side file (`header.json`, with `in_progress: true`)
next to the chunks (`chunks.bin`).

## 5. Transport

The server (`marketlab-dash serve`) listens on a loopback address only (`127.0.0.1:8501` by default; reach it from
another machine through an SSH tunnel).

**HTTP.** `GET /api/meta` (version, limits, models, presets, parameters), `POST /api/validate`, `GET|POST /api/sessions`,
`DELETE /api/sessions/{id}`, `POST /api/real` (§6.4),
`POST /api/sessions/{id}/save`, `GET|POST /api/recordings`, `GET|PATCH|DELETE /api/recordings/{name}` (`GET` with single
`bytes=` ranges), `GET /api/recordings/{name}/info`, `POST /api/recordings/{name}/verify` (§7), and the files of the
front end. Every request, the WebSocket included, is refused with `403` unless its `Host` is
`127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (the port the server listens on) and its `Origin`, when
there is one, is the server's own (`http://` and that `Host`; `serve --allow-origin <origin>` adds one, for a
development server of the front end). A `POST` or `PATCH` without `Content-Type: application/json` gets `415` (with nothing to
say, its body is `{}`); the one exception is the import of a recording, `POST /api/recordings`, whose body is the
file and whose type is `application/octet-stream` (§7).

**WebSocket** `GET /ws/sessions/{id}` (`404` for a session that does not exist). Binary messages from the server
are the messages of §2; text messages from the client are the control messages of §3. On connection the server
sends `hello`, the state now (§2.3), then the history (which opens with the phase in force, §2.5) and the live
stream with nothing lost or repeated in between. Two query parameters choose where the history starts:

- `history_s=<s>`: that many simulated seconds before the end of what was published (the server's `history_s`
  setting when absent);
- `from_q=<q>` (wins over `history_s`): a client that reconnects names one past the last quantum it received. The
  stream restarts at the key frame of the recorded chunk that holds `q` (the client drops the quanta it already
  has), and the events stamped before `q · quantum_ns` are left out: the client has them. An event stamped exactly
  at that boundary may come again; the client recognises it (same bytes, same stamp).

**Models** (draft 7). `GET /api/meta` carries `models`, the models of the market the server offers, in order,
the reference model first: `[ { id, label, experimental, presets: [ <preset id>, ... ] } ]`; every preset of
`presets` names its `model`. A model brings its parameters, its presets and its reference runs (`marketlab-dash
verify --model <id>`). An `experimental` model is not validated against the real market and is offered only
when the server's settings name it (`experimental_models`); by default the list holds the reference model alone.
A client before draft 7 ignores the key and sees the same presets as before; a client of draft 7 reads an absent
`experimental` as `false`. The session says the same of its own model without `/api/meta`: `hello.session.spec.model`
and `hello.session.experimental` (§2.1), and the `verify` event names the model of its reference run (`model`,
`experimental`, §2.3).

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

**Sessions** (`GET /api/sessions`, and the `201` of `POST /api/sessions`): `{ id, name, preset, window, seed,
seats, horizon_ns, warmup_ns, spec, injections, feeds, compare, rebuild, last_rebuild, state, now_ns, speed,
achieved_speed, error, verify, clients, recording, published, ws }`. `spec` is `hello.session.spec` now with the
action log so far in `actions`: the records a saved recording carries (§4), so that the pair reproduces the session
as §3 says; `injections` is that log as the library lists the injections of a recording (`Injection` of §7.1, one
per record, in order; their number is that of the log). A session opened with `actions` or with `from_recording` and
`with_actions` lists the log it replayed from its `201` on, and every action accepted later joins both. (Before
this revision `spec.actions` was always `[]` and `injections` absent.) A server keeps at most `limits.max_live`
sessions that have not finished or failed: one more is refused with `409` and `{ error, code: "max_live", data: {
max_live, live } }` (the limit and the sessions that count), before its preset, window or recording is looked at
(an offline server answers `offline` first, §7.3); the front end translates the code and may offer to close one.

`subscribe` does the same on an open connection (`from_q` as above; `feeds` names the feeds wanted, `0` and, with a twin, `1`) and is answered with `ack`. A client that falls behind by more than the server's queue
(`client_queue` messages) loses messages: the server stops sending it ordinary frames and sends it the next key
frame of the live stream; the client, seeing a gap before that key frame, asks with `subscribe` for the stream
from its last quantum, so it keeps its history.

## 6. Real against simulated

A *comparison session* shows the real market of a window of the study and the simulation of the same window on
one clock: feed `0` is the simulated world (`source: "sim"`), feed `1` the real tape (`source: "real"`). The real
tape is converted by the server; nothing outside the open data is ever read (§6.5).

### 6.1 Windows, seeds and spans (`GET /api/meta`)

Every preset of `presets` carries, besides the fields of §5:

```
seeds:   [ { seed, role: "reference" | "other", note } ]      # the seed of reference first
compare: { available, missing?, from_s, to_s, grid_s, max_s }  # whether its real tape can be played
```

- **Presets.** The seven sample windows (`ventana-<token>`) and `referencia-26sep` (the window of 26 September 00Z,
  the self-test of the engine; its tape is valid 97 % of the time, see `invalid` below) can be compared. The
  synthetic preset cannot (`compare.available: false`, with the reason in `missing`), nor can a window whose tape
  is missing or whose `meta` the server refuses (§6.5; checked when the server starts). A preset whose inputs are
  missing, or whose replay directory holds perpetual files whose recorded digests are not those of its
  configuration, is unavailable with the reason in `missing`.
- **Seeds.** Official windows: their original seed is the `reference` one; the `other` one is the seed of the
  validation campaign (7500 + the index of the window). Out-of-sample windows: the campaign seed is the
  `reference` one, the next seed the `other`. The front end labels the `other` seed as not a reference run.
- **Span.** `from_s`, `to_s` are the default span (600 s to 1500 s: the first 600 s of a window are the warm-up of the
  model); `grid_s` (5) the grid spans are aligned to (a span is widened to it: `from` down, `to` up); `max_s` the
  length of a window (21 600).
- `meta.compare` gives the same defaults, the depth of the real book (`{mode: "band", band_bp: 25}`) and `notes`:
  among them, that the windows of 23 September 06Z and 25 September 12Z are not presets (their research
  configurations do not start with the perpetual files of the official runs; the validation configuration and
  its replay directory do).

### 6.2 The session

`POST /api/sessions` with `{ preset, compare: true, from_s?, to_s?, seed?, name?, speed?, paused? }` (any other
field of a session is refused with `400`, as are `from_s` / `to_s` without `compare`; a span outside
`0 <= from_s < to_s <= 21600` too). The answer is the session as `GET /api/sessions` lists it, with `compare`:
`{ from_ns, to_ns, sim: { cached, end_ns }, real: { cached, end_ns } }` (how far each track is written, and
whether it came from the cache).

```
hello.session = { ..., kind: "live",
                  horizon_ns: to_ns, warmup_ns: from_ns,
                  spec: { preset, window, seed, seats: [], overrides: {}, probes: false, actions: [],
                          compare: { from_ns, to_ns } },
                  compare: { from_ns, to_ns, grid_ns, sim_horizon_ns },
                  feeds: [ <feed 0: the simulated world, label "sim">, <feed 1: the real tape, label "real"> ] }
```

- **Name.** `name` is the one of the request. Without one, the server writes `<window label> · <from>–<to> s ·
  <seed>`, with no words in any language: a client labels the session in its own language from `spec.window`,
  `spec.seed` and `compare` (the span), and need not show `name`.
- **The simulation** is the world of the window for six hours (`sim_horizon_ns`), without seats or probes, from
  `t = 0`. Until it has reached `from_ns` the session is warming up (`status` `warming`, `progress` in [0, 1]); the
  stream starts at `from_ns`, with a key frame of each feed, and ends at `to_ns` (`status` `finished`). Nothing
  before `from_ns` is streamed.
- **One clock.** Both feeds advance together: a frame of feed `0` and a frame of feed `1` cover the same quanta
  and go out in time order. `play`, `pause`, `speed`, `step` act on both. `inject`, `fork`, `respec`,
  `unschedule` are refused (`bad_request`): the tape cannot react, and the comparison is of the model as
  calibrated.
- **`seek`** `{ op: "seek", t_ns }` jumps, forwards or backwards, to the key frame at or before `t_ns`: the
  quantum `from + 50·⌊(t/100 ms − from)/50⌋` (5 s grid from `from_ns`). `t_ns` outside `[from_ns, to_ns)` is
  refused (`out_of_range`, field `t_ns`). The server sends `ev` `jump` `{from_ns, to_ns}`, then the phase in
  force at the target of every instrument that announced one (§2.5; none with the defaults), then the key frame of
  each feed at the target (also when paused), then goes on in the state it was in (a finished session is paused
  after a jump). A jump forwards past what the simulation has written so far waits for it (`status` `warming`),
  and the key frames of the target go out when it is reached, also when the session stays paused there.
  A client resets its stores at the key frames after `jump` (they are not contiguous with what it had).
- **History and recording.** A jump restarts the history and the recording of the session: `subscribe` /
  `from_q` and `POST /api/sessions/{id}/save` reach back to the last jump only. A saved comparison is an ordinary
  recording with both feeds.
- **Pacing figures.** `due_ms` as in §2.2. The `perf` of the slow blocks of feed `0` is that of the playback
  (`speed` achieved, `lag_ms`), not that of the simulation, which ran ahead at full speed; `hash` is the running
  hash of the simulated world.
- **Key frames on request.** A client that fell behind gets the next key frame of the grid (at most 5 s of
  simulated time later).
- **Cache.** The server keeps the frames of each simulated world (from `t = 0` to the end of the longest span
  asked) and of each converted span in its cache directory (`cache_dir`, at most `cache_max_mib`; the least
  recently used tracks go first, never one being played). A second session of the same window, seed and
  version of the server does not simulate again; one whose span ends further than the cached world simulates
  from `t = 0` and replaces it.

### 6.3 The real feed

The description of feed `1` (`hello.session.feeds[1]`):

```
{ feed: 1, label: "real", source: "real", symbol: "BTCUSDT", base: "BTC", quote: "USDT",
  tick_size: 0.01, lot_size: 1e-5, price_base,                    # middle of the touch at the start of the window
  caps: { interactive: false, groups: false, order_counts: false, l3: false, accounts: false,
          reference: true, hashes: false },
  groups: [],
  window: { label, t0_abs_ns },
  span: { from_ns, to_ns },
  depth: { mode: "band", band_bp, band_ticks, recentre_ticks } | { mode: "full" },
  invalid: [ [from_ns, to_ns], ... ],                             # quanta whose book is not usable
  valid_fraction,                                                 # share of the span outside `invalid`
  origin: { kind: "snapshot", age_ns } | { kind: "cold", lead_ns },   # how the book of the tape was started
  gaps, resyncs }                                                 # counts of sequence gaps and resynchronisations
```

- **Frames** follow §2.2 with one quantum per tape step: quantum `q` is the book after the events stamped before
  `(q + 1) · 100 ms`. `l1` is the touch of the tape at the end of each quantum. The book rows are the levels of the
  band that changed; a key frame lists the whole band (every 5 s on the grid, at the start of the span, and in
  a quantum in which the tape cleared its book to resynchronise). The server checks while converting that the
  touch rebuilt from the rows it sends equals the touch of the tape at every quantum and refuses to send a
  tape where it does not.
- **Trades** (`tr`) are those of the tape, one row each, with the aggressor side of the tape (`a`), `tg` and
  `mg` 255 (unknown), `fl` 0, and as the touch before the trade (`pb`, `pa`) the touch at the start of the
  quantum (the tape does not time the book inside a step). `ts` has millisecond resolution.
- **Reference** (`ref`): the prints of the perpetual (at most one per millisecond, no quantity), `s` its aggressor
  side when known. The simulated feed replays the same series, so the reference line is the same in both panels.
- **Depth: a band.** The tape keeps every level ever seen (up to 59 000 at once in the most active window, most of
  them stale far from the touch). The server sends, on each side, the levels within `band_ticks` of an anchor that
  follows the best price of that side; the anchor moves when the best price is more than `recentre_ticks` (a
  quarter of the band) away from it, and the levels that enter or leave the band then are sent as rows.
  `band_bp` is 25 basis points of `price_base` (`band_ticks` ≈ 21 000 ticks at 85 000 USDT): it covers the
  ladder (20 levels a side), the depth curve and the heatmap of ±10 bp with room for the touch to move between
  recentrings. Measured on the default span of the window of 21 September 12Z: 1 700 levels sent on average
  (2 000 at most) against 45 000 in the book; 3.5 MB of recording instead of 34 MB with the whole book. A level
  outside the band is not shown, so depth beyond 25 bp is not available from the real feed.
- **`invalid`**: the intervals where the tape marks its book unusable (`valid = 0`), in ns since the start of the
  window, inside the span. They travel in `hello` (they are known before the session starts and are few) rather
  than as events; a panel shades them and leaves them out of comparisons. The frames go on through them.
- Absolute dates are only in `window` (`t0_abs_ns`); everything else is relative to the start of the window.

### 6.4 Converted spans (`POST /api/real`, `marketlab-dash convert-real`)

`POST /api/real` with `{ window, from_s?, to_s?, depth?: "band:<bp>" | "full", name?, overwrite? }` converts a span of
the tape of a window (default the whole window, `band:25`) into a recording of the library and answers
`{ name, bytes, url, window, from_s, to_s, quanta, trades, prints, rows_sent, wall_s }` (`201`), `400` for a window
or span the guard or the tape refuse (a refused window with the `code` of §6.5), `409` if the name exists or another
conversion is running (the server converts one span at a time). With `depth: "full"` a span lasts at most 1 800 s
(the whole book takes about 35 MB per 15 minutes); a longer one is refused with `out_of_range` (`field: "to_s"`).
`marketlab-dash convert-real --window <token> [--from 600s --to 1500s] [--depth band:25] --out x.mlrec` does the same from the command line, and without `--out`
only measures. The recording has one feed, the real one (feed `0` in it), and
`hello.session = { kind: "recording", horizon_ns: to_ns, warmup_ns: 0, spec: { preset: "real", window, seed: null,
seats: [], overrides: {}, probes: false, actions: [], span: { from_ns, to_ns } }, feeds: [ <real feed> ] }`; its
header carries `track: { kind: "real", converter }`. A sample is `protocol/fixtures/real/real-600s-3s.mlrec` (3 s
of the window of 21 September 12Z from 600 s); it is kept apart from the recordings of `protocol/fixtures/`, which
are all of simulated sessions. A span need not be on the 5 s grid; the first frame
is a key frame either way. `marketlab-dash check-real [--window <token> ...]` runs the self-test of the tapes
(every tape of the study by default): the touch rebuilt from all the rows of a tape equals its `l1` at every step.

### 6.5 The seal

The server opens a tape only if: the token has the form `YYYYMMDDTHHZ` and is one of the 180 windows of the study
(compiled into the server); the window ends at or before 2026-11-08T00:00Z; the file `<token>.npz` resolves, after
every `..` and symbolic link (links into the directories that are never read are refused without being
followed), to that same name directly inside the tape directory, and through the guard of the configurations;
and its `meta` says `source: "real"`, the same window, the start of that window, steps of 100 ms and no more than
six hours. A tape carries no symbol: BTCUSDT follows from its directory and the list of windows. The simulated
side goes through the guard of every session (§5): `BTCUSDT` only, windows ending at or before the seal, perpetual
files dated 2026-11-07 or earlier.

A refused window says why with its `code` (and `data: { window }`), in `POST /api/real` and in `POST /api/sessions`
(`400 { error, code, data }`): `sealed` for a window that ends after 2026-11-08T00:00Z, whether or not it is one of
the windows of the study; `unknown_window` for a token that is not one of them (or not a token), and for a preset
`ventana-<token>` the server does not offer. A client tells a sealed window from what the server answers, not
from the date of the token.

## 7. The library, the offline server and the static site (draft 8)

The *library* is the directory of saved recordings of the server (`library_dir`). A recording enters it when a
session is saved (`POST /api/sessions/{id}/save`), a span of a real tape is converted (§6.4) or a file is
imported. Each recording `<name>` (letters, digits, `.`, `_` and `-`, ending in `.mlrec`) may have a side file
`<name>.meta.json` with its description and the outcome of its verification.

Every error of this section answers `{ error, code, data? }`: `error` is English text, `code` a stable code the
front end translates (it shows `error` when it does not know the code), `data` details for the code.

| `code` | Status | Meaning |
|---|---|---|
| `offline` | 403 | The server runs offline: nothing that simulates or converts is started. |
| `not_found` | 404 | No recording of that name. |
| `exists` | 409 | A recording of that name exists (an import or a save without `overwrite`, a rename onto it). |
| `busy` | 409 | A verification is running: of this recording (it cannot be removed, renamed or overwritten meanwhile) or, for `verify`, of another one (`data: { name }`). |
| `bad_name` | 400 | Not a name of the library. |
| `too_large` | 413 | An import larger than the server takes (`data: { max_bytes }`). |
| `unreadable` | 422 | An import that is not a complete recording (see below). |
| `not_applicable` | 400 | A real tape or a comparison cannot be replayed from a specification (`data: { source }`, and `reason: "no_hashes"` for a recording without hashes). |
| `max_live` | 409 | `POST /api/sessions` (also with `from_recording`) past the live sessions the server keeps (`data: { max_live, live }`; §5). |
| `bad_request` | 400 | Anything else (an unknown field, a description too long). |

### 7.1 The rows (`GET /api/recordings`)

An array of rows, one per file of the library, by name. A row is read from the header of the recording and from
the events of its last chunks; no frame is decoded but, for a recording saved before its horizon, the last
blocks of hashes. `GET /api/recordings/{name}/info` answers the row of one recording.

```
{ name, url, bytes, modified_s,                 # file name (the id), download path, size, last change (s since epoch)
  title, description,                           # hello.session.name; the description (side file, else the header's), or null
  source: "sim" | "real" | "compare",
  model, experimental,                          # spec.model (absent: "c99h1"); hello.session.experimental
  preset, window, window_t0_ns,                 # spec.preset, spec.window ("synthetic" or a token), start of the window in epoch ns or null
  reference_tape: "real" | "synthetic" | null,  # the perpetual that drives the simulated world
  seed, horizon_ns, quantum_ns, warmup_ns,      # seed null for a real tape
  start_ns, end_ns, recorded_ns,                # what the recorded frames cover
  desk: null | { seats, inbound_ns, outbound_ns },   # the latency of the first seat, each way
  probes, twin,                                 # twin: the recording carries B
  params: [ { id, value, default } ],           # the parameters changed; default null when the server does not know the preset
  injections: [ Injection, ... ],               # the action log, structured
  caveats: [ ... ],                             # as hello.session.caveats (§2.1)
  compare: null | { from_ns, to_ns },           # a comparison session (§6.2)
  span: null | { from_ns, to_ns },              # a converted real tape (§6.4)
  hashes: null | { log_hash, econ_hash, events, at_ns, final, twin? },
  verification: { state, ... },
  chunks, end_q,
  session: { name, preset, window, seed, horizon_ns, quantum_ns } }   # the row of draft 7, kept

Injection = { t_ns, kind, held_ns?, inst?, ... }:
  large_order           seat, side (+1 buy / -1 sell), qty_lots, qty_base (units of the base asset), limit_price? (absolute ticks), post_only?
  cancel, cancel_all    seat, orders (how many orders it reached)
  perp_shock            bp, duration_ns?, ramp_ns?
  liquidity_withdrawal  groups, fraction, duration_ns
```

- `t_ns` is the instant the action took effect (its `at_ns`, else its boundary); `held_ns` the boundary at
  which an action held for later was accepted (§3). The texts are the front end's: the row has no words.
- `hashes`: `final: true` with the `verify` event of the session at its horizon (`econ_hash`, and `twin` with B);
  otherwise the hash of the last slow block of feed `0` (`econ_hash` null, `at_ns` the end of that block).
  `null` for a real tape and for a recording without either.
- An unreadable file is a row `{ name, url, bytes, modified_s, error, verification: { state: "not_applicable",
  reason: "unreadable" } }`; the rest of the list is not affected.
- The session that is running is not a row: a client shows it from `GET /api/sessions` (its `recording` says
  how much of it is recorded, its `injections` what was done to it, in the form above; §5) next to the rows.

**Verification.** `verification.state`:

| `state` | Fields | Meaning |
|---|---|---|
| `unverified` | | Never verified, or the file changed since (its size or time of change). |
| `running` | `progress` in [0, 1] | Being verified now. |
| `reproducible` | `checked_s`, `wall_s`, `until_ns` | Replayed from its specification and action log (as `verify --recording`), it gives the hashes it carries. |
| `identical_reference` | `reference`, `checked_s`, `wall_s`, `until_ns` | Reproducible, and a run of the reference model v1.0 (`c99h1`) without actions whose specification is one of its reference runs (`reference` names it), replayed to its horizon, with the pinned hashes of that run. An experimental model never gets this state. |
| `mismatch` | `rows` (those of `verify --recording`: `feed`, `field`, `recorded`, `obtained`, `ok`, `detail?`) | The replay does not give the hashes it carries. |
| `not_applicable` | `reason`: `real`, `compare`, `no_hashes`, `unreadable` | Nothing to replay. |
| `error` | `message` | The replay could not run here (its preset or model is not available on this server). |

`POST /api/recordings/{name}/verify` (body `{}`) starts it and answers `202` with the row (`running`). The
recording is replayed on one thread of its own, one verification at a time: another one is refused with `busy`
(`data: { name }` of the one running) while it runs. The outcome is written to the side file and holds while the
file keeps its size and time of change. A client polls `GET /api/recordings/{name}/info` for the progress.
`marketlab-dash verify --recording <file> [--data <settings>]` writes its outcome to the side file in the same way
when the file lies in the library of those settings (`reproducible`, `identical_reference` or `mismatch`; a replay
that cannot run is an error of the command and writes nothing), so that a recording verified from the command line
is not listed as `unverified`.

### 7.2 Managing the library

- **Import** `POST /api/recordings?name=<name>[&overwrite=true][&description=<text>]`, body the bytes of the file
  (`Content-Type: application/octet-stream`). The server takes at most `max_import_mib` MiB (its settings, 1024 by
  default; `too_large` before reading the body when `Content-Length` says more). The bytes go to a temporary file
  inside the library, and the file is accepted only if it reads whole: the header (protocol version, `hello`
  with a session), every chunk of its index inside the file and in order (a truncated recording is refused),
  each chunk decompressed, every message a message of this protocol and every chunk with frames opened by a key
  frame of instrument `0` at its quantum of the index. Then it takes its name (`201`, the row); otherwise
  `unreadable` (`422`) and nothing is kept. The description is the one given or, without one, the header's
  (§4). Nothing is ever written outside the library.
- **Rename and describe** `PATCH /api/recordings/{name}` with `{ name?, description? }` (`description: null` or
  `""` clears it; at most 500 characters, no control characters but line breaks and tabs). Answers the row under
  the name the recording has now; the side file (and so the verification) follows the recording.
- **Remove** `DELETE /api/recordings/{name}`: `204`, the recording and its side file.
- **Save** `POST /api/sessions/{id}/save` takes `description` besides `name` and `overwrite`; it goes to the side
  file and to the header of the recording (§4). It answers `200` with the row of the recording just written
  (§7.1), the one `GET /api/recordings/{name}/info` gives: its `name`, `bytes` and `url` are the keys of the answer
  before this revision, so a client of then reads it as it did. A session saved before its first block of hashes
  has `verification: { state: "not_applicable", reason: "no_hashes" }`; one saved at its horizon, `unverified`.
- **Open again** `POST /api/sessions` with `{ from_recording: <name>, with_actions?, name?, speed?, paused?,
  warmup_s? }` (any other field is refused, `bad_request`) creates a live session with the specification of a
  simulated recording (preset, model, seed, horizon, parameters, seats and their latency, probes, warm-up unless
  `warmup_s` says otherwise, and its title unless `name` does), as `verify --recording` rebuilds it; with
  `with_actions: true` it replays its action log first, as `POST /api/sessions` with `actions` does (§5). The twin
  of a recording is not recreated (a client may `fork`). A real tape or a comparison is refused with
  `not_applicable`; a recording whose preset or model the server does not offer, with the code of that refusal.

### 7.3 Offline (`serve --offline`)

The server starts no simulation: `POST /api/sessions`, `POST /api/validate`, `POST /api/real`,
`POST /api/sessions/{id}/save` and `POST /api/recordings/{name}/verify` answer `403` with `code: "offline"`, and
`/api/meta` says `offline: true`. The front end, the library (rows, downloads with ranges, import, rename,
description, removal) and the results, which are part of the front end, are served.

### 7.4 The static site (`marketlab-dash export-static`)

`marketlab-dash export-static --out <dir> [--recordings a,b | --all] [--web <dist>] [--data <settings>]` writes a
site into a new or empty directory, and nothing else:

```
<dir>/                        the compiled front end (--web, by default web/dist of the workspace), as it is
<dir>/recordings/<name>       the recordings chosen, as they are in the library
<dir>/recordings/index.json   their rows, as GET /api/recordings gives them (§7.1), with url "recordings/<name>"
<dir>/static.json             { static: true, proto: 1, server, exported_s, recordings: "recordings/index.json", count }
```

- The front end knows it is static because `static.json` exists (`web/dist` has no such file, and the export
  refuses a front end that has one): it then
  reads the recordings from `recordings/index.json` and plays them from their `url`, relative to the site, and
  offers nothing that needs the server.
- `--all` takes every readable recording (an unreadable one is left out and reported in the summary the command
  prints); `--recordings` takes those named, and a missing or unreadable one stops the export before anything is
  copied. Without either, the site has no recordings (the results only). A verification that was running is
  written as `unverified`.
- Any file server opens it. A file server may ignore range requests and answer a whole recording (`200`): a client
  reads it that way as well.
