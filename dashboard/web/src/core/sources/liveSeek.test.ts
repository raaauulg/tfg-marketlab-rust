// Jumps of a comparison session (protocol §6.2) through the live source: `seek` goes out as the op `seek`, and the
// key frames after a `jump` event are taken wherever they land, earlier or later than what was received.

import { describe, expect, it } from "vitest";
import { encodeMessage, peekMessage, type HelloMessage, type ServerMessage } from "../protocol";
import { LiveSource, type Timers, type WebSocketLike } from "./liveSource";
import { SyntheticMarket } from "./syntheticMarket";
import type { FeedSink, SourceStatus } from "./types";

class FakeSocket implements WebSocketLike {
  binaryType = "blob";
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(message: ServerMessage): void {
    this.onmessage?.({ data: encodeMessage(message).slice().buffer });
  }
}

const timers: Timers = { set: () => 0, clear: () => undefined };

class Sink implements FeedSink {
  readonly pending = 0;
  messages: Uint8Array[] = [];
  discontinuities = 0;
  message(bytes: Uint8Array): void {
    this.messages.push(bytes);
  }
  status(_status: SourceStatus): void {}
  discontinuity(): void {
    this.discontinuities++;
    this.messages.push(new Uint8Array(0));
  }
  /** What reached the sink: the first quantum of each frame, `|` for a discontinuity, `e:<kind>` for an event. */
  trace(): string[] {
    return this.messages.map((bytes) => {
      if (bytes.length === 0) return "|";
      const envelope = peekMessage(bytes);
      return envelope.t === "f" ? String(envelope.q0) : envelope.t;
    });
  }
}

function setup(compare: boolean) {
  const socket = new FakeSocket();
  const source = new LiveSource("c1", { baseUrl: "http://127.0.0.1:8501", socket: () => socket, timers, ackTimeoutMs: 1000 });
  const sink = new Sink();
  source.open(sink);
  const market = new SyntheticMarket({ seed: 3 });
  const frames = Array.from({ length: 120 }, () => market.nextFrame(1));
  const base = market.hello();
  const hello: HelloMessage = {
    ...base,
    session: { ...base.session, kind: "live", ...(compare ? { compare: { from_ns: 0, to_ns: 12e9, grid_ns: 5e9, sim_horizon_ns: 21_600e9 } } : {}) },
  };
  socket.accept();
  socket.push(hello);
  return { source, sink, socket, frames };
}

describe("LiveSource in a comparison session", () => {
  it("offers seek only to comparison sessions and sends it as the op seek", async () => {
    const plain = setup(false);
    expect(plain.source.capabilities.seek).toBe(false);
    expect((await plain.source.seekTo(5e9)).ok).toBe(false);
    expect(plain.socket.sent).toEqual([]);

    const { source, socket } = setup(true);
    expect(source.capabilities.seek).toBe(true);
    expect(source.capabilities.inject).toBe(false);
    source.seek(7.3e9);
    expect(socket.sent).toEqual([{ id: 1, op: "seek", t_ns: 7.3e9 }]);
  });

  it("takes the key frames after a jump backwards and forwards, and empties the stores", () => {
    const { source, sink, socket, frames } = setup(true);
    expect(frames[0].book?.key).toBe(true);
    expect(frames[50].book?.key).toBe(true);
    for (let q = 0; q < 30; q++) socket.push(frames[q]);
    // Without a jump, an old key frame is dropped quietly and a later one asks for the missing stream first.
    socket.push(frames[0]);
    expect(sink.trace().filter((entry) => entry === "0")).toHaveLength(1);

    // Backwards to the key frame of quantum 0: taken, after a discontinuity.
    socket.push({ t: "ev", ts: 0, kind: "jump", from_ns: 3e9, to_ns: 0 });
    socket.push(frames[0]);
    socket.push(frames[1]);
    expect(sink.trace().slice(-4)).toEqual(["|", "ev", "0", "1"]);
    // Forwards to quantum 50: no `subscribe` for the gap, the key frame is taken at once.
    socket.push({ t: "ev", ts: 5e9, kind: "jump", from_ns: 0.2e9, to_ns: 5e9 });
    socket.push(frames[50]);
    socket.push(frames[51]);
    expect(sink.trace().slice(-4)).toEqual(["|", "ev", "50", "51"]);
    expect(socket.sent.filter((message) => message.op === "subscribe")).toEqual([]);
    expect(source.jumps).toBe(2);
    expect(sink.discontinuities).toBe(2);
    expect(source.droppedFrames).toBe(0);
  });

  it("keeps the events stamped before the target of a jump backwards", () => {
    const { source, sink, socket, frames } = setup(true);
    for (let q = 0; q < 30; q++) socket.push(frames[q]);
    socket.push({ t: "ev", ts: 3e9, kind: "status", state: "running", speed: 1 });
    // The stream asked for again: from here on, events stamped before 3 s would be repeats...
    void source.subscribe([0], 30);
    // ... but after a jump backwards they are the new stream.
    socket.push({ t: "ev", ts: 0, kind: "jump", from_ns: 3e9, to_ns: 0 });
    socket.push({ t: "ev", ts: 0, kind: "status", state: "paused", speed: 1 });
    expect(sink.trace().slice(-3)).toEqual(["|", "ev", "ev"]);
  });
});
