// Windows, spans and the stretches of the real tape without a valid book (protocol §6).
//
// Everything here is plain data: the labels of a window, the spans offered for a window, the request that
// creates a comparison session, the intervals `invalid` of the real feed and the questions the screen asks of
// them (is this quantum inside one, how long are they within the span).

import type { CompareAvailability, CompareSessionRequest, PresetInfo, SeedInfo } from "../../core/api";
import type { FeedDescription, HelloMessage } from "../../core/protocol";

/** A span of a window, in seconds since the start of the window. */
export interface Span {
  fromS: number;
  toS: number;
}

/** An interval of session time, `[from, to)` in ns. */
export type Interval = readonly [number, number];

/**
 * The longest span offered, in seconds. The order-to-trade proxy of the comparison is the study's window over
 * the span, and the study takes windows of at most 900 s: within that, the figure covers the whole span played.
 */
export const MAX_SPAN_S = 900;

/** Parts of a window token (`20260921T12Z`); null when it is not one. */
export function parseWindowToken(token: string | undefined): { year: number; month: number; day: number; hour: number } | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})Z$/.exec(token ?? "");
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4]) };
}

/**
 * Widens a span to the grid of the session (`from` down, `to` up) and keeps it inside the window, as the server
 * does (§6.1). Returns null for a span that is empty or outside the window.
 */
export function alignSpan(span: Span, gridS: number, maxS: number): Span | null {
  const grid = gridS > 0 ? gridS : 5;
  const fromS = Math.max(0, Math.floor(span.fromS / grid) * grid);
  const toS = Math.min(maxS, Math.ceil(span.toS / grid) * grid);
  return Number.isFinite(fromS) && Number.isFinite(toS) && fromS < toS ? { fromS, toS } : null;
}

/**
 * The spans offered for a window: the default one of `/api/meta`, then the spans of the same length that follow
 * it up to the end of the window, and the first five minutes of the default one (a quick look). None longer than
 * `MAX_SPAN_S`. A later span costs a longer first warm-up: the model simulates the window from its start.
 */
export function spanOptions(compare: Pick<CompareAvailability, "from_s" | "to_s" | "grid_s" | "max_s">, count = Number.POSITIVE_INFINITY): Span[] {
  const first = alignSpan({ fromS: compare.from_s, toS: Math.min(compare.to_s, compare.from_s + MAX_SPAN_S) }, compare.grid_s, compare.max_s);
  if (!first) return [];
  const length = first.toS - first.fromS;
  const out: Span[] = [first];
  const quick = alignSpan({ fromS: first.fromS, toS: Math.min(first.toS, first.fromS + 300) }, compare.grid_s, compare.max_s);
  if (quick && quick.toS < first.toS) out.push(quick);
  for (let i = 1; i < count; i++) {
    const next = { fromS: first.fromS + i * length, toS: first.toS + i * length };
    if (next.toS > compare.max_s) break;
    out.push(next);
  }
  return out;
}

export function spanKey(span: Span): string {
  return `${span.fromS}-${span.toS}`;
}

