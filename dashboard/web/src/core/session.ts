// A feed session: one source, the decoder and one store per feed.
//
// Messages are applied as they arrive while they are cheap. When many arrive at once (history on connection,
// a jump in a recording, a frame of hundreds of quanta) they are queued and applied in slices, so the main
// thread is never held for more than a few milliseconds at a stretch and the interface keeps painting.
//
// End-to-end lag. A paced live session stamps every frame with the wall-clock instant its end was due
// (`due_ms`, protocol §2.2). The session keeps the stamp of the last frame applied to its store, and
// `endToEndLagMs()`, called when the page paints, gives «now − due»: how late what is on screen is, transport,
// decoding, the queue and the wait for the paint included. Server and browser read the same clock only when
// they run on the same machine; a frame decoded before it was due (beyond a small tolerance) says the clocks
// differ, and the figure is then reported as not measurable. (A browser clock ahead of the server's cannot be
// told from a real lag this way: the figure then reads high.)

import {
  calendarPhase,
  decodeMessage,
  instrumentFeed,
  instrumentKey,
  instrumentOf,
  instrumentsOf,
  phaseOfEvent,
  type FeedDescription,
  type HelloMessage,
  type PhaseEvent,
  type PhaseState,
  type ServerMessage,
} from "./protocol";
import type { FeedSink, FeedSource, SourceStatus } from "./sources";
import { FeedStore, type FeedStoreOptions } from "./store";

/** Cost of one incoming message, for the benchmark mode and the status readout. */
export interface MessageSample {
  bytes: number;
  quanta: number;
  decodeMs: number;
  applyMs: number;
}

export interface SessionTotals {
  messages: number;
  frames: number;
  quanta: number;
  bytes: number;
  decodeMs: number;
  applyMs: number;
  /** Messages that could not be decoded. */
  errors: number;
  /** Times the session had to put messages aside and come back to them. */
  slices: number;
  /** Longest stretch of main-thread time spent on messages without yielding, in ms. */
  longestSliceMs: number;
}

export interface SessionOptions {
  /**
   * Longest stretch of main-thread time spent applying messages before yielding, in ms. `Infinity` applies
   * every message as it arrives (the benchmark does that, to time each one).
   */
  sliceMs: number;
  /** Clock, in ms. */
  now: () => number;
  /** Wall clock, in ms since the Unix epoch (the clock of `due_ms`). */
  wallNow: () => number;
  /** Runs a function in a later task of the event loop. */
  defer: (run: () => void) => void;
  /** Runs a function when the current task is over. */
  afterTask: (run: () => void) => void;
}

/** Quanta of a long frame applied between two looks at the clock. */
const QUANTA_PER_CHECK = 8;
/** A frame that arrives more than this before it was due says that server and browser clocks differ, in ms. */
const CLOCK_TOLERANCE_MS = 250;
/** Frames that must arrive in time again before a lag that was not measurable is reported again. */
const CLOCK_RECOVERY_FRAMES = 50;

/** The end-to-end lag of what is on screen (see the top of the file). */
export type EndToEndLag =
  | { kind: "ms"; ms: number }
  /** The server and the browser do not share a clock. */
  | { kind: "unmeasurable" }
  /** Nothing paced is on screen (paused, stepped, a recording, the warm-up, a source without stamps). */
  | { kind: "none" };

function defaultDefer(): (run: () => void) => void {
  // A message channel posts a task without the 4 ms clamp of nested timers; outside a page a timer is fine.
  if (typeof window === "undefined" || typeof MessageChannel === "undefined") return (run) => void setTimeout(run, 0);
  const channel = new MessageChannel();
  const pending: Array<() => void> = [];
  channel.port1.onmessage = () => pending.shift()?.();
  return (run) => {
    pending.push(run);
    channel.port2.postMessage(0);
  };
}

/** What identifies a feed for the store that holds it: with other units or groups it is another feed. */
function feedSignature(feed: FeedDescription): string {
  return JSON.stringify([feed.feed, feed.source, feed.symbol, feed.tick_size, feed.lot_size, feed.price_base, feed.groups ?? []]);
}

