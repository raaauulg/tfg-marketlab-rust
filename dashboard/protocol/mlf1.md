# MarketLab feed protocol, version 1 (`mlf/1`)

Status: draft 3. The server (`marketlab-dash`) and the front end (`web/`) both implement this document. The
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
- **Absolute dates and price levels** appear only in the session description (`hello`), never in the data
  messages. A view that hides dates and rescales prices only has to rewrite `hello`.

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
    spec: { preset, window, seed, seats, overrides, actions },   # what reproduces the session
    feeds: [ Feed, ... ] } }

Feed = { feed: 0, label, source: "sim" | "real",
         symbol, base?, quote?,                                # asset names ("BTC", "USDT"); optional
         tick_size, lot_size, price_base,
         ref_base_ticks?,                                     # basis subtracted from reference prints to get V; see below
         caps: { interactive, groups, order_counts, l3, accounts, reference, hashes },
         groups: [ { g: 0, name: "zi", kind, count, first_agent, latency: {inbound, outbound} }, ... ],
         window: { label, t0_abs_ns? } }
```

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
  slow: { ... }                                              # optional, see below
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

### 2.3 `ev` — session event

```
{ t: "ev", ts, kind, ... }
```

`kind` is one of:

| `kind` | Fields |
|---|---|
| `status` | `state`: `"warming"`, `"running"`, `"paused"`, `"finished"` or `"materialising"`; `progress?` in [0, 1] |
| `action` | `action` (the action record as accepted or refused), `ok`, `reason?` (when `ok` is false), `q` (boundary quantum at which it was applied) |
| `swap` | `feed`, `reason` (the visible world was replaced; a key frame follows) |
| `verify` | `log_hash`, `econ_hash`, `events`, `reference?` (name of the reference run), `match?` |
| `error` | `message` |

### 2.4 `ack`

Answer to a control message: `{ t: "ack", id, ok, reason? }`.

## 3. Client → server

Control messages are JSON text frames: `{ id, op, ... }`.

| `op` | Fields | Meaning |
|---|---|---|
| `play`, `pause` | | Start or stop the pacing. |
| `speed` | `x` | Pacing factor (simulated seconds per wall second); `0` means as fast as possible. |
| `step` | `quanta` | Advance a paused session by that many quanta. |
| `inject` | `action` | See below. |
| `fork` | `on` | Keep or drop the counterfactual twin. |
| `subscribe` | `feeds`, `from_q` | Choose feeds and ask for history from a quantum index. |

Actions follow the names of the strategy protocol of the ranking study:

```
{ kind: "large_order", seat, side, qty, limit_price? }
{ kind: "cancel", seat, order_id } | { kind: "cancel_all", seat }   # order_id as reported in `seats.open`
{ kind: "perp_shock", at_ns, bp, duration_ns?, ramp_ns? }
{ kind: "liquidity_withdrawal", at_ns?, groups, fraction, duration_ns }
```

Every accepted action is appended to the action log of the session with the boundary at which it was applied.
The pair (specification, action log) reproduces the session.

## 4. Recording (`.mlrec`)

```
magic "MLREC1\n"
u32 header_len, header (JSON): { proto, hello: <the hello message as JSON>, index: [ [q0, offset, length], ... ], stats }
chunks: each chunk is a gzip member holding consecutive messages, each prefixed by a u32 length
```

A chunk covers about 10 s of simulated time and starts with a key frame, so playback can start at any chunk.
The header is written last; a recording in progress keeps it in a side file. `stats` carries, per series, the
quantiles needed for relative alert thresholds.
