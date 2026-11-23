// What a study is, what it reads and what it gives back.
//
// A study never touches the store of a feed. It consumes one `StudyInput` per quantum (the touch, the trades of
// the quantum, a view of the book and a few counts) and writes its outputs. `adapter.ts` builds that input from
// a `FeedStore`; tests build it from plain arrays.
//
// Units are those of the wire: time in ns of session time, prices in tick offsets from `priceBase`, quantities
// in lots. Outputs are in the unit each one declares.

import type { MessageKey } from "../i18n";

/** One side of the book: its occupied levels, sorted by ascending price. */
export interface BookSideView {
  readonly length: number;
  readonly prices: ArrayLike<number>;
  readonly qtys: ArrayLike<number>;
}

export interface BookView {
  readonly bids: BookSideView;
  readonly asks: BookSideView;
}

/** Trades as parallel columns addressed by sequence number: trade `seq` lives in slot `seq & mask`. */
export interface TradeView {
  /** Time of the trade, ns. */
  readonly ts: ArrayLike<number>;
  /** Price, tick offset. */
  readonly p: ArrayLike<number>;
  /** Quantity, lots. */
  readonly q: ArrayLike<number>;
  /** Aggressor: +1 buy, -1 sell. */
  readonly a: ArrayLike<number>;
  readonly mask: number;
}

/** Everything a study may read about one quantum. The object is reused: a study must not keep it. */
export interface StudyInput {
  /** Index of the quantum. Consecutive calls carry consecutive indices; anything else restarts the study. */
  q: number;
  /** End of the quantum, ns of session time. Everything below is the state at this instant. */
  endNs: number;
  /** Touch. Prices are NaN while the side is empty; quantities are then 0. */
  bid: number;
  ask: number;
  bidQty: number;
  askQty: number;
  /** Mid, carried forward while a side is empty; NaN until the book has been two-sided once. */
  mid: number;
  /** Last print of the reference instrument seen before `endNs`, as a tick offset; NaN when there is none. */
  ref: number;
  /** Trades of this quantum: sequence numbers `[tradeFrom, tradeTo)` of `trades`. */
  trades: TradeView;
  tradeFrom: number;
  tradeTo: number;
  book: BookView;
  /** False where the book is not usable (a gap of a real tape); book studies then give no value. */
  bookValid: boolean;
  /** Price levels whose quantity changed in this quantum (net, after merging the updates of the quantum). */
  levelRows: number;
  /** Order messages of this quantum (submit, cancel and amend); NaN when the source does not count them. */
  orderMessages: number;
}

/** What the studies need to know about the feed they run on. */
export interface StudySource {
  feed: number;
  kind: "sim" | "real";
  quantumNs: number;
  /** Quote units per tick and base units per lot. */
  tickSize: number;
  lotSize: number;
  /** Absolute price, in ticks, of tick offset 0. */
  priceBase: number;
  /** The source counts order messages (a real tape does not). */
  orderCounts: boolean;
  /** The source carries prints of a reference instrument. */
  reference: boolean;
  /**
   * Basis of the reference instrument (reference minus spot, in ticks) as the model fixes it for the window;
   * null when the feed does not say, in which case `mid-v` estimates it.
   */
  refBasisTicks: number | null;
}

/** Unit of an output; the interface formats and labels by it. */
export type StudyUnit =
  | "ratio" // dimensionless
  | "z" // standard deviations
  | "bp"
  | "bpSqrtS" // bp per square root of a second
  | "quote" // notional, quote units
  | "base" // quantity, base units
  | "seconds"
  | "perTrade"; // messages or level updates per trade

/** What a source must offer for an output to exist. */
export type StudyNeed = "orderCounts" | "reference";

export interface StudyOutputDef {
  id: string;
  label: MessageKey;
  unit: StudyUnit;
  /** Decimals shown. */
  decimals: number;
  /** Fixed extent of the value axis, for bounded outputs. */
  range?: readonly [number, number];
  /** Market side the output belongs to; it decides the colour of its mark. */
  side?: "bid" | "ask";
  /** The output stands in for a quantity the source cannot give exactly; it is labelled as a proxy. */
  proxy?: boolean;
  /**
   * The output describes the last completed event of the study (a large trade, for example) and keeps its value
   * until the next one completes. An alert condition on it is evaluated once per event, on the quantum in which
   * the event completes, not on every quantum.
   */
  event?: boolean;
  needs?: readonly StudyNeed[];
}

export interface StudyParamDef {
  id: string;
  label: MessageKey;
  default: number;
  min: number;
  max: number;
  step: number;
}

export type StudyParams = Readonly<Record<string, number>>;