export class FeedSession implements FeedSink {
  readonly source: FeedSource;
  hello: HelloMessage | null = null;
  /** The store of instrument 0 of every feed (the feed's own book): what the panels show. */
  readonly stores = new Map<number, FeedStore>();
  /**
   * Stores of the other instruments with a book of their own (draft 7), by `instrumentKey(feed, inst)`. Their frames
   * name the instrument (`inst`) and never reach the store of instrument 0.
   */
  readonly instrumentStores = new Map<string, FeedStore>();
  /**
   * The phases each instrument announced (`ev` `phase`) since the session started or jumped, by `instrumentKey`, in
   * the order of their stamps and without repetitions; see `phase`.
   */
  private readonly phases = new Map<string, PhaseState[]>();
  readonly totals: SessionTotals = {
    messages: 0,
    frames: 0,
    quanta: 0,
    bytes: 0,
    decodeMs: 0,
    applyMs: 0,
    errors: 0,
    slices: 0,
    longestSliceMs: 0,
  };
  /** The last message that could not be decoded, as text. */
  lastError: string | null = null;
  /** Called after every frame with what it cost. */
  onSample: ((sample: MessageSample) => void) | null = null;
  /** Called when the session description, the status of the source or the stores change. */
  onChange: (() => void) | null = null;
  /** Called with the messages that are not frames (events, acknowledgements), in order with the frames. */
  onMessage: ((message: ServerMessage) => void) | null = null;
  /** Called while a backlog is being worked through, after every slice, and once more when it is done. */
  onProgress: (() => void) | null = null;
  /** Called after the source jumped and the stores were emptied. */
  onDiscontinuity: (() => void) | null = null;
  /**
   * Called with every message as it arrives, before it is decoded (a recorder taps the stream here). The
   * buffer belongs to the session: copy what has to be kept.
   */
  onBytes: ((bytes: Uint8Array) => void) | null = null;

  private readonly storeOptions: Partial<FeedStoreOptions>;
  private readonly options: SessionOptions;
  private readonly sample: MessageSample = { bytes: 0, quanta: 0, decodeMs: 0, applyMs: 0 };
  /** Messages waiting to be applied, from `head` on. */
  private queue: Uint8Array[] = [];
  private head = 0;
  /** Largest backlog since the queue was last empty, to report progress. */
  private backlogPeak = 0;
  /** The store whose frame is half applied, and what that frame has cost so far. */
  private inProgress: FeedStore | null = null;
  private drainScheduled = false;
  /** When the current task started applying messages; -1 between tasks. */
  private taskStart = -1;
  private closed = false;
  /** `due_ms` of the frame being applied, and of the last frame applied (null: it had none). */
  private dueInProgress: number | null = null;
  private shownDueMs: number | null = null;
  /** Frames in a row that arrived in time since one arrived too early for the clocks to agree. */
  private framesInTime = CLOCK_RECOVERY_FRAMES;
  /**
   * Feeds whose world the server replaced (`swap` event, §2.3), until the `hello` that follows it: what becomes
   * of their history depends on the `since_q` that `hello` gives (see `describe`).
   */
  private swapped: Set<number> | null = null;
  /** Feeds that take no frame but a key frame: the next frame of a swapped feed is the new world's key frame. */
  private readonly awaitingKey = new Set<number>();

  constructor(source: FeedSource, storeOptions: Partial<FeedStoreOptions> = {}, options: Partial<SessionOptions> = {}) {
    this.source = source;
    this.storeOptions = storeOptions;
    this.options = {
      sliceMs: options.sliceMs ?? 8,
      now: options.now ?? (() => performance.now()),
      wallNow: options.wallNow ?? (() => Date.now()),
      defer: options.defer ?? defaultDefer(),
      afterTask: options.afterTask ?? ((run) => queueMicrotask(run)),
    };
  }

  open(): void {
    this.closed = false;
    this.source.open(this);
  }

  close(): void {
    this.closed = true;
    this.source.close();
    this.queue = [];
    this.head = 0;
    this.inProgress = null;
  }

  get sourceStatus(): SourceStatus {
    return this.source.status;
  }

  /**
   * How late what is on screen is, «now − due» for the last frame applied, in ms (call it when painting). See
   * the top of the file.
   */
  endToEndLag(wallNowMs: number = this.options.wallNow()): EndToEndLag {
    if (this.shownDueMs === null || this.source.status !== "playing") return { kind: "none" };
    if (this.framesInTime < CLOCK_RECOVERY_FRAMES) return { kind: "unmeasurable" };
    return { kind: "ms", ms: Math.max(0, wallNowMs - this.shownDueMs) };
  }

  /** The figure of `endToEndLag` in ms, or null when there is none to show. */
  endToEndLagMs(wallNowMs?: number): number | null {
    const lag = this.endToEndLag(wallNowMs);
    return lag.kind === "ms" ? lag.ms : null;
  }

