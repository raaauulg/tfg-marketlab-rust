// Types of the MarketLab feed protocol, version 1 (`mlf/1`). The contract is `dashboard/protocol/mlf1.md`.
//
// On the wire every numeric array is a MessagePack `bin` of little-endian values whose key carries the element
// type as a suffix (`p_i32`, `q_f64`, …). The decoder strips the suffix and hands out typed arrays, so the types
// below describe the *decoded* shape.

export const PROTO_VERSION = 1;

/** Price used on the wire for an empty side of the touch. */
export const EMPTY_PRICE = -2147483648;

/** Sides and aggressors: +1 buy / bid, -1 sell / ask. */
export type Side = 1 | -1;

/**
 * Reserved group ids (protocol, draft 3): besides the groups of `hello`, `tg` / `mg` and the `g` of `flow`,
 * `lat` and `own` may name the own desk (any seat), the initial liquidity seeded by the exchange (not an
 * agent), or an unknown group (a feed without groups, such as a real tape).
 */
export const GROUP_OWN_DESK = 253;
export const GROUP_SEEDED = 254;
/** Group id used when a feed has no agent groups, or the group is not known. */
export const NO_GROUP = 255;
/** The reserved group ids, in order. */
export const RESERVED_GROUPS = [GROUP_OWN_DESK, GROUP_SEEDED, NO_GROUP] as const;

/** Trade flags. */
export const TRADE_FLAG_OWN_SEAT = 1;
export const TRADE_FLAG_INJECTED = 2;

/** Order message kinds of the `flow` block. */
export const FLOW_SUBMIT = 0;
export const FLOW_CANCEL = 1;
export const FLOW_AMEND = 2;
export const FLOW_REJECT = 3;

export interface FeedCaps {
  interactive: boolean;
  groups: boolean;
  order_counts: boolean;
  l3: boolean;
  accounts: boolean;
  reference: boolean;
  hashes: boolean;
}

export interface FeedGroup {
  g: number;
  name: string;
  kind: string;
  count: number;
  first_agent: number;
  latency: { inbound: number; outbound: number };
}

/** Phases of the market of an instrument (protocol draft 7, `ev` `phase`). */
export type MarketPhase = "continuous" | "auction" | "closed" | "halted";
export const MARKET_PHASES: readonly MarketPhase[] = ["continuous", "auction", "closed", "halted"];

/**
 * Trading calendar of an instrument (draft 7): the sessions in which it is open, `[open, close)` in ns since the
 * start of the window; outside them it is closed. `auctions` are the spans of the call auctions that open or close
 * a session. A market that never closes has no calendar.
 */
export interface Calendar {
  sessions: Array<[number, number]>;
  auctions?: Array<[number, number]>;
}

/**
 * One instrument of a feed (draft 7, `feeds[].instruments`). Instrument 0 is the feed's own book; a frame names
 * any other with `inst`. `book: "own"`: the feed carries its order book (l1, rows, trades); `book: "tape"`: an
 * external tape of prints only, such as the perpetual that drives the simulated market (`role: "reference"`, the
 * `ref` block of the frames of instrument `of`).
 */
export interface InstrumentDescription {
  inst: number;
  symbol: string;
  kind: "spot" | "perp" | (string & {});
  role: "traded" | "reference" | (string & {});
  book: "own" | "tape" | (string & {});
  tick_size: number;
  lot_size?: number;
  price_base: number;
  /** For a reference or a derived instrument: the instrument it is linked to. */
  of?: number;
  /** For a reference: the basis the model subtracts to obtain V, in ticks (as `ref_base_ticks`). */
  base_ticks?: number;
  calendar?: Calendar;
}

export interface FeedDescription {
  feed: number;
  label: string;
  source: "sim" | "real";
  symbol: string;
  /** Price of one tick in quote units. */
  tick_size: number;
  /** Quantity of one lot in base units. */
  lot_size: number;
  /** Absolute price, in ticks, that the `_i32` price offsets are relative to. */
  price_base: number;
  /**
   * Basis the model subtracts from the reference (perpetual) price to obtain its fundamental value,
   * V = ref − base, in ticks. Absent when the feed has no reference or the basis is not defined.
   */
  ref_base_ticks?: number;
  /** Names of the assets ("BTC", "USDT"), when the source gives them. */
  base?: string;
  quote?: string;
  caps: FeedCaps;
  groups: FeedGroup[];
  window: { label: string; t0_abs_ns?: number };
  /**
   * Live sessions: the first quantum whose frames in the stream are of the world of this feed (§3.1, «History
   * across a swap»). Before it, after a `respec`, the frames of feed 0 are of the world it replaced, and feed 1
   * (B) was feed 0.
   */
  since_q?: number;
  /** Feed 1 only: what reproduces B (its specification, with `actions_prefix`; §3.2). */
  spec?: Record<string, unknown>;
  /**
   * The instruments of the feed (draft 7). Absent in recordings of earlier drafts: `instrumentsOf` then derives
   * them from the fields above (instrument 0, and the reference when `caps.reference`).
   */
  instruments?: InstrumentDescription[];
}

