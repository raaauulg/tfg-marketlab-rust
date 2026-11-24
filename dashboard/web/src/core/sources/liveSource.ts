// A live session of the server as a feed source: a WebSocket to `/ws/sessions/{id}` (see
// `protocol/mlf1.md`, §2, §3 and §5).
//
// Binary frames from the server are `mlf/1` messages and go to the sink untouched, after a look at their
// envelope. Control messages go out as JSON text frames with an `id`, and every one waits for its `ack`.
//
// What the protocol leaves open is settled here:
//   - continuity is checked per feed: a frame is taken when it is a key frame, or when it starts at or before
//     the end of what was received and goes past it (`q0 <= end < q0 + n`). A frame that only repeats quanta
//     already received is dropped quietly. Any other frame is dropped and a key frame is asked for, once until
//     one arrives;
//   - a key frame is asked for with `subscribe`, naming every feed of the latest `hello` and `from_q` equal to
//     the smallest end received among them (subscribing to fewer feeds would drop the others);
//   - the first connection asks for `historyS` simulated seconds of history (`?history_s=`; the server's own
//     default without it). A reconnection asks for the stream from the smallest end received (`?from_q=`):
//     the server starts at the key frame of the recorded chunk that holds it, so the client gets a few
//     seconds again (the store skips them) instead of the whole history;
//   - the state of the session comes from `ev` messages of kind `status`, in a field `state` (`status` is
//     taken as well): `warming` (with `progress`), `running`, `paused`, `finished` or `materialising` (with
//     `progress`, 0 to 1). The server adds the pacing factor (`speed`), which becomes the source's speed, and
//     sends the current status right after every `hello`;
//   - an `ack` that arrives as a JSON text frame instead of MessagePack is accepted too;
//   - a key frame that leaves a gap after what was received (the server dropped frames for a client that fell
//     behind) is not taken at once: the source asks for the stream from its last quantum (`subscribe`), and
//     the server resends it from the recorded chunk that holds that quantum, so the store keeps its history.
//     Only if a key frame with a gap comes again from the same point is it taken, and the store starts over;
//   - events are not repeated: after a reconnection or a `subscribe`, an event stamped before the last event
//     received, or at the same instant and identical to one received then, is dropped (the server already
//     leaves out the events of the history older than `from_q`; at the boundary itself it cannot tell);
//   - a connection refused at the handshake (it never opened) asks `GET /api/sessions` whether the session
//     still exists. If the server answers that it does not, the source stops in `error` with `gone` set
//     instead of trying again forever; if the server does not answer, it keeps trying;
//   - a comparison session (protocol §6, `hello.session.compare`) can jump: `seek` sends the op `seek`, and the
//     event `jump` that follows says that the key frames after it do not continue what was received. The source
//     forgets the end of every feed and the events it has seen (the stream starts again at the target, earlier or
//     later), and tells the sink (`discontinuity`), which empties its stores before the key frames are applied;
//   - a control message that may rebuild the world (`respec`, `inject`: the server answers it at the swap, §3.1)
//     waits for its `ack` as long as the rebuild goes on: when `ackTimeoutMs` runs out and `status`
//     `materialising` came meanwhile, the wait starts again, up to `rebuildTimeoutMs` in all. Without progress,
//     or past that, it resolves with `reason: "timeout"` (which does not say the server refused it);
//   - with `?e2e=1` in the address of the page, the source and its sink are put on `window.__mlLive` for the
//     end-to-end tests (`web/e2e/live/`), which read the book the page rebuilt.

import {
  decodeMessage,
  peekMessage,
  type AckMessage,
  type EventMessage,
  type HelloMessage,
} from "../protocol";
import type { FeedSink, FeedSource, SourceBackfill, SourceCapabilities, SourceStatus } from "./types";