  /** The store of a feed (its instrument 0, or `inst`); the first feed of the session by default. */
  store(feed?: number, inst = 0): FeedStore | null {
    if (inst !== 0) return this.instrumentStores.get(instrumentKey(feed ?? 0, inst)) ?? null;
    if (feed !== undefined) return this.stores.get(feed) ?? null;
    for (const store of this.stores.values()) return store;
    return null;
  }

  /**
   * The phase of the market of an instrument at `tNs` (the time of its store by default): the phase in force at
   * that instant, the last `phase` event of the instrument stamped at or before it since the session started or
   * jumped, and otherwise what its calendar implies (closed outside its sessions, an auction inside one), or
   * continuous trading. An event stamped after the instant shown (the phase the server repeats, stamped now, before
   * the history) does not hold before its stamp. `sinceNs` is the stamp of the first of the events in a row that
   * announce the same phase (an auction announced again with new indicative figures has not begun again).
   */
  phase(feed = 0, inst = 0, tNs?: number): PhaseState {
    const at = tNs ?? this.store(feed, inst)?.timeNs ?? 0;
    const announced = this.phases.get(instrumentKey(feed, inst));
    if (announced) {
      let i = announced.length - 1;
      while (i >= 0 && (announced[i].sinceNs ?? 0) > at) i--;
      if (i >= 0) {
        let first = i;
        while (first > 0 && announced[first - 1].phase === announced[i].phase) first--;
        return first === i ? announced[i] : { ...announced[i], sinceNs: announced[first].sinceNs };
      }
    }
    const description = this.hello?.session.feeds.find((item) => item.feed === feed);
    const calendar = description ? instrumentOf(description, inst)?.calendar : undefined;
    return { phase: calendarPhase(calendar, at), sinceNs: null };
  }

  /** Messages received and not applied yet. */
  get pending(): number {
    return this.queue.length - this.head + (this.inProgress ? 1 : 0);
  }

  /**
   * Progress of the history being filled in, from 0 to 1, or null when the session is up to date. It follows
   * the span the source announced (`backfill`) when there is one, and the backlog of messages otherwise.
   */
  get backfillFraction(): number | null {
    const span = this.source.backfill;
    if (span && span.toQ > span.fromQ) {
      const store = this.store();
      const at = store && store.nextQ >= 0 ? store.nextQ : span.fromQ;
      return Math.min(1, Math.max(0, (at - span.fromQ) / (span.toQ - span.fromQ)));
    }
    const pending = this.pending;
    if (pending === 0 || this.backlogPeak === 0) return null;
    return Math.min(1, Math.max(0, 1 - pending / this.backlogPeak));
  }

  message(bytes: Uint8Array): void {
    if (this.closed) return;
    this.onBytes?.(bytes);
    const { now, sliceMs } = this.options;
    if (this.pending > 0) {
      this.enqueue(bytes);
      return;
    }
    if (sliceMs === Infinity) {
      this.process(bytes, Infinity);
      return;
    }
    const t = now();
    if (this.taskStart < 0) {
      this.taskStart = t;
      this.options.afterTask(() => {
        this.taskStart = -1;
      });
    }
    // This task has already spent its share on messages: the rest waits for the next one.
    if (t - this.taskStart >= sliceMs) {
      this.enqueue(bytes);
      return;
    }
    this.process(bytes, this.taskStart + sliceMs);
    if (this.inProgress) this.scheduleDrain();
    this.noteSlice(now() - this.taskStart);
  }

  status(_status: SourceStatus): void {
    this.onChange?.();
  }

  discontinuity(): void {
    this.queue = [];
    this.head = 0;
    this.backlogPeak = 0;
    this.inProgress = null;
    this.shownDueMs = null;
    for (const store of this.stores.values()) store.restart();
    for (const store of this.instrumentStores.values()) store.restart();
    // What was announced before the jump may not hold after it: the calendar speaks until an event does.
    this.phases.clear();
    this.onDiscontinuity?.();
    this.onChange?.();
  }

  private enqueue(bytes: Uint8Array): void {
    this.queue.push(bytes);
    const backlog = this.queue.length - this.head;
    if (backlog > this.backlogPeak) this.backlogPeak = backlog;
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    this.options.defer(this.drain);
  }

  private readonly drain = (): void => {
    this.drainScheduled = false;
    if (this.closed) return;
    const { now, sliceMs } = this.options;
    const start = now();
    const deadline = start + sliceMs;
    for (;;) {
      if (this.inProgress) this.advance(deadline);
      else if (this.head < this.queue.length) {
        const bytes = this.queue[this.head];
        // Let go of the buffer as soon as it is taken.
        this.queue[this.head++] = EMPTY;
        if (this.head === this.queue.length) {
          this.queue = [];
          this.head = 0;
        }
        this.process(bytes, deadline);
      } else break;
      if (now() >= deadline) break;
    }
    this.totals.slices++;
    this.noteSlice(now() - start);
    if (this.pending > 0) this.scheduleDrain();
    else this.backlogPeak = 0;
    this.onProgress?.();
  };

