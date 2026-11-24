// The live source with frames of more than one instrument of a feed (protocol draft 7, `inst`): the frames of
// instrument 1 follow those of instrument 0 for the same quanta and are passed on, not taken for repeats.

import { describe, expect, it } from "vitest";
import { encodeMessage, peekMessage, type FrameMessage, type HelloMessage, type ServerMessage } from "../protocol";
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
  constructor(readonly url: string) {}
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

const timers: Timers = { set: () => 0, clear: () => {} };

class Sink implements FeedSink {
  readonly pending = 0;
  messages: Uint8Array[] = [];
  message(bytes: Uint8Array): void {
    this.messages.push(bytes);
  }
  status(_status: SourceStatus): void {}
  discontinuity(): void {}
  frames(): Array<[number, number]> {
    return this.messages
      .map((bytes) => peekMessage(bytes))
      .filter((envelope) => envelope.t === "f")
      .map((envelope) => [envelope.q0, envelope.inst ?? 0]);
  }
}

describe("LiveSource with two instruments of a feed", () => {
  it("passes on the frames of both, each continuing its own instrument", () => {
    const sockets: FakeSocket[] = [];
    const source = new LiveSource("s1", {
      baseUrl: "http://127.0.0.1:8501",
      socket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      timers,
    });
    const sink = new Sink();
    source.open(sink);
    const market = new SyntheticMarket({ seed: 1 });
    const frames = Array.from({ length: 6 }, () => market.nextFrame(1));
    const hello: HelloMessage = { ...market.hello(), session: { ...market.hello().session, kind: "live" } };
    const socket = sockets[0];
    socket.accept();
    socket.push(hello);
    const other = (frame: FrameMessage, key: boolean): FrameMessage => {
      const copy: FrameMessage = { ...frame, inst: 1 };
      if (copy.book) copy.book = { ...copy.book, key };
      return copy;
    };
    expect(frames[0].book?.key).toBe(true);
    // instrument 1 cannot start without a key frame of its own
    socket.push(frames[0]);
    socket.push(other(frames[0], false));
    socket.push(frames[1]);
    socket.push(other(frames[1], true));
    for (let q = 2; q < 6; q++) {
      socket.push(frames[q]);
      socket.push(other(frames[q], false));
    }
    expect(sink.frames()).toEqual([
      [0, 0],
      [1, 0],
      [1, 1],
      [2, 0],
      [2, 1],
      [3, 0],
      [3, 1],
      [4, 0],
      [4, 1],
      [5, 0],
      [5, 1],
    ]);
    expect(source.droppedFrames).toBe(0);
    source.close();
  });
});