/** `hh:mm:ss` of a number of seconds. */
export function clockOf(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

/** The seed a request names: the one of reference when the choice is not one of the window's seeds. */
export function seedChoice(seeds: readonly SeedInfo[], wanted: number | null): number | null {
  if (wanted !== null && seeds.some((seed) => seed.seed === wanted)) return wanted;
  return seeds.find((seed) => seed.role === "reference")?.seed ?? seeds[0]?.seed ?? null;
}

/** The body of `POST /api/sessions` for a comparison (the session starts running at 1×). */
export function compareRequest(preset: PresetInfo, span: Span, seed: number | null): CompareSessionRequest {
  return { preset: preset.id, from_s: span.fromS, to_s: span.toS, ...(seed !== null ? { seed } : {}), speed: 1 };
}

/** `session.compare` of a comparison session's `hello`; null for any other session. */
export function compareOfHello(hello: HelloMessage | null): { fromNs: number; toNs: number; gridNs: number } | null {
  const raw = (hello?.session as { compare?: { from_ns?: unknown; to_ns?: unknown; grid_ns?: unknown } } | undefined)?.compare;
  if (!raw || typeof raw !== "object") return null;
  const fromNs = Number(raw.from_ns);
  const toNs = Number(raw.to_ns);
  const gridNs = Number(raw.grid_ns);
  if (!Number.isFinite(fromNs) || !Number.isFinite(toNs)) return null;
  return { fromNs, toNs, gridNs: Number.isFinite(gridNs) && gridNs > 0 ? gridNs : 5e9 };
}

/** What a comparison session's `hello` says it shows: the preset, the seed and the span. */
export function sessionChoice(hello: HelloMessage | null): { preset: string; seed: number | null; span: Span } | null {
  const compare = compareOfHello(hello);
  if (!hello || !compare) return null;
  const seed = Number(hello.session.spec.seed);
  return { preset: String(hello.session.spec.preset), seed: Number.isFinite(seed) ? seed : null, span: { fromS: compare.fromNs / 1e9, toS: compare.toNs / 1e9 } };
}

/** The extras of a real feed's description (§6.3) that the protocol types leave open. */
export interface RealFeedInfo {
  invalid: Interval[];
  validFraction: number | null;
  depth: { mode: string; bandBp: number | null; bandTicks: number | null; recentreTicks: number | null };
  span: { fromNs: number; toNs: number } | null;
}

/**
 * How far from the best price of each side the band of a real feed reaches (§6.3), in ticks and in basis points of
 * `priceBase`: at least `band − recentre` (the anchor of the side is at most `recentre` from its best price) and at
 * most `band + recentre`. Null for a feed with the whole book.
 */
export function bandReach(info: RealFeedInfo | null, priceBase: number): { nearTicks: number; farTicks: number; nearBp: number; farBp: number } | null {
  const band = info?.depth.mode === "band" ? info.depth.bandTicks : null;
  if (band === null || band === undefined || !(band > 0) || !(priceBase > 0)) return null;
  const recentre = Math.max(0, Math.min(band, info?.depth.recentreTicks ?? 0));
  const nearTicks = band - recentre;
  const farTicks = band + recentre;
  return { nearTicks, farTicks, nearBp: (nearTicks / priceBase) * 1e4, farBp: (farTicks / priceBase) * 1e4 };
}

/** Sorted and merged intervals; malformed entries are left out. */
export function normaliseIntervals(raw: unknown): Interval[] {
  if (!Array.isArray(raw)) return [];
  const list = raw
    .filter((entry): entry is [number, number] => Array.isArray(entry) && entry.length >= 2 && Number.isFinite(Number(entry[0])) && Number.isFinite(Number(entry[1])))
    .map((entry) => [Number(entry[0]), Number(entry[1])] as [number, number])
    .filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [from, to] of list) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

export function realFeedInfo(feed: FeedDescription | null | undefined): RealFeedInfo {
  const raw = (feed ?? {}) as Record<string, unknown>;
  const depth = (raw.depth ?? {}) as Record<string, unknown>;
  const span = (raw.span ?? null) as { from_ns?: unknown; to_ns?: unknown } | null;
  const fraction = Number(raw.valid_fraction);
  return {
    invalid: normaliseIntervals(raw.invalid),
    validFraction: raw.valid_fraction !== undefined && Number.isFinite(fraction) ? fraction : null,
    depth: {
      mode: typeof depth.mode === "string" ? depth.mode : "full",
      bandBp: Number.isFinite(Number(depth.band_bp)) && depth.band_bp !== undefined ? Number(depth.band_bp) : null,
      bandTicks: Number.isFinite(Number(depth.band_ticks)) && depth.band_ticks !== undefined ? Number(depth.band_ticks) : null,
      recentreTicks: Number.isFinite(Number(depth.recentre_ticks)) && depth.recentre_ticks !== undefined ? Number(depth.recentre_ticks) : null,
    },
    span: span && Number.isFinite(Number(span.from_ns)) && Number.isFinite(Number(span.to_ns)) ? { fromNs: Number(span.from_ns), toNs: Number(span.to_ns) } : null,
  };
}

/** The intervals cut to `[from, to)`. */
export function clipIntervals(list: readonly Interval[], from: number, to: number): Interval[] {
  const out: Interval[] = [];
  for (const [a, b] of list) {
    const lo = Math.max(a, from);
    const hi = Math.min(b, to);
    if (hi > lo) out.push([lo, hi]);
  }
  return out;
}

/** Total length of the intervals, in their unit. */
export function totalLength(list: readonly Interval[]): number {
  let sum = 0;
  for (const [a, b] of list) sum += b - a;
  return sum;
}

/** Index of the first interval that ends after `t` (binary search); `list.length` when none does. */
function firstEndingAfter(list: readonly Interval[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][1] <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Whether `[from, to)` overlaps one of the intervals. */
export function overlapsAny(list: readonly Interval[], from: number, to: number): boolean {
  const i = firstEndingAfter(list, from);
  return i < list.length && list[i][0] < to;
}

/** Whether the quantum that ends at `endNs` (and lasts `quantumNs`) lies, even in part, in an interval. */
export function quantumInvalid(list: readonly Interval[], endNs: number, quantumNs: number): boolean {
  return list.length > 0 && overlapsAny(list, endNs - quantumNs, endNs);
}