export interface SessionSpec {
  preset: string;
  /** Model of the world (draft 7); absent in earlier recordings, which are of the reference model `c99h1`. */
  model?: string;
  window: string;
  seed: number;
  seats: unknown[];
  overrides: Record<string, unknown>;
  /** The world was built with probes (needed by `liquidity_withdrawal`). */
  probes?: boolean;
  actions: unknown[];
}

/** Warnings the front end shows about a session (§1). */
export type SessionCaveat = "intensity_fixed" | "outside_domain" | "stress" | (string & {});

export interface SessionDescription {
  id: string;
  name: string;
  kind: "live" | "recording";
  /** Sampling grid of the frames, in ns. */
  quantum_ns: number;
  horizon_ns: number;
  warmup_ns: number;
  spec: SessionSpec;
  feeds: FeedDescription[];
  caveats?: SessionCaveat[];
}

export interface HelloMessage {
  t: "hello";
  proto: number;
  server: string;
  session: SessionDescription;
}

/** Touch at the end of each quantum. A price equal to `EMPTY_PRICE` marks an empty side. */
export interface L1Block {
  bb: Int32Array;
  bq: Float64Array;
  ba: Int32Array;
  aq: Float64Array;
}

/**
 * Level updates. `q` is the quantity after the change; 0 removes the level. With `key` the book is cleared
 * before the rows are applied, so the rows of the first quantum rebuild the full book.
 */
export interface BookBlock {
  key: boolean;
  k: Uint16Array;
  s: Int8Array;
  p: Int32Array;
  q: Float64Array;
}

export interface TradeBlock {
  ts: Float64Array;
  p: Int32Array;
  q: Float64Array;
  a: Int8Array;
  tg: Uint8Array;
  mg: Uint8Array;
  pb: Int32Array;
  pa: Int32Array;
  fl: Uint8Array;
}

export interface RefBlock {
  ts: Float64Array;
  p: Int32Array;
  s: Int8Array;
}

export interface FlowBlock {
  k: Uint16Array;
  g: Uint8Array;
  kind: Uint8Array;
  c: Uint32Array;
}

/**
 * Directions of the latency samples of the `lat` block (protocol §2.2). `0`: towards the agent (execution
 * reports, market data and reference prints reaching it; the probe's *outbound* latency, exchange → agent).
 * `1`: towards the exchange (the agent's requests reaching it; the probe's *inbound* latency, agent → exchange,
 * the «latencia de entrada» of the glossary). The `latency` of a group in `hello` keeps the probe's names.
 */
export const LATENCY_TO_AGENT = 0;
export const LATENCY_TO_EXCHANGE = 1;

/**
 * Number of bins of a latency histogram. The bins are the half octaves of the simulator's probes
 * (`marketlab-live/src/probe.rs`, `LatencyHist`): bin 0 holds 0 ns and bin `b >= 1` holds the latencies in
 * `[2^((b-1)/2), 2^(b/2))` ns; the last bin also takes everything beyond its range.
 */
export const LATENCY_BINS = 96;

/** Bin of a latency in ns (negative values count as 0). */
export function latencyBin(ns: number): number {
  if (!(ns >= 1)) return 0;
  const octave = Math.floor(Math.log2(ns));
  // Guard against a logarithm that lands one octave off at an exact power of two.
  const exact = 2 ** octave > ns ? octave - 1 : 2 ** (octave + 1) <= ns ? octave + 1 : octave;
  const upper = ns >= 2 ** exact * Math.SQRT2;
  return Math.min(LATENCY_BINS - 1, 1 + 2 * exact + (upper ? 1 : 0));
}

/** Lower edge of a latency bin, in ns (0 for bin 0). */
export function latencyBinFloorNs(bin: number): number {
  return bin <= 0 ? 0 : 2 ** ((bin - 1) / 2);
}