/** The part of the browser's `WebSocket` this source uses; a test passes a double. */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface Timers {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface LiveSourceOptions {
  /** Origin of the server (`http://127.0.0.1:8501`); the page's own by default. */
  baseUrl?: string;
  socket: WebSocketFactory;
  timers: Timers;
  /** Wait before the first reconnection, growth factor and longest wait, in ms. */
  reconnect: { initialMs: number; factor: number; maxMs: number };
  /** How long a control message waits for its `ack`, in ms. */
  ackTimeoutMs: number;
  /** How long a message that rebuilds the world waits for its `ack` while the rebuild reports progress, in ms. */
  rebuildTimeoutMs: number;
  /** Simulated seconds of history asked for on the first connection; the server's default when absent. */
  historyS?: number;
  /** `fetch`, to ask the server whether the session still exists after a refused connection. */
  fetch?: (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
}

/** Pacing factors offered for a live session; 0 asks for "as fast as possible". */
export const LIVE_SPEEDS: readonly number[] = [1, 2, 5, 10, 20, 0];

const OPEN = 1;

/** Control messages the server may answer only once a rebuild is swapped in (protocol §3, §3.1). */
const REBUILDING_OPS = new Set(["respec", "inject"]);

type ControlFields = Record<string, unknown>;

interface PendingAck {
  resolve(ack: AckMessage): void;
  timer: unknown;
}

/** WebSocket URL of a live session. */
export function liveSessionUrl(sessionId: string, baseUrl?: string, query: { fromQ?: number; historyS?: number } = {}): string {
  const base = baseUrl ?? (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8501");
  const url = new URL(`/ws/sessions/${encodeURIComponent(sessionId)}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (query.fromQ !== undefined) url.searchParams.set("from_q", String(Math.max(0, Math.floor(query.fromQ))));
  else if (query.historyS !== undefined) url.searchParams.set("history_s", String(Math.max(0, Math.floor(query.historyS))));
  return url.href;
}

/** Whether the page runs under the end-to-end tests (`?e2e=1`). */
function underTest(): boolean {
  try {
    return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("e2e") === "1";
  } catch {
    return false;
  }
}

const LATIN1 = new TextDecoder("latin1");

/** The bytes of a message as text, one character per byte, to compare messages. */
function latin1(bytes: Uint8Array): string {
  return LATIN1.decode(bytes);
}

function asBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export class LiveSource implements FeedSource {
  readonly kind = "live";
  readonly sessionId: string;
  capabilities: SourceCapabilities = { pause: false, step: false, speeds: [1], seek: false, inject: false };
  status: SourceStatus = "idle";
  speed = 1;
  error: string | null = null;
  backfill: SourceBackfill | null = null;
  /** The latest session description. */
  hello: HelloMessage | null = null;
  /** Progress of a materialisation under way (0 to 1), from the `status` events; null when there is none. */
  materialising: number | null = null;
  /** Progress of the warm-up (0 to 1) while the session warms up; null otherwise. */
  warming: number | null = null;
  /** The `verify` event of the session, once it reached its horizon. */
  verify: EventMessage | null = null;
  /** Reconnections since the last good one. */
  attempts = 0;
  /** Frames dropped because they did not continue the stream, and key frames asked for. */
  droppedFrames = 0;
  keyRequests = 0;
  /** Events dropped because they repeated what was received before a reconnection or a `subscribe`. */
  repeatedEvents = 0;
  /** The server says the session does not exist (any more): the source stopped trying. */
  gone = false;
  /** Jumps of a comparison session received (`jump` events, §6.2). */
  jumps = 0;

  private readonly options: LiveSourceOptions;
  private sink: FeedSink | null = null;
  private socket: WebSocketLike | null = null;
  private reconnectTimer: unknown = null;
  private closed = true;
  private nextId = 1;
  private readonly pending = new Map<number, PendingAck>();
  /** Per feed: one past the last quantum received. */
  private readonly ends = new Map<number, number>();
  /** End of the frames of each other instrument of a feed taken so far, by `feed:inst` (draft 7). */
  private readonly instrumentEnds = new Map<string, number>();
  /** Feeds whose stream broke and that wait for a key frame. */
  private readonly awaitingKey = new Set<number>();
  /** Per feed: the end from which the stream was last asked for again (a gap from there is not asked twice). */
  private readonly askedFrom = new Map<number, number>();
  /** Stamp of the latest event received, and the events received at that stamp (their bytes as text). */
  private lastEventTs = Number.NEGATIVE_INFINITY;
  private eventsAtLast = new Set<string>();
  /** What the stream asked for again may repeat: events before this stamp, and these at it. */
  private repeatBeforeTs = Number.NEGATIVE_INFINITY;
  private repeatAt = new Set<string>();
  /** Whether the current connection is past its first status event (the server's state on connection). */
  private connectionStatusSeen = true;
  /** `status` `materialising` events received: a rebuild that reports progress keeps its messages waiting. */
  private rebuildProgress = 0;

  constructor(sessionId: string, options: Partial<LiveSourceOptions> = {}) {
    this.sessionId = sessionId;
    this.options = {
      baseUrl: options.baseUrl,
      socket: options.socket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
      timers: options.timers ?? { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as number) },
      reconnect: options.reconnect ?? { initialMs: 500, factor: 2, maxMs: 10_000 },
      ackTimeoutMs: options.ackTimeoutMs ?? 10_000,
      rebuildTimeoutMs: options.rebuildTimeoutMs ?? 2 * 3_600_000,
      historyS: options.historyS,
      fetch: options.fetch ?? (typeof fetch === "function" ? (url) => fetch(url, { headers: { Accept: "application/json" } }) : undefined),
    };
  }

  /** URL of the next connection: with the history asked for at first, from the last quantum received after. */
  get url(): string {
    return liveSessionUrl(this.sessionId, this.options.baseUrl, this.ends.size > 0 ? { fromQ: this.resumeQ() } : { historyS: this.options.historyS });
  }

  open(sink: FeedSink): void {
    this.sink = sink;
    this.closed = false;
    if (underTest()) (window as unknown as { __mlLive?: unknown }).__mlLive = { source: this, sink };
    this.connect();
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) this.options.timers.clear(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = socket.onmessage = socket.onerror = socket.onopen = null;
      socket.close(1000, "closed by the client");
    }
    this.failPending("closed");
    this.sink = null;
    this.status = "idle";
  }

  play(): void {
    void this.command("play").then((ack) => ack.ok && this.setStatus("playing"));
  }

  pause(): void {
    void this.command("pause").then((ack) => ack.ok && this.setStatus("paused"));
  }

  /**
   * Asks for a pacing factor. The speed is taken at once, so that a second change (a key held down) starts from
   * it, and given back if the server refuses it.
   */
  setSpeed(x: number): void {
    const previous = this.speed;
    this.speed = x;
    this.sink?.status(this.status);
    void this.command("speed", { x }).then((ack) => {
      if (ack.ok || this.speed !== x) return;
      this.speed = previous;
      this.sink?.status(this.status);
    });
  }

  step(quanta: number): void {
    void this.command("step", { quanta: Math.max(1, Math.floor(quanta)) });
  }

  /**
   * Jumps a comparison session to the key frame at or before `tNs` (protocol §6.2). Only comparison sessions take
   * it (`capabilities.seek`); `prerollNs` is for sources that hold the history themselves and is not used here.
   */
  seek(tNs: number, _prerollNs?: number): void {
    void this.seekTo(tNs);
  }

  /** `seek`, answered with its `ack` (refused with `out_of_range` outside the span). */
  seekTo(tNs: number): Promise<AckMessage> {
    if (!this.capabilities.seek) return Promise.resolve({ t: "ack", id: 0, ok: false, reason: "this session cannot jump" });
    return this.command("seek", { t_ns: Math.max(0, Math.round(tNs)) });
  }

  inject(action: Record<string, unknown>): Promise<AckMessage> {
    return this.command("inject", { action });
  }

  fork(on: boolean): Promise<AckMessage> {
    return this.command("fork", { on });
  }

  /** Chooses the feeds and asks for their history from a quantum (the server answers with a key frame). */
  subscribe(feeds: number[], fromQ: number): Promise<AckMessage> {
    this.expectRepeats();
    return this.command("subscribe", { feeds, from_q: fromQ });
  }

  /**
   * Sends a control message and resolves with its `ack`. It never rejects: without a connection, after a
   * timeout or when the connection drops, it resolves with `ok: false` and the reason.
   */
  command(op: string, fields: ControlFields = {}): Promise<AckMessage> {
    const id = this.nextId++;
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return Promise.resolve({ t: "ack", id, ok: false, reason: "not connected" });
    const { ackTimeoutMs, rebuildTimeoutMs } = this.options;
    const patient = REBUILDING_OPS.has(op);
    return new Promise((resolve) => {
      let waited = 0;
      const arm = (): unknown => {
        const progress = this.rebuildProgress;
        return this.options.timers.set(() => {
          const pending = this.pending.get(id);
          if (!pending) return;
          waited += ackTimeoutMs;
          // A rebuild under way that keeps reporting progress: its answer comes at the swap.
          if (patient && this.rebuildProgress !== progress && waited < rebuildTimeoutMs) {
            pending.timer = arm();
            return;
          }
          this.pending.delete(id);
          resolve({ t: "ack", id, ok: false, reason: "timeout" });
        }, ackTimeoutMs);
      };
      this.pending.set(id, { resolve, timer: arm() });
      socket.send(JSON.stringify({ id, op, ...fields }));
    });
  }

  private connect(): void {
    this.reconnectTimer = null;
    if (this.closed) return;
    this.setStatus("connecting");
    let socket: WebSocketLike;
    try {
      socket = this.options.socket(this.url);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect();
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    if (this.ends.size > 0) this.expectRepeats();
    this.connectionStatusSeen = false;
    let opened = false;
    socket.onopen = () => {
      opened = true;
    };
    socket.onmessage = (event) => {
      opened = true;
      this.receive(event.data);
    };
    socket.onerror = () => {
      // A close event follows; that is where the reconnection is decided.
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.failPending("disconnected");
      if (this.closed) return;
      this.error = `connection lost${event?.code ? ` (${event.code}${event.reason ? `: ${event.reason}` : ""})` : ""}`;
      if (opened) this.scheduleReconnect();
      else void this.reconnectUnlessGone();
    };
  }

  /** After a connection refused at the handshake: gives up if the server says the session does not exist. */
  private async reconnectUnlessGone(): Promise<void> {
    const exists = await this.sessionExists();
    if (this.closed || this.socket !== null || this.reconnectTimer !== null) return;
    if (exists === false) {
      this.gone = true;
      this.error = `the session ${this.sessionId} does not exist on the server (it was closed, or the server restarted)`;
      this.setStatus("error");
      return;
    }
    this.scheduleReconnect();
  }

  /** Whether `GET /api/sessions` lists the session; null when the server cannot be asked. */
  private async sessionExists(): Promise<boolean | null> {
    const fetchLike = this.options.fetch;
    if (!fetchLike) return null;
    try {
      const base = this.options.baseUrl ?? (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8501");
      const response = await fetchLike(new URL("/api/sessions", base).href);
      if (!response.ok) return null;
      const body = (await response.json()) as unknown;
      const list = Array.isArray(body) ? body : body && typeof body === "object" ? (body as { sessions?: unknown }).sessions : null;
      if (!Array.isArray(list)) return null;
      return list.some((session) => session && typeof session === "object" && (session as { id?: unknown }).id === this.sessionId);
    } catch {
      return null;
    }
  }

  /** The stream is about to be sent again from an earlier point: what was received may come twice. */
  private expectRepeats(): void {
    this.repeatBeforeTs = this.lastEventTs;
    this.repeatAt = new Set(this.eventsAtLast);
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const { initialMs, factor, maxMs } = this.options.reconnect;
    const wait = Math.min(maxMs, initialMs * factor ** this.attempts);
    this.attempts++;
    this.setStatus("connecting");
    this.reconnectTimer = this.options.timers.set(() => this.connect(), wait);
  }

  private receive(data: unknown): void {
    if (typeof data === "string") {
      this.receiveText(data);
      return;
    }
    const bytes = asBytes(data);
    const sink = this.sink;
    if (!bytes || !sink) return;
    let envelope;
    try {
      envelope = peekMessage(bytes);
    } catch {
      // Let the session count and report what cannot be read.
      sink.message(bytes);
      return;
    }
    switch (envelope.t) {
      case "f":
        if (envelope.inst ? this.acceptInstrument(envelope.feed, envelope.inst, envelope.q0, envelope.n, envelope.key) : this.accept(envelope.feed, envelope.q0, envelope.n, envelope.key)) sink.message(bytes);
        return;
      case "hello":
        this.receiveHello(bytes);
        return;
      case "ack": {
        let ack: AckMessage;
        try {
          ack = decodeMessage(bytes) as AckMessage;
        } catch {
          // Let the session count and report what cannot be read.
          sink.message(bytes);
          return;
        }
        this.receiveAck(ack);
        sink.message(bytes);
        return;
      }
      case "ev":
        if (this.receiveEvent(bytes)) sink.message(bytes);
        return;
      default:
        sink.message(bytes);
    }
  }

  private receiveText(text: string): void {
    try {
      const message = JSON.parse(text) as { t?: string };
      if (message?.t === "ack") this.receiveAck(message as AckMessage);
    } catch {
      // Not ours to read.
    }
  }

  /**
   * Whether a frame of another instrument of a feed (draft 7, `inst`) is taken. The stream of instrument 0 rules
   * the gaps and the requests for history; the frames of the other instruments follow it for the same quanta. One is
   * taken while the feed is not waiting for a key frame, if it is a key frame or continues its instrument.
   */
  private acceptInstrument(feed: number, inst: number, q0: number, n: number, key: boolean): boolean {
    const id = `${feed}:${inst}`;
    const end = this.instrumentEnds.get(id);
    if (this.awaitingKey.has(feed) || !(key || (end !== undefined && q0 <= end && q0 + n > end))) return false;
    this.instrumentEnds.set(id, q0 + n);
    return true;
  }

  /** Whether a frame continues the stream of its feed (see the rules at the top). */
  private accept(feed: number, q0: number, n: number, key: boolean): boolean {
    const end = this.ends.get(feed);
    if (key && end !== undefined && q0 > end && this.askedFrom.get(feed) !== end) {
      // A gap: ask for the stream from where it stopped before giving up the history.
      this.droppedFrames++;
      this.awaitingKey.add(feed);
      this.requestKeyFrame();
      return false;
    }
    if (key && end !== undefined && q0 + n <= end && !this.awaitingKey.has(feed)) {
      // An old key frame (history asked for again, arriving after the stream had already restarted).
      return false;
    }
    if (key) {
      this.awaitingKey.delete(feed);
      this.ends.set(feed, end === undefined || q0 > end ? q0 + n : Math.max(end, q0 + n));
      return true;
    }
    if (end !== undefined && !this.awaitingKey.has(feed)) {
      if (q0 <= end && q0 + n > end) {
        this.ends.set(feed, q0 + n);
        return true;
      }
      if (q0 + n <= end) return false;
    }
    this.droppedFrames++;
    if (!this.awaitingKey.has(feed)) {
      this.awaitingKey.add(feed);
      this.requestKeyFrame();
    }
    return false;
  }

  private feedIds(): number[] {
    return this.hello?.session.feeds.map((feed) => feed.feed) ?? [...this.ends.keys()];
  }

  /** The smallest end received among the feeds: where the stream has to resume. */
  private resumeQ(): number {
    let from = Infinity;
    for (const feed of this.feedIds()) from = Math.min(from, this.ends.get(feed) ?? 0);
    return Number.isFinite(from) ? from : 0;
  }

  /** Asks the server to restart the stream with a key frame, from the last quantum received. */
  private requestKeyFrame(): void {
    this.keyRequests++;
    for (const feed of this.feedIds()) this.askedFrom.set(feed, this.ends.get(feed) ?? 0);
    void this.subscribe(this.feedIds(), this.resumeQ());
  }

  private receiveHello(bytes: Uint8Array): void {
    let hello: HelloMessage;
    try {
      hello = decodeMessage(bytes) as HelloMessage;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.setStatus("error");
      return;
    }
    const reconnected = this.ends.size > 0;
    this.hello = hello;
    this.attempts = 0;
    this.error = null;
    const interactive = hello.session.feeds.some((feed) => feed.caps?.interactive);
    const live = hello.session.kind === "live";
    // A comparison session (§6.2) takes `seek`; its feeds are not interactive.
    const compare = live && typeof (hello.session as { compare?: unknown }).compare === "object" && (hello.session as { compare?: unknown }).compare !== null;
    this.capabilities = { pause: true, step: true, speeds: live ? LIVE_SPEEDS : [1, 5, 20, 100], seek: compare, inject: live && interactive };
    this.sink?.message(bytes);
    if (reconnected) {
      // The connection asked for the stream from the last quantum received (`from_q`); frames until the key
      // frame that restarts it are not trusted.
      for (const feed of hello.session.feeds) {
        this.awaitingKey.add(feed.feed);
        // `from_q` already asked for the stream from there: a gap after it cannot be filled.
        this.askedFrom.set(feed.feed, this.ends.get(feed.feed) ?? 0);
      }
    }
    if (this.status === "connecting" || this.status === "idle" || this.status === "error") this.setStatus("playing");
  }

  private receiveAck(ack: AckMessage): void {
    const id = typeof ack.id === "number" ? ack.id : Number(ack.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.options.timers.clear(pending.timer);
    pending.resolve(ack);
  }

  /** Follows an event; returns false when it repeats one already received (and is to be dropped). */
  private receiveEvent(bytes: Uint8Array): boolean {
    let event: EventMessage;
    try {
      event = decodeMessage(bytes) as EventMessage;
    } catch {
      // Let the session count and report what cannot be read.
      return true;
    }
    const ts = typeof event.ts === "number" ? event.ts : Number.NaN;
    if (event.kind === "jump") {
      this.jumped(ts);
      return true;
    }
    // The first status of a connection is the server's state now, stamped now, ahead of the history.
    const connectionStatus = !this.connectionStatusSeen && event.kind === "status";
    if (event.kind === "status") this.connectionStatusSeen = true;
    if (!connectionStatus && Number.isFinite(ts)) {
      const key = latin1(bytes);
      if (ts < this.repeatBeforeTs || (ts === this.repeatBeforeTs && this.repeatAt.has(key))) {
        this.repeatedEvents++;
        return false;
      }
      if (ts > this.lastEventTs) {
        this.lastEventTs = ts;
        this.eventsAtLast = new Set([key]);
      } else if (ts === this.lastEventTs) this.eventsAtLast.add(key);
    }
    if (event.kind === "verify") {
      this.verify = event;
      return true;
    }
    if (event.kind === "error") {
      this.error = typeof event.message === "string" ? event.message : typeof event.reason === "string" ? event.reason : "session error";
      this.setStatus("error");
      return true;
    }
    if (event.kind !== "status") return true;
    const state = typeof event.state === "string" ? event.state : typeof event.status === "string" ? event.status : "";
    const progress = typeof event.progress === "number" ? event.progress : 0;
    this.materialising = state === "materialising" ? progress : null;
    if (state === "materialising") this.rebuildProgress++;
    this.warming = state === "warming" ? progress : null;
    if (typeof event.speed === "number" && Number.isFinite(event.speed)) this.speed = event.speed;
    if (state === "running") this.setStatus("playing");
    else if (state === "paused") this.setStatus("paused");
    else if (state === "finished") this.setStatus("finished");
    else this.sink?.status(this.status);
    return true;
  }

  /**
   * A comparison session jumped (§6.2): the key frames that follow start the stream again at the target, earlier
   * or later than what was received. Every feed forgets its end, the events seen so far no longer bound what may
   * come (their stamps go back with a jump backwards), and the sink empties its stores.
   */
  private jumped(ts: number): void {
    this.jumps++;
    this.ends.clear();
    this.awaitingKey.clear();
    this.askedFrom.clear();
    this.lastEventTs = Number.isFinite(ts) ? ts : Number.NEGATIVE_INFINITY;
    this.eventsAtLast = new Set();
    this.repeatBeforeTs = Number.NEGATIVE_INFINITY;
    this.repeatAt = new Set();
    this.sink?.discontinuity();
  }

  private failPending(reason: string): void {
    for (const [id, pending] of this.pending) {
      this.options.timers.clear(pending.timer);
      pending.resolve({ t: "ack", id, ok: false, reason });
    }
    this.pending.clear();
  }

  private setStatus(status: SourceStatus): void {
    this.status = status;
    this.sink?.status(status);
  }
}