  private noteSlice(ms: number): void {
    if (ms > this.totals.longestSliceMs) this.totals.longestSliceMs = ms;
  }

  /** Decodes one message and applies it, leaving a long frame half applied when `deadline` passes. */
  private process(bytes: Uint8Array, deadline: number): void {
    const now = this.options.now;
    const totals = this.totals;
    const t0 = now();
    let message: ServerMessage;
    try {
      message = decodeMessage(bytes);
    } catch (error) {
      totals.errors++;
      this.lastError = error instanceof Error ? error.message : String(error);
      return;
    }
    const t1 = now();
    totals.messages++;
    totals.bytes += bytes.byteLength;
    totals.decodeMs += t1 - t0;
    if (message.t === "f") {
      const inst = message.inst ?? 0;
      if (inst === 0 && this.awaitingKey.has(message.feed)) {
        if (message.book?.key !== true) return;
        this.awaitingKey.delete(message.feed);
      }
      const store = inst === 0 ? this.stores.get(message.feed) : this.instrumentStores.get(instrumentKey(message.feed, inst));
      if (!store || !store.beginFrame(message)) return;
      const sample = this.sample;
      sample.bytes = bytes.byteLength;
      sample.quanta = message.n;
      sample.decodeMs = t1 - t0;
      sample.applyMs = 0;
      totals.frames++;
      totals.quanta += message.n;
      const due = typeof message.due_ms === "number" && Number.isFinite(message.due_ms) ? message.due_ms : null;
      if (due !== null) {
        // Taken before it was due: the two clocks differ.
        if (this.options.wallNow() - due < -CLOCK_TOLERANCE_MS) this.framesInTime = 0;
        else if (this.framesInTime < CLOCK_RECOVERY_FRAMES) this.framesInTime++;
      }
      this.dueInProgress = due;
      this.inProgress = store;
      this.advance(deadline, t1);
      return;
    }
    if (message.t === "hello") {
      this.describe(message);
      return;
    }
    if (message.t === "ev" && message.kind === "swap") this.swap(message.feed);
    if (message.t === "ev" && message.kind === "phase") this.notePhase(message as PhaseEvent);
    this.onMessage?.(message);
  }

  /** Applies quanta of the frame in progress until it is finished or `deadline` passes. */
  private advance(deadline: number, startedAt: number = this.options.now()): void {
    const store = this.inProgress;
    if (!store) return;
    const now = this.options.now;
    let t = startedAt;
    let done = false;
    while (!done) {
      done = store.advanceFrame(deadline === Infinity ? Infinity : QUANTA_PER_CHECK, t);
      const after = now();
      this.sample.applyMs += after - t;
      this.totals.applyMs += after - t;
      t = after;
      if (!done && t >= deadline) return;
    }
    this.inProgress = null;
    this.shownDueMs = this.dueInProgress;
    this.onSample?.(this.sample);
  }

  /**
   * Keeps a `phase` event in the history of its instrument, in the order of the stamps. The server repeats the
   * phase in force after every `hello`, at the start of every chunk and after a jump (protocol §2.5): an event that
   * says what the one before it already says (same phase, indicative figures and end) adds nothing and is not kept,
   * whichever of the two came first.
   */
  private notePhase(event: PhaseEvent): void {
    const feed = typeof event.feed === "number" ? event.feed : 0;
    const inst = typeof event.inst === "number" ? event.inst : 0;
    if (typeof event.phase !== "string") return;
    const state = phaseOfEvent(event);
    const key = instrumentKey(feed, inst);
    const list = this.phases.get(key) ?? [];
    const ts = state.sinceNs ?? 0;
    let at = list.length;
    while (at > 0 && (list[at - 1].sinceNs ?? 0) > ts) at--;
    const before = list[at - 1];
    if (before && samePhase(before, state)) return;
    list.splice(at, 0, state);
    const after = list[at + 1];
    if (after && samePhase(state, after)) list.splice(at + 1, 1);
    if (list.length > MAX_PHASES) list.splice(0, list.length - MAX_PHASES);
    this.phases.set(key, list);
    this.onChange?.();
  }

