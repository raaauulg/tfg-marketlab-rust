// The fixed instant of the market screen: one instant of session time that every panel of Mercado shows instead
// of the present, in the three layouts. It is fixed with a click on a time plot (a lane of «Línea de tiempo», the
// heat map, the price, the spread), with Shift and a click on the rewinder, with «Ir a» in the rewinder or with the
// arrow keys, and let go with Esc or the ✕ of its chip.
//
// The instant is the end of a quantum: what the panels show at it is the store as it stood once that quantum had
// been applied (the book and the touch at its end, the trades stamped before its end), exactly. The book is
// rebuilt from the journal of the store (`BookJournal`); an instant the store no longer retains is said so by
// every panel, which then shows nothing rather than the present.

import { create } from "zustand";
import { Book, type FeedStore } from "../../core/store";
import { canvasFont, type Theme } from "../../ui";
import type { CanvasLabel } from "./canvasLabels";

/** One quantum of the arrow keys and the quanta of Shift with an arrow (1 s at 100 ms). */
export const INSTANT_STEP_SHORT_NS = 100e6;
export const INSTANT_STEP_LONG_NS = 1e9;

interface InstantState {
  /** The instant fixed, in ns of session time (the end of a quantum); null follows the session. */
  tNs: number | null;
  set(tNs: number | null): void;
}

export const useInstant = create<InstantState>((set) => ({
  tNs: null,
  set(tNs) {
    set({ tNs });
  },
}));

/** The instant fixed, or null. */
export function fixedInstant(): number | null {
  return useInstant.getState().tNs;
}

/** Lets the instant go: every panel follows the session again. */
export function releaseInstant(): void {
  useInstant.getState().set(null);
}

export interface InstantSpan {
  /** First and last instant every panel can show, ns of session time (ends of quanta). */
  fromNs: number;
  toNs: number;
}

/**
 * What can be shown at a fixed instant: the quanta whose book the journal can rebuild and whose touch is still
 * retained. Null while the store has nothing (before the first frame, or without a journal).
 */
export function instantSpan(store: FeedStore): InstantSpan | null {
  const journal = store.journal;
  if (!journal || journal.firstQ < 0 || store.touch.t.total === 0) return null;
  const firstQ = Math.max(journal.firstQ, store.baseQ + store.touch.t.first);
  const lastQ = Math.min(journal.lastQ, store.lastQ);
  if (lastQ < firstQ) return null;
  return { fromNs: (firstQ + 1) * store.quantumNs, toNs: (lastQ + 1) * store.quantumNs };
}

/** An instant on the grid of the quanta (the end of the quantum it falls in, rounded to the nearest end). */
export function onGrid(store: FeedStore, tNs: number): number {
  return Math.max(store.quantumNs, Math.round(tNs / store.quantumNs) * store.quantumNs);
}

/** Fixes the instant at `tNs` (put on the grid and inside what can be shown). Returns the instant fixed, or null. */
export function fixInstant(store: FeedStore, tNs: number): number | null {
  const span = instantSpan(store);
  if (!span || !Number.isFinite(tNs)) return null;
  const at = Math.min(span.toNs, Math.max(span.fromNs, onGrid(store, tNs)));
  useInstant.getState().set(at);
  return at;
}

/**
 * Moves the instant by `deltaNs` (the arrow keys). Without an instant, a step back fixes one before the latest
 * quantum and a step forward does nothing. Returns the instant fixed, or null.
 */
export function stepInstant(store: FeedStore, deltaNs: number): number | null {
  const current = fixedInstant();
  if (current === null) {
    if (deltaNs >= 0) return null;
    return fixInstant(store, store.timeNs + deltaNs);
  }
  return fixInstant(store, current + deltaNs);
}

/** The quantum whose end is the instant `tNs`. */
export function quantumOf(store: FeedStore, tNs: number): number {
  return Math.round(tNs / store.quantumNs) - 1;
}

/** What a panel shows: the present, the store at the fixed instant, or an instant it no longer retains. */
export type InstantView =
  | { kind: "live" }
  | {
      kind: "at";
      tNs: number;
      /** The quantum that ends at the instant. */
      q: number;
      /** Index of that quantum in the per-quantum series of the store (`touch`). */
      index: number;
      /** The book at the end of that quantum. Owned by the cache: read it, do not keep it. */
      book: Book;
    }
  | { kind: "outside"; tNs: number; span: InstantSpan | null };

interface Rebuilt {
  epoch: number;
  q: number;
  book: Book;
}

const rebuilt = new WeakMap<FeedStore, Rebuilt>();

/** The view of the fixed instant for a store; the rebuilt book is cached, so calling it on every frame is cheap. */
export function instantView(store: FeedStore, tNs: number | null = fixedInstant()): InstantView {
  if (tNs === null) return { kind: "live" };
  const journal = store.journal;
  const q = quantumOf(store, tNs);
  const index = q - store.baseQ;
  const touch = store.touch.t;
  if (!journal || index < touch.first || index >= touch.total) return { kind: "outside", tNs, span: instantSpan(store) };
  let cached = rebuilt.get(store);
  if (cached && cached.epoch === journal.epoch && cached.q === q) return { kind: "at", tNs, q, index, book: cached.book };
  const book = cached?.book ?? new Book();
  if (!journal.bookAt(q, book)) {
    rebuilt.delete(store);
    return { kind: "outside", tNs, span: instantSpan(store) };
  }
  cached = { epoch: journal.epoch, q, book };
  rebuilt.set(store, cached);
  return { kind: "at", tNs, q, index, book };
}