/** One seat of the own desk, as the server reports it. Open orders and reports are passed through. */
export interface SeatBlock {
  seat: number | string;
  /** Position in lots and cash in tick·lot units: a number, or a column whose last value is the current one. */
  pos?: number | Float64Array;
  cash?: number | Float64Array;
  open?: Array<Record<string, unknown>>;
  reports?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

/** Low-cadence block, attached to a frame about once per simulated second. */
export interface SlowBlock {
  /**
   * Per agent (index = agent id), in asset units: balances of the quote (USDT) and of the base asset (BTC),
   * cumulative maker / taker notional in quote units and, optionally, the cumulative fees the agent paid to the
   * exchange in the quote asset (`feeq`, quote units) and in the base asset (`feeb`, base units); a rebate is
   * negative. The balances already include those fees. (The seats below keep lots and tick·lot.)
   */
  acct?: { quote: Float64Array; base: Float64Array; mkr: Float64Array; tkr: Float64Array; feeq?: Float64Array; feeb?: Float64Array };
  /** Latency samples since the previous block: group, direction, bin (see `latencyBin`) and count. */
  lat?: { g: Uint8Array; dir: Uint8Array; bin: Uint8Array; c: Uint32Array };
  /** Who owns the liquidity near the mid: side, price, group and quantity. */
  own?: { s: Int8Array; p: Int32Array; g: Uint8Array; q: Float64Array };
  hash?: { log: string; events: number };
  perf?: { speed: number; lag_ms: number; events_per_s: number };
  seats?: SeatBlock[];
}

/** One frame: `n` consecutive quanta of one feed, starting at quantum index `q0`. */
export interface FrameMessage {
  t: "f";
  feed: number;
  /** Instrument of the feed (draft 7); absent = 0, the feed's own book. */
  inst?: number;
  q0: number;
  n: number;
  l1?: L1Block;
  book?: BookBlock;
  tr?: TradeBlock;
  ref?: RefBlock;
  flow?: FlowBlock;
  slow?: SlowBlock;
  /** Wall-clock instant, in ms since the Unix epoch, at which the end of the frame was due (paced live only). */
  due_ms?: number;
}

export interface EventMessage {
  t: "ev";
  ts: number;
  kind: "status" | "action" | "swap" | "verify" | "error" | "jump" | "phase" | (string & {});
  [key: string]: unknown;
}

/**
 * `ev` `phase` (draft 7): instrument `inst` (0 when absent) of feed `feed` (0 when absent) enters `phase` at `ts`.
 * An auction may carry its indicative price (`p`, ticks from the instrument's `price_base`) and volume (`q`, lots),
 * and the instant it is due to end. The same phase may be sent again with new indicative figures.
 */
export interface PhaseEvent extends EventMessage {
  kind: "phase";
  feed?: number;
  inst?: number;
  phase: MarketPhase | (string & {});
  indicative?: { p: number; q: number };
  until_ns?: number;
}

export interface AckMessage {
  t: "ack";
  id: number | string;
  ok: boolean;
  /** Why it was refused, in English. */
  reason?: string;
  /** Stable code of a refusal (§3): `out_of_range`, `too_late`, `needs_probes`, `busy`... */
  code?: string;
  /** Details of the refusal, by code (`field`, `min`, `max`, `earliest_ns`, `errors`...). */
  data?: Record<string, unknown>;
}

export type ServerMessage = HelloMessage | FrameMessage | EventMessage | AckMessage;

/** Client → server control messages (JSON text frames). */
export type ControlMessage =
  | { id: number; op: "play" }
  | { id: number; op: "pause" }
  | { id: number; op: "speed"; x: number }
  | { id: number; op: "step"; quanta: number }
  | { id: number; op: "inject"; action: Record<string, unknown> }
  | { id: number; op: "fork"; on: boolean }
  | { id: number; op: "subscribe"; feeds: number[]; from_q: number };

export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/**
 * Actions of `inject` (protocol §3), named as in the strategy protocol of the ranking study. `order_id` of a
 * cancel is the id the order has in `seats.open` (draft 3; earlier drafts said `cid`).
 */
export type InjectAction =
  | { kind: "large_order"; seat: number; side: 1 | -1; qty: number; limit_price?: number }
  | { kind: "cancel"; seat: number; order_id: number | string }
  | { kind: "cancel_all"; seat: number }
  | { kind: "perp_shock"; at_ns: number; bp: number; duration_ns?: number; ramp_ns?: number }
  | { kind: "liquidity_withdrawal"; at_ns?: number; groups: number[]; fraction: number; duration_ns: number };
