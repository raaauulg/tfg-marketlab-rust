// The extension seams of protocol draft 7 in the front end: instruments, market phases and calendars.
//
// * `protocol/fixtures/seams/two-instruments-phases.mlrec`, written by the server's tests: one feed with two
//   instruments of their own book, a calendar (open 0–3 s, an opening auction 0–1 s) and the phases auction →
//   continuous → closed. The session keeps one store per instrument, the frames of instrument 1 never touch the
//   store of instrument 0, and the phase follows the events, and the calendar after a jump.
// * The recordings and `hello` messages of draft 6 (`protocol/fixtures/legacy/`) still read: their instruments
//   are derived from the feed and are those the server now declares.

import { describe, expect, it } from "vitest";
import { RecordingReader } from "../recording/reader";
import { bufferSource } from "../recording/bytes";
import { FeedSession } from "../session";
import type { FeedSink, FeedSource, SourceBackfill, SourceCapabilities, SourceStatus } from "../sources";
import { FeedStore } from "../store";
import { calendarPhase, closedGaps, instrumentFeed, instrumentsOf } from "./instruments";
import { decodeMessage, encodeMessage, peekMessage, type EventMessage, type FrameMessage, type HelloMessage } from "./index";

interface FileSystem {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const FIXTURES = new URL("../../../../protocol/fixtures/", import.meta.url).pathname;
const SEAMS = `${FIXTURES}seams/two-instruments-phases.mlrec`;
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
/** `MLF_LEGACY` points the test of earlier recordings at another directory (ending in `/`): a library of one's own. */
const LEGACY = env.MLF_LEGACY ?? `${FIXTURES}legacy/`;
const read = (path: string): Uint8Array => new Uint8Array(fs.readFileSync(path));

/** A source that does nothing: the test hands the messages to the session itself. */
class InertSource implements FeedSource {
  readonly kind = "recording";
  readonly capabilities: SourceCapabilities = { pause: false, step: false, speeds: [1], seek: false, inject: false };
  status: SourceStatus = "playing";
  speed = 1;
  error: string | null = null;
  backfill: SourceBackfill | null = null;
  open(_sink: FeedSink): void {}
  close(): void {}
  play(): void {}
  pause(): void {}
  setSpeed(): void {}
  step(): void {}
}

async function messagesOf(path: string): Promise<{ hello: HelloMessage; messages: Uint8Array[] }> {
  const reader = await RecordingReader.open(bufferSource(read(path)));
  const messages: Uint8Array[] = [];
  for (let i = 0; i < reader.chunks.length; i++) messages.push(...(await reader.chunk(i)));
  return { hello: reader.hello, messages };
}

describe.skipIf(!fs.existsSync(SEAMS))("a recording with two instruments and a change of phase", () => {
  it("keeps one store per instrument and follows the phases", async () => {
    const { hello, messages } = await messagesOf(SEAMS);
    const instruments = instrumentsOf(hello.session.feeds[0]);
    expect(instruments.map((item) => [item.inst, item.symbol, item.kind, item.book])).toEqual([
      [0, "SYNUSD", "spot", "own"],
      [1, "SYNUSD-PERP", "perp", "own"],
    ]);
    const session = new FeedSession(new InertSource(), { depth: false }, { sliceMs: Infinity });
    const phases: Array<[number, number, string]> = [];
    session.onMessage = (message) => {
      if (message.t === "ev" && message.kind === "phase") phases.push([message.ts, (message.inst as number | undefined) ?? 0, String(message.phase)]);
    };
    // the recording's hello first, as a recording source delivers it
    session.message(encodeMessage(hello));
    const inSpot: number[] = [];
    for (const bytes of messages) {
      session.message(bytes);
      const envelope = peekMessage(bytes);
      if (envelope.t === "f" && (envelope.inst ?? 0) === 0) inSpot.push(envelope.q0);
      // after the uncross of the auction: both instruments trade, each in its own store
      if (envelope.t === "f" && envelope.q0 === 10 && envelope.inst === 1) {
        expect(session.phase(0, 0).phase).toBe("continuous");
        expect(session.phase(0, 1).phase).toBe("continuous");
      }
      if (envelope.t === "f" && envelope.q0 === 5 && (envelope.inst ?? 0) === 0) {
        const state = session.phase(0, 0);
        expect(state.phase).toBe("auction");
        expect(state.indicative).toEqual({ p: 1, q: 260 });
        expect(state.untilNs).toBe(1e9);
      }
    }
    const spot = session.store(0)!;
    const perp = session.store(0, 1)!;
    expect(spot).not.toBeNull();
    expect(perp).not.toBeNull();
    expect(perp).not.toBe(spot);
    for (const store of [spot, perp]) {
      expect(store.nextQ).toBe(40);
      expect(store.droppedFrames).toBe(0);
      expect(store.duplicateFrames).toBe(0);
      expect(store.trades.count).toBeGreaterThan(0);
    }
    // each store has the units and the book of its instrument: spot mid 7 → bid 6, perp mid 2 + 29/5 = 7 → bid 6
    expect(perp.feed.symbol).toBe("SYNUSD-PERP");
    expect(perp.feed.price_base).toBe(100_050);
    expect(perp.priceOf(0)).toBeCloseTo(1000.5, 6);
    expect([spot.book.bids.length, spot.book.asks.length, perp.book.bids.length, perp.book.asks.length]).toEqual([5, 5, 5, 5]);
    expect(spot.book.bids.quantityAt(6)).toBe(111);
    expect(perp.book.bids.quantityAt(6)).toBe(116);
    expect(spot.book.bids.quantityAt(7)).toBe(0);
    // the uncross printed at the indicative price of each instrument
    const printed = (store: FeedStore, p: number, q: number): boolean => {
      for (let seq = store.trades.first; seq < store.trades.count; seq++) {
        const i = seq & store.trades.mask;
        if (store.trades.p[i] === p && store.trades.q[i] === q) return true;
      }
      return false;
    };
    expect(printed(spot, 1, 260)).toBe(true);
    expect(printed(perp, 2, 40)).toBe(true);
    expect(printed(spot, 2, 40)).toBe(false);
    expect(inSpot.length).toBe(40);
    const sequence = (inst: number) => phases.filter((phase) => phase[1] === inst).map((phase) => phase[2]).filter((p, i, all) => i === 0 || all[i - 1] !== p);
    expect(sequence(0)).toEqual(["auction", "continuous", "closed"]);
    expect(sequence(1)).toEqual(["auction", "continuous", "closed"]);
    expect(session.phase(0, 0).phase).toBe("closed");
    // after a jump only the calendar speaks, until the next event
    session.discontinuity();
    expect(session.phase(0, 0, 0.5e9).phase).toBe("auction");
    expect(session.phase(0, 0, 2e9).phase).toBe("continuous");
    expect(session.phase(0, 1, 3.5e9).phase).toBe("closed");
  });

  it("derives the closed spans and the phase of a calendar", () => {
    const calendar = { sessions: [[0, 3e9]] as Array<[number, number]>, auctions: [[0, 1e9]] as Array<[number, number]> };
    expect(closedGaps(calendar, 4e9)).toEqual([[3e9, 4e9]]);
    expect(closedGaps({ sessions: [[1e9, 2e9], [3e9, 5e9]] }, 4e9)).toEqual([[0, 1e9], [2e9, 3e9]]);
    expect(closedGaps(undefined, 4e9)).toEqual([]);
    expect(calendarPhase(calendar, 0)).toBe("auction");
    expect(calendarPhase(calendar, 1e9)).toBe("continuous");
    expect(calendarPhase(calendar, 3e9)).toBe("closed");
    expect(calendarPhase(undefined, 3e9)).toBe("continuous");
  });

  it("decodes the frames of another instrument with their `inst`", async () => {
    const { messages } = await messagesOf(SEAMS);
    const frames = messages.map((bytes) => decodeMessage(bytes)).filter((message): message is FrameMessage => message.t === "f");
    expect(frames.filter((frame) => frame.inst === 1).length).toBe(40);
    expect(frames.filter((frame) => frame.inst === undefined).length).toBe(40);
    const events = messages.map((bytes) => decodeMessage(bytes)).filter((message): message is EventMessage => message.t === "ev");
    expect(events.every((event) => event.kind === "phase")).toBe(true);
  });
});

describe.skipIf(!fs.existsSync(LEGACY))("recordings of draft 6", () => {
  const recordings = fs.existsSync(LEGACY) ? fs.readdirSync(LEGACY).filter((name) => name.endsWith(".mlrec")) : [];
  if (fs.existsSync(`${LEGACY}real/real-600s-3s.mlrec`)) recordings.push("real/real-600s-3s.mlrec");
  it.each(recordings)("replays %s into the stores of today", async (name) => {
    const { hello, messages } = await messagesOf(LEGACY + name);
    if (!env.MLF_LEGACY) {
      expect(hello.session.feeds.every((feed) => feed.instruments === undefined)).toBe(true);
      expect(hello.session.spec.model).toBeUndefined();
    }
    const stores = new Map(hello.session.feeds.map((feed) => [feed.feed, new FeedStore(feed, hello.session.quantum_ns, { depth: false })]));
    let frames = 0;
    for (const bytes of messages) {
      const message = decodeMessage(bytes);
      if (message.t !== "f") continue;
      expect(message.inst).toBeUndefined();
      expect(stores.get(message.feed)?.applyFrame(message, 0)).toBe(true);
      frames++;
    }
    expect(frames).toBeGreaterThan(0);
  });

  it.skipIf(Boolean(env.MLF_LEGACY))("derives the instruments the server now declares", () => {
    for (const name of ["hello.msgpack", "hello-twin.msgpack"]) {
      const old = decodeMessage(read(LEGACY + name)) as HelloMessage;
      const now = decodeMessage(read(FIXTURES + name)) as HelloMessage;
      expect(now.session.spec.model).toBe("c99h1");
      for (const feed of now.session.feeds) {
        const before = old.session.feeds.find((candidate) => candidate.feed === feed.feed)!;
        expect(instrumentsOf(before)).toEqual(feed.instruments);
      }
    }
  });

  it.skipIf(Boolean(env.MLF_LEGACY))("gives instrument 0 the description of the feed itself", () => {
    const now = decodeMessage(read(FIXTURES + "hello.msgpack")) as HelloMessage;
    const feed = now.session.feeds[0];
    expect(instrumentFeed(feed, instrumentsOf(feed)[0])).toBe(feed);
  });
});