/**
 * Sequence number one past the last trade stamped before `tNs`: the tape at that instant ends just before it.
 * Returns -1 when trades stamped before the instant are no longer retained, so the tape cannot show it.
 */
export function tradesEndAt(store: FeedStore, tNs: number): number {
  const trades = store.trades;
  let lo = trades.first;
  let hi = trades.count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (trades.ts[mid & trades.mask] < tNs) lo = mid + 1;
    else hi = mid;
  }
  // Every retained trade is at or after the instant, and older ones were dropped: what came before is gone.
  if (lo === trades.first && trades.first > 0) return -1;
  return lo;
}

/** A key that changes whenever what a panel shows changes from the present to an instant or between instants. */
export function instantKey(view: InstantView): number {
  return view.kind === "live" ? -1 : view.kind === "outside" ? -2 - view.tNs : view.tNs;
}

/**
 * Draws the fixed instant on a time plot: a dashed line in the accent from `top` to `bottom` at `x` (CSS pixels)
 * and, with `flag`, its time on a plate centred on the line at height `flag.y`, kept inside `[0, flag.maxX]`
 * (`flag.before` is called with the left edge and the width of the plate before it is painted). Returns the label
 * painted, for the overflow checker. `scale` multiplies the sizes of the line (device pixels on a uPlot canvas).
 */
export function drawInstantLine(
  ctx: CanvasRenderingContext2D,
  theme: Theme,
  x: number,
  top: number,
  bottom: number,
  flag?: { text: string; y: number; maxX: number; before?: (left: number, width: number) => void },
  scale = 1,
): CanvasLabel[] {
  const lineX = Math.round(x) + 0.5 * scale;
  ctx.save();
  ctx.strokeStyle = theme.accentInk;
  ctx.lineWidth = Math.max(1, Math.round(1.5 * theme.hairline * scale));
  ctx.setLineDash([4 * scale, 3 * scale]);
  ctx.beginPath();
  ctx.moveTo(lineX, top);
  ctx.lineTo(lineX, bottom);
  ctx.stroke();
  ctx.restore();
  if (!flag) return [];
  ctx.font = canvasFont(theme, theme.textXs);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const pad = theme.space2 + theme.hairline;
  const w = ctx.measureText(flag.text).width + 2 * pad;
  const h = theme.rowHeight;
  const bx = Math.max(0, Math.min(flag.maxX - w, x - w / 2));
  const by = flag.y - h / 2;
  flag.before?.(bx, w);
  ctx.fillStyle = theme.surface2;
  ctx.fillRect(bx, by, w, h);
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = theme.hairline;
  ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, h - 1);
  ctx.fillStyle = theme.ink1;
  ctx.fillText(flag.text, bx + pad, flag.y);
  return [{ text: flag.text, x: bx + pad, y: by, width: w - 2 * pad, height: h, cover: true }];
}

/**
 * Reads a session time written as `hh:mm:ss`, `hh:mm:ss,d` or `hh:mm:ss.d` (also without the hours, `mm:ss`, or
 * as plain seconds), in ns. Returns null for anything else.
 */
export function parseClock(text: string): number | null {
  const match = /^\s*(?:(?:(\d{1,3}):)?(\d{1,2}):)?(\d{1,5})(?:[.,](\d{1,9}))?\s*$/.exec(text);
  if (!match) return null;
  const [, h, m, s, fraction] = match;
  const hours = h === undefined ? 0 : Number(h);
  const minutes = m === undefined ? 0 : Number(m);
  const seconds = Number(s);
  // Minutes and seconds below a larger unit stay under 60.
  if (m !== undefined && seconds >= 60) return null;
  if (h !== undefined && minutes >= 60) return null;
  const whole = hours * 3600 + minutes * 60 + seconds;
  const ns = whole * 1e9 + (fraction === undefined ? 0 : Math.round(Number(`0.${fraction}`) * 1e9));
  return Number.isFinite(ns) ? ns : null;
}

/** Outcome of «Ir a»: the instant fixed, or why nothing was fixed. */
export type GotoOutcome =
  | { kind: "fixed"; tNs: number }
  | { kind: "invalid" }
  | { kind: "empty" }
  | { kind: "outside"; tNs: number; span: InstantSpan };

/**
 * «Ir a»: fixes the instant at the session time written in `text`, if it is retained. Nothing is clamped: a time
 * outside what is in memory is refused, with the span that is.
 */
export function gotoInstant(store: FeedStore, text: string): GotoOutcome {
  const ns = parseClock(text);
  if (ns === null) return { kind: "invalid" };
  const span = instantSpan(store);
  if (!span) return { kind: "empty" };
  const at = onGrid(store, ns);
  if (at < span.fromNs || at > span.toNs) return { kind: "outside", tNs: ns, span };
  useInstant.getState().set(at);
  return { kind: "fixed", tNs: at };
}
