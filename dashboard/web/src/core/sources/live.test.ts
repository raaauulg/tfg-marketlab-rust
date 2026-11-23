import { describe, expect, it } from "vitest";
import { encodeMessage, peekMessage, type AckMessage, type EventMessage, type HelloMessage, type ServerMessage } from "../protocol";
import { LiveSource, liveSessionUrl, type Timers, type WebSocketLike } from "./liveSource";
import { SyntheticMarket } from "./syntheticMarket";
import type { FeedSink, SourceStatus } from "./types";

/** The server side of a WebSocket, driven by the test. */
class FakeSocket implements WebSocketLike {
  binaryType = "blob";
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closedByClient = false;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.closedByClient = true;
    this.readyState = 3;
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(message: ServerMessage): void {
    const bytes = encodeMessage(message);
    // Deliver an ArrayBuffer of its own, as the browser does with `binaryType = "arraybuffer"`.
    this.onmessage?.({ data: bytes.slice().buffer });
  }
  ack(id: unknown, ok = true, reason?: string): void {
    this.push({ t: "ack", id: id as number, ok, ...(reason ? { reason } : {}) });
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

class ManualTimers implements Timers {
  private nextHandle = 1;
  readonly waiting = new Map<number, { run: () => void; ms: number }>();
  set(run: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.waiting.set(handle, { run, ms });
    return handle;
  }
  clear(handle: unknown): void {
    this.waiting.delete(handle as number);
  }
  /** Runs the timers that wait `ms` (the reconnection ones); returns their waits. */
  fire(filter: (ms: number) => boolean): number[] {
    const fired: number[] = [];
    for (const [handle, { run, ms }] of [...this.waiting]) {
      if (!filter(ms)) continue;
      this.waiting.delete(handle);
      fired.push(ms);
      run();
    }
    return fired;
  }
}

class Sink implements FeedSink {
  readonly pending = 0;
  messages: Uint8Array[] = [];
  statuses: SourceStatus[] = [];
  message(bytes: Uint8Array): void {
    this.messages.push(bytes);
  }
  status(status: SourceStatus): void {
    this.statuses.push(status);
  }
  discontinuity(): void {}
  frameStarts(): number[] {
    return this.messages.map((bytes) => peekMessage(bytes)).filter((envelope) => envelope.t === "f").map((envelope) => envelope.q0);
  }
}

const ACK_TIMEOUT = 10_000;

function setup() {
  const sockets: FakeSocket[] = [];
  const timers = new ManualTimers();
  const source = new LiveSource("s1", {
    baseUrl: "http://127.0.0.1:8501",
    socket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    timers,
    ackTimeoutMs: ACK_TIMEOUT,
  });
  const sink = new Sink();
  source.open(sink);
  const market = new SyntheticMarket({ seed: 1 });
  const frames = Array.from({ length: 120 }, () => market.nextFrame(1));
  const hello: HelloMessage = { ...market.hello(), session: { ...market.hello().session, kind: "live" } };
  hello.session.feeds[0].caps.interactive = true;
  return { source, sink, sockets, timers, frames, hello, last: () => sockets[sockets.length - 1] };
}

describe("LiveSource", () => {
  it("builds the URL of the session", () => {
    expect(liveSessionUrl("a b", "http://127.0.0.1:8501")).toBe("ws://127.0.0.1:8501/ws/sessions/a%20b");
    expect(liveSessionUrl("x", "https://example.test")).toBe("wss://example.test/ws/sessions/x");
    expect(liveSessionUrl("x", "http://h", { historyS: 60 })).toBe("ws://h/ws/sessions/x?history_s=60");
    expect(liveSessionUrl("x", "http://h", { fromQ: 42, historyS: 60 })).toBe("ws://h/ws/sessions/x?from_q=42");
  });

  it("asks for the history it was given on the first connection", () => {
    const sockets: FakeSocket[] = [];
    const source = new LiveSource("s1", {
      baseUrl: "http://127.0.0.1:8501",
      historyS: 120,
      socket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      timers: new ManualTimers(),
    });
    source.open(new Sink());
    expect(sockets[0].url).toBe("ws://127.0.0.1:8501/ws/sessions/s1?history_s=120");
    source.close();
  });

  it("takes its capabilities from hello and passes contiguous frames on", () => {
    const { source, sink, last, frames, hello } = setup();
    expect(source.status).toBe("connecting");
    expect(last().binaryType).toBe("arraybuffer");
    last().accept();
    last().push(hello);
    expect(source.status).toBe("playing");
    expect(source.capabilities.inject).toBe(true);
    expect(source.capabilities.speeds).toContain(0);
    for (let q = 0; q < 10; q++) last().push(frames[q]);
    expect(peekMessage(sink.messages[0]).t).toBe("hello");
    expect(sink.frameStarts()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("drops a frame after a gap, asks for a key frame once, and takes the key frame", () => {
    const { source, sink, last, frames, hello } = setup();
    last().accept();
    last().push(hello);
    for (let q = 0; q < 10; q++) last().push(frames[q]);
    // Quanta 10 to 14 are lost.
    last().push(frames[15]);
    last().push(frames[16]);
    expect(sink.frameStarts().at(-1)).toBe(9);
    expect(source.droppedFrames).toBe(2);
    const subscribes = last().sent.filter((message) => message.op === "subscribe");
    expect(subscribes).toEqual([{ id: 1, op: "subscribe", feeds: [0], from_q: 10 }]);
    for (let q = 17; q < 50; q++) last().push(frames[q]);
    expect(sink.frameStarts().at(-1)).toBe(9);
    // Quantum 50 is a key frame: the stream starts again there.
    expect(frames[50].book?.key).toBe(true);
    last().push(frames[50]);
    last().push(frames[51]);
    expect(sink.frameStarts().slice(-2)).toEqual([50, 51]);
    // A repeated frame is dropped quietly.
    last().push(frames[51]);
    expect(sink.frameStarts().slice(-2)).toEqual([50, 51]);
    expect(source.keyRequests).toBe(1);
  });

  it("sends control messages with an id and resolves them with their ack", async () => {
    const { source, last, hello } = setup();
    // Without a connection a command fails at once.
    expect((await source.command("play")).reason).toBe("not connected");
    last().accept();
    last().push(hello);
    source.pause();
    source.setSpeed(5);
    source.step(3);
    const injected = source.inject({ kind: "large_order", seat: 0, side: 1, qty: 100 });
    const forked = source.fork(true);
    const sent = last().sent;
    expect(sent.map((message) => message.op)).toEqual(["pause", "speed", "step", "inject", "fork"]);
    expect(sent[1]).toMatchObject({ x: 5 });
    expect(sent[2]).toMatchObject({ quanta: 3 });
    expect(sent[3]).toMatchObject({ action: { kind: "large_order", qty: 100 } });
    expect(new Set(sent.map((message) => message.id)).size).toBe(5);
    last().ack(sent[0].id);
    last().ack(sent[1].id);
    last().ack(sent[3].id, false, "the seat has no inventory");
    // An ack as JSON text is accepted too.
    last().onmessage?.({ data: JSON.stringify({ t: "ack", id: sent[4].id, ok: false, reason: "not available yet" }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(source.status).toBe("paused");
    expect(source.speed).toBe(5);
    // A refused speed is given back.
    source.setSpeed(99);
    expect(source.speed).toBe(99);
    last().ack(last().sent.at(-1)!.id, false, "speed must be 0 or in (0, 20]");
    await Promise.resolve();
    await Promise.resolve();
    expect(source.speed).toBe(5);
    const injectAck: AckMessage = await injected;
    expect(injectAck).toMatchObject({ ok: false, reason: "the seat has no inventory" });
    expect((await forked).reason).toBe("not available yet");
  });

  it("follows the status events of the session", () => {
    const { source, last, hello } = setup();
    last().accept();
    last().push(hello);
    const status = (state: string, extra: Record<string, unknown> = {}): EventMessage => ({ t: "ev", ts: 0, kind: "status", state, ...extra });
    last().push(status("paused"));
    expect(source.status).toBe("paused");
    last().push(status("materialising", { progress: 0.25 }));
    expect(source.materialising).toBe(0.25);
    last().push(status("running"));
    expect(source.status).toBe("playing");
    expect(source.materialising).toBeNull();
    last().push(status("finished"));
    expect(source.status).toBe("finished");
    last().push({ t: "ev", ts: 0, kind: "verify", log_hash: "ab", econ_hash: "cd", events: 3, reference: "r", match: true });
    expect(source.verify).toMatchObject({ log_hash: "ab", match: true });
    // The server's status carries the pacing factor; the warm-up its progress.
    last().push(status("warming", { progress: 0.5, speed: 10 }));
    expect(source.warming).toBe(0.5);
    expect(source.speed).toBe(10);
    last().push(status("running", { speed: 1 }));
    expect(source.warming).toBeNull();
    expect(source.speed).toBe(1);
    last().push({ t: "ev", ts: 0, kind: "error", message: "the world panicked" });
    expect(source.status).toBe("error");
    expect(source.error).toBe("the world panicked");
  });

  it("reconnects with a growing wait and resumes from the last quantum received", async () => {
    const { source, sink, sockets, timers, last, frames, hello } = setup();
    last().accept();
    last().push(hello);
    for (let q = 0; q < 30; q++) last().push(frames[q]);
    const unanswered = source.command("pause");
    last().drop();
    expect((await unanswered).reason).toBe("disconnected");
    expect(source.status).toBe("connecting");
    expect(source.error).toMatch(/connection lost/);
    const reconnecting = (ms: number) => ms !== ACK_TIMEOUT;
    expect(timers.fire(reconnecting)).toEqual([500]);
    expect(sockets.length).toBe(2);
    // The second attempt fails too: the wait doubles.
    last().drop();
    expect(timers.fire(reconnecting)).toEqual([1000]);
    expect(sockets.length).toBe(3);
    last().accept();
    last().push(hello);
    expect(source.status).toBe("playing");
    expect(source.attempts).toBe(0);
    expect(source.error).toBeNull();
    // The connection itself asks for the stream from the last quantum received: no history again, no subscribe.
    expect(sockets[0].url).toBe("ws://127.0.0.1:8501/ws/sessions/s1");
    expect(last().url).toBe("ws://127.0.0.1:8501/ws/sessions/s1?from_q=30");
    expect(last().sent).toEqual([]);
    // Until the key frame, the history the server resends is not trusted…
    last().push(frames[30]);
    expect(sink.frameStarts().at(-1)).toBe(29);
    // …and from it on, the stream continues (the store skips what it already holds).
    last().push(frames[50]);
    last().push(frames[51]);
    expect(sink.frameStarts().slice(-2)).toEqual([50, 51]);
    expect(peekMessage(sink.messages.filter((bytes) => peekMessage(bytes).t === "hello")[1]).t).toBe("hello");
  });

  it("closes without reconnecting", () => {
    const { source, sockets, timers, last } = setup();
    last().accept();
    source.close();
    expect(last().closedByClient).toBe(true);
    expect(timers.waiting.size).toBe(0);
    expect(sockets.length).toBe(1);
    expect(source.status).toBe("idle");
  });
});
