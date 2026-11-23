# MarketLab feed protocol, version 1 (`mlf/1`)

Status: draft 2. The server (`marketlab-dash`) and the front end (`web/`) both implement this document. The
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
         caps: { interactive, groups, order_counts, l3, accounts, reference, hashes },
         groups: [ { g: 0, name: "zi", kind, count, first_agent, latency: {inbound, outbound} }, ... ],
         window: { label, t0_abs_ns? } }
```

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
          pb_i32, pa_i32, fl_u8 },                           # touch just before the trade; flags: 1 own seat, 2 injected
  ref:  { ts_f64, p_i32, s_i8 },                             # reference (perpetual) prints, price offset from price_base
  flow: { k_u16, g_u8, kind_u8, c_u32 },                     # order messages by group: 0 submit, 1 cancel, 2 amend, 3 reject
  slow: { ... }                                              # optional, see below
}
```

- **Level rows.** A row says that, at the end of quantum `q0 + k`, the level (side, price) holds quantity `q`.
  Updates inside one quantum are merged: the last update of a (side, price) wins. Rows are sorted by `k`
  (non-decreasing); so are the rows of every other array that carries `k` or `ts`.
- **Key frame** (`key: true`). The rows with `k = 0` list the complete book at the end of quantum `q0`: the
  client drops every level they do not mention. The rows with `k ≥ 1` are ordinary updates. The server sends a
  key frame at the start of a session, every 5 s of simulated time, and as the first frame a client receives
  (on connection, after a `subscribe`, after a `swap`, and after the client fell behind and frames were dropped).
- **Continuity.** Frames of a feed are contiguous: `q0` of a frame equals `q0 + n` of the previous one. A client
  that receives a frame that is neither contiguous nor a key frame discards it and waits for the next key frame.
- Trades are never merged or sampled.
- `tg` / `mg` are the group ids of the taker and of the maker (`255` when the feed has no groups).

`slow` is attached about once per simulated second:

```
slow: { acct: { quote_f64, base_f64, mkr_f64, tkr_f64 },     # per agent: balances and cumulative maker / taker notional
        lat:  { g_u8, dir_u8, bin_u8, c_u32 },               # latency samples since the last slow block, log-spaced bins
        own:  { s_i8, p_i32, g_u8, q_f64 },                  # who owns the liquidity near the mid (level, group, quantity)
        hash: { log, events },                               # running log hash and event count
        perf: { speed, lag_ms, events_per_s },               # achieved speed, lag behind the pacing target
        seats: [ { seat, pos_f64, cash_f64, open: [...], reports: [...] } ] }
```

### 2.3 `ev` — session event

```
{ t: "ev", ts, kind, ... }
```

`kind` is one of `status` (running, paused, finished, materialising with a progress fraction), `action` (an
injection was applied: echo of the action record with its outcome), `swap` (the visible world was replaced),
`verify` (final hashes and whether they match a reference), `error`.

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
{ kind: "cancel", seat, cid } | { kind: "cancel_all", seat }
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
