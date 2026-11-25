// Application state that React renders from: the active session, its source, the transport and what the
// session has said (events, acknowledgements, verification), and the recorder of the session.

import { create } from "zustand";
import { useMarks } from "../core/marks";
import { closedGaps, instrumentOf, type AckMessage, type EventMessage, type HelloMessage, type ServerMessage } from "../core/protocol";
import { RecordingWriter } from "../core/recording/writer";
import { FeedSession } from "../core/session";
import type { FeedSource, SourceCapabilities, SourceStatus } from "../core/sources";
import type { FeedStore, FeedStoreOptions } from "../core/store";
import { releaseInstant } from "../panels/shared/instant";
import { nextSpeed } from "./speeds";

/** Events kept for the status readouts. */
const MAX_EVENTS = 50;

export interface RecorderState {
  /** Wall time the recording started, in ms (`Date.now()`). */
  startedAt: number;
}

interface AppState {
  session: FeedSession | null;
  /** Store of the feed on screen; null until the source has said hello. */
  store: FeedStore | null;
  hello: HelloMessage | null;
  /** Kind of the source (`synthetic`, `recording`, `live`). */
  kind: string;
  status: SourceStatus;
  speed: number;
  capabilities: SourceCapabilities;
  error: string | null;
  /** The latest session events (`ev`), oldest first. */
  events: readonly EventMessage[];
  lastAck: AckMessage | null;
  /** The `verify` event of the session, when it has finished against a reference. */
  verify: EventMessage | null;
  recorder: RecorderState | null;
  /** Starts a session on a source, replacing the current one. */
  start(source: FeedSource, storeOptions?: Partial<FeedStoreOptions>): FeedSession;
  play(): void;
  pause(): void;
  togglePause(): void;
  setSpeed(x: number): void;
  /** Next (+1) or previous (−1) pacing factor the source offers. */
  shiftSpeed(direction: 1 | -1): void;
  /** Advances a paused session by `quanta`; pauses a running one instead. */
  step(quanta?: number): void;
  seek(tNs: number): void;
  startRecording(): void;
  /** Stops the recorder and returns the recording (null when nothing was recorded). */
  stopRecording(): Promise<Uint8Array | null>;
}

/** History delivered at once before the instant of a jump: the longest default window of the charts. */
const SEEK_PREROLL_NS = 180e9;

const NO_CAPABILITIES: SourceCapabilities = { pause: false, step: false, speeds: [1], seek: false, inject: false };

let writer: RecordingWriter | null = null;

/** Marks the session itself knows about: its warm-up. */
function markWarmup(hello: HelloMessage): void {
  const marks = useMarks.getState();
  marks.clear((mark) => mark.kind === "warmup");
  const warmup = hello.session.warmup_ns;
  if (warmup > 0) marks.add({ id: "warmup", kind: "warmup", tsNs: 0, endNs: warmup, labelKey: "mark.warmup" });
}

/**
 * The spans the trading calendar of each feed keeps closed (protocol draft 7), shaded on every time chart. A
 * market without a calendar (the reference model trades without interruption) has none.
 */
function markCalendar(hello: HelloMessage): void {
  const marks = useMarks.getState();
  marks.clear((mark) => mark.kind === "closed");
  for (const feed of hello.session.feeds) {
    const gaps = closedGaps(instrumentOf(feed, 0)?.calendar, hello.session.horizon_ns);
    gaps.forEach(([from, to], i) => marks.add({ id: `closed-${feed.feed}-${i}`, kind: "closed", feed: feed.feed, tsNs: from, endNs: to, labelKey: "mark.closed" }));
  }
}

/**
 * An applied injection is drawn as a flag on every time chart, at the instant of the event (the boundary it
 * was applied at). The action is read from `action` (or `record`); an event with `ok: false` or
 * `outcome: "rejected"` was not applied and leaves no mark.
 */