export interface StudyPreset {
  id: string;
  label: MessageKey;
  /** Parameters the preset fixes; the rest keep their defaults. */
  params: StudyParams;
  /**
   * Short text added to the study's short name when the preset is part of what the value means (the window of
   * TI: «TI 5 s»). Without it the default preset adds nothing.
   */
  tag?: MessageKey;
}

/** Outputs drawn together in one chart: they share a unit, so they share the axis. */
export interface StudyView {
  id: string;
  label: MessageKey;
  outputs: readonly string[];
}

export type AlertSeverity = "warning" | "serious" | "critical";

/** One comparison of a default alert rule of a study. */
export interface StudyAlertCondition {
  output: string;
  /** Preset the threshold applies to; the default preset when absent. */
  preset?: string;
  /** Compare the absolute value. */
  abs: boolean;
  op: "gt" | "lt";
  threshold: { kind: "absolute"; value: number } | { kind: "percentile"; p: number };
}

/** A default alert rule of a study. `src/alerts/defaults.ts` turns them into rules of the alert engine. */
export interface StudyAlertDefault {
  /** Identifier of the rule it becomes. */
  id: string;
  name: MessageKey;
  /** How the conditions combine. */
  mode: "all" | "any";
  conditions: readonly StudyAlertCondition[];
  sustainS: number;
  cooldownS: number;
  severity: AlertSeverity;
  /** Whether the rule starts enabled. */
  enabled: boolean;
  /** True when the thresholds are published figures; false for heuristics and session percentiles. */
  published: boolean;
}

/**
 * The running computation of one study on one source. `update` is called once per quantum, in order, and must
 * be deterministic: the same sequence of inputs gives the same outputs. Restarting is done by creating a new
 * instance.
 */
export interface StudyInstance {
  /**
   * Consumes one quantum. Writes the value of every output into `values` (NaN when it has none) and its
   * warm-up progress into `progress` (0 to 1; 1 means defined).
   */
  update(input: StudyInput, values: Float64Array, progress: Float64Array): void;
  /** Caveats of this instance on this source (an estimated input, for example), as dictionary keys. */
  notes?(): readonly MessageKey[];
  /** Number of events completed so far, for studies with `event` outputs. */
  events?(): number;
}

export interface StudyDefinition {
  /** Unique identifier; the directory name. The panel and the help of the study are `study-<id>`. */
  id: string;
  /** Position in the strip and in menus. */
  order: number;
  title: MessageKey;
  /** Label of the tile. */
  short: MessageKey;
  params: readonly StudyParamDef[];
  /** Named parameter sets; the first one is the default. */
  presets: readonly StudyPreset[];
  outputs: readonly StudyOutputDef[];
  /** Charts the study offers; the first one is the default. */
  views: readonly StudyView[];
  /** Output shown on the tile: the first of these that the source can give. */
  primary: readonly string[];
  alerts: readonly StudyAlertDefault[];
  create(params: StudyParams, source: StudySource): StudyInstance;
}

/** State of one output. */
export type OutputState =
  | { state: "defined" }
  | { state: "warming"; progress: number }
  | { state: "unavailable"; reason: MessageKey };

/** Dictionary key that explains why a need is not met. */
export const NEED_REASON: Record<StudyNeed, MessageKey> = {
  orderCounts: "study.unavailable.orderCounts",
  reference: "study.unavailable.reference",
};

/** The parameters of a study with every default filled in and every value inside its range. */
export function resolveParams(def: StudyDefinition, given: StudyParams = {}): StudyParams {
  const out: Record<string, number> = {};
  for (const param of def.params) {
    const value = given[param.id];
    out[param.id] = Number.isFinite(value) ? Math.min(param.max, Math.max(param.min, value)) : param.default;
  }
  return out;
}

/** The parameters of a preset (the default preset when the name is unknown or absent). */
export function presetParams(def: StudyDefinition, presetId?: string): StudyParams {
  const preset = def.presets.find((candidate) => candidate.id === presetId) ?? def.presets[0];
  return resolveParams(def, preset?.params);
}

/** Canonical text of a parameter set: equal parameters give equal keys. */
export function paramsKey(params: StudyParams): string {
  return Object.keys(params)
    .sort()
    .map((name) => `${name}=${params[name]}`)
    .join(",");
}

/** Identifier of the preset whose parameters equal `params`, if any. */
export function presetOf(def: StudyDefinition, params: StudyParams): string | null {
  const key = paramsKey(resolveParams(def, params));
  for (const preset of def.presets) if (paramsKey(resolveParams(def, preset.params)) === key) return preset.id;
  return null;
}