  /**
   * The world of a feed (every feed when the event names none) was replaced. Until the key frame of the new world
   * the feed takes no frame; the `hello` that follows says whether the history the store holds is still that of
   * the feed (see `describe`).
   */
  private swap(feed: unknown): void {
    const feeds = typeof feed === "number" ? [feed] : [...this.stores.keys()];
    this.swapped ??= new Set();
    for (const id of feeds) {
      this.swapped.add(id);
      this.awaitingKey.add(id);
    }
    this.shownDueMs = null;
    this.onChange?.();
  }

  /**
   * Takes a session description. A feed that was already there with the same units and groups keeps its
   * store and its history (the server says hello again on every connection); any other feed gets a new store.
   * A feed whose world was swapped keeps its history only when its `since_q` (§3.1) did not move: the world was
   * rebuilt with the same market up to the swap (a seat, a shock). When it moved, the history is of another world:
   * after a `respec` with the twin, the world replaced is B, so the store of feed 0 becomes that of feed 1 and
   * feed 0 starts afresh; otherwise the store is emptied and starts again at the key frame.
   */
  private describe(hello: HelloMessage): void {
    const previous = this.hello;
    const sameSession =
      previous !== null &&
      previous.session.id === hello.session.id &&
      previous.session.quantum_ns === hello.session.quantum_ns;
    const swapped = this.swapped;
    this.swapped = null;
    const sinceOf = (message: HelloMessage | null, id: number): number | undefined => {
      const value = message?.session.feeds.find((feed) => feed.feed === id)?.since_q;
      return typeof value === "number" ? value : undefined;
    };
    const moved = (id: number): boolean => {
      const before = sinceOf(previous, id);
      const now = sinceOf(hello, id);
      return before === undefined || now === undefined || before !== now;
    };
    const kept = new Map<number, FeedStore>();
    // A `respec` with the twin: B (feed 1) is the world feed 0 was, from the same quantum as the new A.
    const toTwin =
      sameSession && swapped?.has(0) === true && moved(0) && sinceOf(hello, 0) !== undefined && sinceOf(hello, 1) === sinceOf(hello, 0) ? this.stores.get(0) : undefined;
    for (const feed of hello.session.feeds) {
      if (toTwin && feed.feed === 1 && feedSignature({ ...toTwin.feed, feed: 1 }) === feedSignature(feed)) {
        toTwin.describe(feed);
        this.awaitingKey.add(1);
        kept.set(1, toTwin);
        continue;
      }
      const existing = sameSession && !(toTwin && feed.feed === 0) ? this.stores.get(feed.feed) : undefined;
      if (existing && existing !== toTwin && feedSignature(existing.feed) === feedSignature(feed)) {
        existing.describe(feed);
        // Anything applied between the swap and this description still belongs to the old world.
        if (swapped?.has(feed.feed) && moved(feed.feed)) existing.restart();
        kept.set(feed.feed, existing);
      } else {
        kept.set(feed.feed, new FeedStore(feed, hello.session.quantum_ns, this.storeOptions));
      }
    }
    this.stores.clear();
    for (const [feed, store] of kept) this.stores.set(feed, store);
    this.describeInstruments(hello, sameSession);
    if (!sameSession) this.phases.clear();
    this.hello = hello;
    this.onChange?.();
  }

  /**
   * The stores of the instruments other than 0 that have a book of their own (draft 7). One that was there with
   * the same units keeps its history, as a feed does; the others start empty.
   */
  private describeInstruments(hello: HelloMessage, sameSession: boolean): void {
    const kept = new Map<string, FeedStore>();
    for (const feed of hello.session.feeds) {
      for (const instrument of instrumentsOf(feed)) {
        if (instrument.inst === 0 || instrument.book !== "own") continue;
        const key = instrumentKey(feed.feed, instrument.inst);
        const description = instrumentFeed(feed, instrument);
        const existing = sameSession ? this.instrumentStores.get(key) : undefined;
        if (existing && feedSignature(existing.feed) === feedSignature(description)) {
          existing.describe(description);
          kept.set(key, existing);
        } else kept.set(key, new FeedStore(description, hello.session.quantum_ns, this.storeOptions));
      }
    }
    this.instrumentStores.clear();
    for (const [key, store] of kept) this.instrumentStores.set(key, store);
  }
}

const EMPTY = new Uint8Array(0);

/** Phase events kept per instrument (an auction may announce new indicative figures often). */
const MAX_PHASES = 4096;

/** Whether two phase states say the same thing (their stamps aside). */
function samePhase(a: PhaseState, b: PhaseState): boolean {
  return a.phase === b.phase && a.untilNs === b.untilNs && a.indicative?.p === b.indicative?.p && a.indicative?.q === b.indicative?.q;
}