function markAction(event: EventMessage): void {
  const action = (event.action ?? event.record ?? {}) as Record<string, unknown>;
  const kind = typeof action.kind === "string" ? action.kind : "other";
  if (event.ok === false || event.outcome === "rejected") return;
  const at = typeof event.ts === "number" ? event.ts : 0;
  const id = typeof event.seq === "number" ? `action-${event.seq}` : `action-${at}-${kind}`;
  useMarks.getState().add({ id, kind: "injection", tsNs: at, labelKey: `action.${kind}` });
}

export const useApp = create<AppState>((set, get) => ({
  session: null,
  store: null,
  hello: null,
  kind: "synthetic",
  status: "idle",
  speed: 1,
  capabilities: NO_CAPABILITIES,
  error: null,
  events: [],
  lastAck: null,
  verify: null,
  recorder: null,

  start(source, storeOptions) {
    get().session?.close();
    writer = null;
    useMarks.getState().clear((mark) => mark.kind === "warmup" || mark.kind === "closed" || mark.kind === "injection");
    const session = new FeedSession(source, storeOptions);
    // An instant fixed belongs to the session it was fixed in, and to what the stores held: a new session or a
    // jump (a seek in a recording, which empties the stores) lets it go.
    releaseInstant();
    session.onDiscontinuity = releaseInstant;
    let lastHello: HelloMessage | null = null;
    session.onChange = () => {
      if (session.hello && session.hello !== lastHello) {
        lastHello = session.hello;
        markWarmup(session.hello);
        markCalendar(session.hello);
      }
      set({
        store: session.store(),
        hello: session.hello,
        status: source.status,
        speed: source.speed,
        capabilities: source.capabilities,
        error: source.error,
      });
    };
    session.onMessage = (message: ServerMessage) => {
      if (message.t === "ack") set({ lastAck: message });
      else if (message.t === "ev") {
        if (message.kind === "action") markAction(message);
        const events = [...get().events, message].slice(-MAX_EVENTS);
        set(message.kind === "verify" ? { events, verify: message } : { events });
      }
    };
    session.onBytes = (bytes) => {
      if (!writer) return;
      try {
        writer.add(bytes);
      } catch {
        // A message the recorder cannot place is left out of the recording; the session reports it.
      }
    };
    set({
      session,
      store: null,
      hello: null,
      kind: source.kind,
      status: source.status,
      speed: source.speed,
      capabilities: source.capabilities,
      error: null,
      events: [],
      lastAck: null,
      verify: null,
      recorder: null,
    });
    session.open();
    return session;
  },

  play() {
    get().session?.source.play();
  },

  pause() {
    get().session?.source.pause();
  },

  togglePause() {
    const { status, capabilities } = get();
    if (!capabilities.pause) return;
    if (status === "playing") get().pause();
    else if (status === "paused" || status === "finished") get().play();
  },

  setSpeed(x) {
    const source = get().session?.source;
    if (!source) return;
    source.setSpeed(x);
    set({ speed: source.speed });
  },

  shiftSpeed(direction) {
    const { capabilities, speed } = get();
    const next = nextSpeed(capabilities.speeds, speed, direction);
    if (next !== speed) get().setSpeed(next);
  },

  step(quanta = 1) {
    const { session, status, capabilities } = get();
    if (!session || !capabilities.step) return;
    if (status === "playing") {
      session.source.pause();
      return;
    }
    session.source.step(quanta);
  },

  seek(tNs) {
    const source = get().session?.source;
    // The charts show minutes before the playhead: after a jump that history is filled at once.
    if (source?.capabilities.seek && source.seek) source.seek(tNs, SEEK_PREROLL_NS);
  },

  startRecording() {
    const { session } = get();
    if (!session?.hello || writer) return;
    writer = new RecordingWriter(session.hello);
    set({ recorder: { startedAt: Date.now() } });
  },

  async stopRecording() {
    const current = writer;
    writer = null;
    set({ recorder: null });
    if (!current || current.messages === 0) return null;
    return current.finish();
  },
}));

/** Messages the recorder holds so far (read a few times per second by the top bar). */
export function recordedMessages(): number {
  return writer?.messages ?? 0;
}
