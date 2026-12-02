// Instruments, calendars and market phases of a feed (protocol `mlf/1`, draft 7).
//
// Every feed declares its instruments in `hello`; a recording of an earlier draft does not, and its instruments
// are derived here from the fields of the feed: instrument 0, its own book, and instrument 1, the perpetual that
// drives it, when the feed has a reference. With those defaults nothing the panels show changes.

import type { Calendar, FeedDescription, InstrumentDescription, MarketPhase, PhaseEvent } from "./types";

/** Instrument id of the feed's own book. */
export const PRIMARY_INSTRUMENT = 0;

/** The instruments of a feed: as declared, or derived from the feed (earlier drafts). */
export function instrumentsOf(feed: FeedDescription): InstrumentDescription[] {
  if (feed.instruments && feed.instruments.length > 0) return feed.instruments;
  const own: InstrumentDescription = {
    inst: PRIMARY_INSTRUMENT,
    symbol: feed.symbol,
    kind: "spot",
    role: "traded",
    book: "own",
    tick_size: feed.tick_size,
    lot_size: feed.lot_size,
    price_base: feed.price_base,
  };
  if (!feed.caps?.reference) return [own];
  return [
    own,
    {
      inst: 1,
      symbol: `${feed.symbol}-PERP`,
      kind: "perp",
      role: "reference",
      book: "tape",
      of: PRIMARY_INSTRUMENT,
      tick_size: feed.tick_size,
      lot_size: feed.lot_size,
      price_base: feed.price_base,
      ...(feed.ref_base_ticks !== undefined ? { base_ticks: feed.ref_base_ticks } : {}),
    },
  ];
}

/** One instrument of a feed, or null. */
export function instrumentOf(feed: FeedDescription, inst: number = PRIMARY_INSTRUMENT): InstrumentDescription | null {
  return instrumentsOf(feed).find((item) => item.inst === inst) ?? null;
}

/**
 * The description a store of another instrument of the feed works with: the feed with the symbol, units and price
 * base of that instrument, without groups or accounts (they belong to the feed's world, which the store of
 * instrument 0 shows) and without a reference of its own.
 */
export function instrumentFeed(feed: FeedDescription, instrument: InstrumentDescription): FeedDescription {
  if (instrument.inst === PRIMARY_INSTRUMENT) return feed;
  return {
    ...feed,
    symbol: instrument.symbol,
    tick_size: instrument.tick_size,
    lot_size: instrument.lot_size ?? feed.lot_size,
    price_base: instrument.price_base,
    caps: { ...feed.caps, groups: false, order_counts: false, accounts: false, hashes: false, reference: false },
    groups: [],
    ref_base_ticks: undefined,
    instruments: [{ ...instrument, inst: PRIMARY_INSTRUMENT }],
  };
}

/** The spans of `[0, horizonNs)` outside the sessions of a calendar: where the market is closed. */
export function closedGaps(calendar: Calendar | undefined, horizonNs: number): Array<[number, number]> {
  if (!calendar) return [];
  const sessions = [...calendar.sessions].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  let at = 0;
  for (const [open, close] of sessions) {
    if (open > at) out.push([at, Math.min(open, horizonNs)]);
    at = Math.max(at, close);
  }
  if (at < horizonNs) out.push([at, horizonNs]);
  return out.filter(([from, to]) => to > from);
}

/** The phase a calendar implies at `tNs`: closed outside its sessions, auction inside an auction, else continuous. */
export function calendarPhase(calendar: Calendar | undefined, tNs: number): MarketPhase {
  if (!calendar) return "continuous";
  const inside = (spans: Array<[number, number]> | undefined) => spans?.some(([from, to]) => tNs >= from && tNs < to) ?? false;
  if (!inside(calendar.sessions)) return "closed";
  return inside(calendar.auctions) ? "auction" : "continuous";
}

/** What is known of the phase of one instrument. */
export interface PhaseState {
  phase: MarketPhase | (string & {});
  /** Instant the phase began (the stamp of its event), or null when it comes from the calendar. */
  sinceNs: number | null;
  /** Indicative price (ticks from the instrument's `price_base`) and volume (lots) of an auction. */
  indicative?: { p: number; q: number };
  /** Instant the phase is due to end, when known. */
  untilNs?: number;
}

/** Key of an instrument of a feed in the maps of a session. */
export function instrumentKey(feed: number, inst: number): string {
  return `${feed}:${inst}`;
}

/** The phase state an event announces. */
export function phaseOfEvent(event: PhaseEvent): PhaseState {
  const out: PhaseState = { phase: event.phase, sinceNs: typeof event.ts === "number" ? event.ts : null };
  const indicative = event.indicative;
  if (indicative && Number.isFinite(indicative.p) && Number.isFinite(indicative.q)) out.indicative = { p: indicative.p, q: indicative.q };
  if (typeof event.until_ns === "number") out.untilNs = event.until_ns;
  return out;
}
