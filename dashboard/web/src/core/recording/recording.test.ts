import { describe, expect, it } from "vitest";
import { decodeMessage, encodeMessage, peekMessage, type EventMessage } from "../protocol";
import { SyntheticMarket, type FeedSink, type SourceStatus } from "../sources";
import { bufferSource, RecordingError, RecordingReader, RecordingSource, RecordingWriter, urlSource } from ".";
import { gzip } from "./format";

/** Messages of a synthetic session: `quanta` frames of one quantum, with an event every 7 s. */
function session(seed: number, quanta: number, from = 0): { hello: ReturnType<SyntheticMarket["hello"]>; messages: Uint8Array[] } {
  const market = new SyntheticMarket({ seed });
  const hello = market.hello();
  const messages: Uint8Array[] = [];
  for (let q = 0; q < quanta; q++) {
    const frame = market.nextFrame(1);
    if (q < from) continue;
    messages.push(encodeMessage(frame));
    if (q % 70 === 69) {
      const event: EventMessage = { t: "ev", ts: (q + 1) * 1e8, kind: "status", state: "running" };
      messages.push(encodeMessage(event));
    }
  }
  return { hello, messages };
}

async function record(seed: number, quanta: number, from = 0): Promise<{ file: Uint8Array; messages: Uint8Array[]; writer: RecordingWriter }> {
  const { hello, messages } = session(seed, quanta, from);
  const writer = new RecordingWriter(hello);
  for (const message of messages) writer.add(message);
  return { file: await writer.finish({ spread: { p50: 1 } }), messages, writer };
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** Waits for a condition, for up to 10 s of wall time (decompression is slow when every worker is busy). */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("RecordingWriter and RecordingReader", () => {
  it("round-trip the messages byte for byte, in chunks that start with a key frame", async () => {
    const { file, messages, writer } = await record(1, 300);
    expect(writer.messages).toBe(messages.length);
    expect(writer.skipped).toBe(0);
    const reader = await RecordingReader.open(bufferSource(file));
    expect(reader.hello.session.id).toBe("synthetic-1");
    expect(reader.header.stats).toEqual({ spread: { p50: 1 } });
    expect(reader.chunks.map((chunk) => chunk.q0)).toEqual([0, 100, 200]);
    expect(reader.firstQ).toBe(0);
    expect(reader.endQ).toBe(300);
    expect(reader.durationNs).toBe(30e9);
    const read: Uint8Array[] = [];
    for (let i = 0; i < reader.chunks.length; i++) {
      const chunk = await reader.chunk(i);
      const first = peekMessage(chunk[0]);
      expect(first.t).toBe("f");
      expect(first.key).toBe(true);
      expect(first.q0).toBe(reader.chunks[i].q0);
      read.push(...chunk);
    }
    expect(read.length).toBe(messages.length);
    expect(read.every((message, i) => same(message, messages[i]))).toBe(true);
  });

  it("finds the chunk of any quantum", async () => {
    const { file } = await record(2, 300);
    const reader = await RecordingReader.open(bufferSource(file));
    expect(reader.chunkOf(0)).toBe(0);
    expect(reader.chunkOf(99)).toBe(0);
    expect(reader.chunkOf(100)).toBe(1);
    expect(reader.chunkOf(250)).toBe(2);
    expect(reader.chunkOf(10_000)).toBe(2);
  });

  it("starts the recording at the first key frame", async () => {
    // The key frames are every 50 quanta: what comes before quantum 50 cannot be played and is left out.
    const { file, writer } = await record(3, 160, 12);
    expect(writer.skipped).toBeGreaterThan(0);
    const reader = await RecordingReader.open(bufferSource(file));
    expect(reader.firstQ).toBe(50);
    expect(peekMessage((await reader.chunk(0))[0]).q0).toBe(50);
  });

  it("opens chunks only at key frames of instrument 0, with two instruments whose key frames are not aligned", async () => {
    // Instrument 0 has a key frame every 50 quanta, instrument 1 every 37; each frame of instrument 1 follows the
    // frame of instrument 0 for the same quantum (protocol §2.5). The stream starts at quantum 30, so the first
    // key frame is one of instrument 1 (37), and the chunks are short enough (3 s) for one of its key frames to be
    // due before the next key frame of instrument 0.
    const spot = new SyntheticMarket({ seed: 6 });
    const perp = new SyntheticMarket({ seed: 7, keyFrameNs: 3.7e9 });
    const messages: Uint8Array[] = [];
    for (let q = 0; q < 400; q++) {
      const own = spot.nextFrame(1);
      const other = { ...perp.nextFrame(1), inst: 1 };
      if (q < 30) continue;
      messages.push(encodeMessage(own), encodeMessage(other));
    }
    const writer = new RecordingWriter(spot.hello(), { chunkNs: 3e9 });
    for (const message of messages) writer.add(message);
    const reader = await RecordingReader.open(bufferSource(await writer.finish()));
    expect(reader.chunks.map((chunk) => chunk.q0)).toEqual([50, 100, 150, 200, 250, 300, 350]);
    let otherFrames = 0;
    for (let i = 0; i < reader.chunks.length; i++) {
      const chunk = (await reader.chunk(i)).map((bytes) => peekMessage(bytes));
      expect(chunk[0].t).toBe("f");
      expect(chunk[0].key).toBe(true);
      expect(chunk[0].inst ?? 0).toBe(0);
      expect(chunk[0].q0).toBe(reader.chunks[i].q0);
      // the frames of instrument 1, key or not, stay in the chunk of the quanta they cover
      for (const frame of chunk.filter((envelope) => envelope.inst === 1)) {
        otherFrames++;
        expect(frame.q0).toBeGreaterThanOrEqual(reader.chunks[i].q0);
        expect(frame.q0).toBeLessThan(reader.chunks[i + 1]?.q0 ?? reader.endQ);
      }
    }
    expect(otherFrames).toBe(350);
    expect(writer.skipped).toBe(40);
  });

  it("opens every chunk with the phases in force, as the server's chunks do", async () => {
    const market = new SyntheticMarket({ seed: 8 });
    const phase = (ts: number, value: string, inst?: number): Uint8Array =>
      encodeMessage({ t: "ev", ts, kind: "phase", phase: value, ...(inst !== undefined ? { inst } : {}) } as EventMessage);
    const messages: Uint8Array[] = [];
    for (let q = 0; q < 350; q++) {
      messages.push(encodeMessage(market.nextFrame(1)));
      if (q === 120) messages.push(phase(12.1e9, "auction"));
      if (q === 130) messages.push(phase(13.1e9, "halted", 1));
      if (q === 160) messages.push(phase(16.1e9, "continuous"));
      // a repetition of the change of 12.1 s (same bytes) does not displace the later one
      if (q === 170) messages.push(phase(12.1e9, "auction"));
    }
    const writer = new RecordingWriter(market.hello());
    for (const message of messages) writer.add(message);
    const reader = await RecordingReader.open(bufferSource(await writer.finish()));
    expect(reader.chunks.map((chunk) => chunk.q0)).toEqual([0, 100, 200, 300]);
    const heads: string[][] = [];
    for (let i = 0; i < reader.chunks.length; i++) {
      const chunk = (await reader.chunk(i)).map((bytes) => decodeMessage(bytes));
      const first = chunk.findIndex((message) => message.t === "f");
      const head = chunk.slice(0, first) as EventMessage[];
      heads.push(head.map((event) => `${event.ts / 1e9}:${(event.inst as number | undefined) ?? 0}:${String(event.phase)}`));
      expect(peekMessage(encodeMessage(chunk[first])).key).toBe(true);
    }
    expect(heads).toEqual([[], [], ["16.1:0:continuous", "13.1:1:halted"], ["16.1:0:continuous", "13.1:1:halted"]]);
  });

  it("finds the end of a recording without `end_q` from its last chunk", async () => {
    const { file } = await record(4, 230);
    // Rewrite the header without `end_q`, keeping the offsets (they count from the end of the header).
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const headerLength = view.getUint32(7, true);
    const header = JSON.parse(new TextDecoder().decode(file.subarray(11, 11 + headerLength)));
    delete header.end_q;
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const chunks = file.subarray(11 + headerLength);
    const rewritten = new Uint8Array(11 + headerBytes.length + chunks.length);
    rewritten.set(file.subarray(0, 7));
    new DataView(rewritten.buffer).setUint32(7, headerBytes.length, true);
    rewritten.set(headerBytes, 11);
    rewritten.set(chunks, 11 + headerBytes.length);
    const reader = await RecordingReader.open(bufferSource(rewritten));
    expect(reader.endQ).toBe(230);
  });

  it("rejects what is not a recording", async () => {
    await expect(RecordingReader.open(bufferSource(new TextEncoder().encode("not a recording at all")))).rejects.toBeInstanceOf(RecordingError);
  });

  it("reads over HTTP with range requests, or the whole file when ranges are ignored", async () => {
    const { file } = await record(5, 200);
    const ranges: string[] = [];
    const ranged = urlSource("/r.mlrec", async (_url, init) => {
      const range = init?.headers?.Range ?? "";
      ranges.push(range);
      const [, lo, hi] = /bytes=(\d+)-(\d+)/.exec(range)!;
      if (Number(lo) >= file.length) return new Response(null, { status: 416 });
      return new Response(file.slice(Number(lo), Number(hi) + 1), { status: 206 });
    });
    const reader = await RecordingReader.open(ranged);
    expect((await reader.chunk(1)).length).toBeGreaterThan(0);
    expect(ranges.length).toBe(2);
    let whole = 0;
    const plain = urlSource("/r.mlrec", async () => {
      whole++;
      return new Response(file.slice(), { status: 200 });
    });
    const again = await RecordingReader.open(plain);
    await again.chunk(0);
    await again.chunk(1);
    expect(whole).toBe(1);
  });
});

/** A sink that keeps what it is given. */
class CollectingSink implements FeedSink {
  readonly pending = 0;
  messages: Uint8Array[] = [];
  statuses: SourceStatus[] = [];
  discontinuities = 0;
  message(bytes: Uint8Array): void {
    this.messages.push(bytes);
  }
  status(status: SourceStatus): void {
    this.statuses.push(status);
  }
  discontinuity(): void {
    this.discontinuities++;
    this.messages = [];
  }
  frames(): Uint8Array[] {
    return this.messages.filter((message) => peekMessage(message).t === "f");
  }
  lastEnd(): number {
    const frames = this.frames();
    const last = peekMessage(frames[frames.length - 1]);
    return last.q0 + last.n;
  }
}

/** A recording source on a clock and a timer the test drives. */
function manualSource(file: Uint8Array, startPaused = true) {
  let t = 0;
  let run: (() => void) | null = null;
  const source = new RecordingSource(file, {
    startPaused,
    now: () => t,
    every: (_ms, callback) => {
      run = callback;
      return () => {
        run = null;
      };
    },
  });
  return {
    source,
    advance(ms: number) {
      t += ms;
      run?.();
    },
    get timerRunning() {
      return run !== null;
    },
  };
}

describe("RecordingSource", () => {
  it("says hello, then plays, pauses and steps at the pace asked for", async () => {
    const { file, messages } = await record(6, 300);
    const frames = messages.filter((message) => peekMessage(message).t === "f");
    const clock = manualSource(file);
    const sink = new CollectingSink();
    clock.source.open(sink);
    expect(clock.source.status).toBe("connecting");
    await until(() => clock.source.status === "paused", "the recording to open");
    expect(peekMessage(sink.messages[0]).t).toBe("hello");
    expect(sink.frames().length).toBe(0);

    clock.source.step(10);
    await until(() => sink.frames().length === 10, "ten stepped quanta");
    expect(sink.frames().every((frame, i) => same(frame, frames[i]))).toBe(true);

    clock.source.play();
    expect(clock.timerRunning).toBe(true);
    clock.advance(1000); // one second at 1×: ten more quanta
    expect(sink.lastEnd()).toBe(20);
    clock.source.setSpeed(5);
    clock.advance(1000);
    expect(sink.lastEnd()).toBe(70);
    clock.source.pause();
    expect(clock.timerRunning).toBe(false);
    expect(clock.source.status).toBe("paused");
    // Everything delivered so far is the recording, in order, with its events.
    expect(sink.messages.slice(1).every((message, i) => same(message, messages[i]))).toBe(true);
  });

  it("seeks: starts again at the key frame of the chunk and fills in up to the instant", async () => {
    const { file, messages } = await record(7, 300);
    const frames = messages.filter((message) => peekMessage(message).t === "f");
    const clock = manualSource(file);
    const sink = new CollectingSink();
    clock.source.open(sink);
    await until(() => clock.source.status === "paused", "the recording to open");
    clock.source.seek(15.05e9); // quantum 150, inside the chunk that starts at 100
    expect(sink.discontinuities).toBe(1);
    expect(clock.source.backfill).toEqual({ fromQ: 100, toQ: 150 });
    await until(() => clock.source.backfill === null, "the fill to finish");
    const delivered = sink.frames();
    const first = peekMessage(delivered[0]);
    expect(first.q0).toBe(100);
    expect(first.key).toBe(true);
    expect(sink.lastEnd()).toBe(150);
    expect(delivered.every((frame, i) => same(frame, frames[100 + i]))).toBe(true);
    expect(clock.source.positionNs).toBe(15e9);

    // Backwards works the same way.
    clock.source.seek(2e9);
    expect(sink.discontinuities).toBe(2);
    await until(() => sink.frames().length === 20, "the fill to finish");
    expect(peekMessage(sink.frames()[0]).q0).toBe(0);
  });

  it("seeks with a preroll: the history before the instant is delivered at once", async () => {
    const { file, messages } = await record(7, 300);
    const frames = messages.filter((message) => peekMessage(message).t === "f");
    const clock = manualSource(file);
    const sink = new CollectingSink();
    clock.source.open(sink);
    await until(() => clock.source.status === "paused", "the recording to open");
    clock.source.seek(25.05e9, 10e9); // quantum 250; the preroll reaches quantum 150, in the chunk that starts at 100
    expect(clock.source.backfill).toEqual({ fromQ: 100, toQ: 250 });
    await until(() => clock.source.backfill === null, "the fill to finish");
    const delivered = sink.frames();
    expect(peekMessage(delivered[0]).q0).toBe(100);
    expect(peekMessage(delivered[0]).key).toBe(true);
    expect(sink.lastEnd()).toBe(250);
    expect(delivered.every((frame, i) => same(frame, frames[100 + i]))).toBe(true);
  });

  it("steps one frame at a time when the frames hold several quanta", async () => {
    // Frames of ten quanta, as a session run faster than 1× or `record` writes them.
    const market = new SyntheticMarket({ seed: 9 });
    const writer = new RecordingWriter(market.hello());
    const ends: number[] = [];
    while (ends.length === 0 || ends[ends.length - 1] < 300) {
      const frame = market.nextFrame(10);
      ends.push(frame.q0 + frame.n);
      writer.add(encodeMessage(frame));
    }
    const clock = manualSource(await writer.finish({}));
    const sink = new CollectingSink();
    clock.source.open(sink);
    await until(() => clock.source.status === "paused", "the recording to open");
    for (let i = 0; i < 5; i++) {
      clock.source.step(1);
      await until(() => sink.frames().length === i + 1, `step ${i + 1}`);
      expect(sink.lastEnd()).toBe(ends[i]);
      expect(clock.source.positionNs).toBe(ends[i] * 1e8);
    }
    // A step of 25 quanta delivers the frames it reaches, the last one whole.
    clock.source.step(25);
    await until(() => sink.lastEnd() >= ends[4] + 25, "a step of 25 quanta");
    expect(sink.lastEnd()).toBe(ends.find((end) => end >= ends[4] + 25));
  });

  it("steps through the recordings the server wrote (`protocol/fixtures/`)", async () => {
    const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as {
      existsSync(path: string): boolean;
      readFileSync(path: string): Uint8Array;
    };
    const path = new URL("../../../../protocol/fixtures/synthetic-2s-seed1.mlrec", import.meta.url).pathname;
    if (!fs.existsSync(path)) return;
    const file = new Uint8Array(fs.readFileSync(path));
    const reader = await RecordingReader.open(bufferSource(file));
    const ends: number[] = [];
    let widest = 0;
    for (let i = 0; i < reader.chunks.length; i++) {
      for (const message of await reader.chunk(i)) {
        const envelope = peekMessage(message);
        if (envelope.t !== "f") continue;
        ends.push(envelope.q0 + envelope.n);
        widest = Math.max(widest, envelope.n);
      }
    }
    expect(widest).toBeGreaterThan(1);
    const clock = manualSource(file);
    const sink = new CollectingSink();
    clock.source.open(sink);
    await until(() => clock.source.status === "paused", "the recording to open");
    const steps = Math.min(5, ends.length);
    for (let i = 0; i < steps; i++) {
      clock.source.step(1);
      await until(() => sink.frames().length === i + 1, `step ${i + 1}`);
      expect(clock.source.positionNs).toBe(ends[i] * reader.quantumNs);
    }
  });

  it("finishes at the end of the recording and plays again from the start", async () => {
    const { file } = await record(8, 120);
    const clock = manualSource(file, false);
    const sink = new CollectingSink();
    clock.source.open(sink);
    await until(() => clock.source.status === "playing", "the recording to open");
    clock.source.setSpeed(100);
    for (let i = 0; i < 20 && clock.source.status === "playing"; i++) {
      clock.advance(100);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(clock.source.status).toBe("finished");
    expect(sink.lastEnd()).toBe(120);
    clock.source.play();
    expect(sink.discontinuities).toBe(1);
    expect(clock.source.status).toBe("playing");
  });

  it("stops with an error at a message it cannot read", async () => {
    // A recording of one chunk whose last message is not a map (it has no envelope to read): the writer
    // refuses such a message, so the chunk is put together by hand.
    const { file } = await record(10, 20);
    const reader = await RecordingReader.open(bufferSource(file));
    const messages = [...(await reader.chunk(0)), new Uint8Array([0x93, 1, 2, 3])];
    const plain = new Uint8Array(messages.reduce((n, m) => n + 4 + m.length, 0));
    let at = 0;
    for (const m of messages) {
      new DataView(plain.buffer).setUint32(at, m.length, true);
      plain.set(m, at + 4);
      at += 4 + m.length;
    }
    const chunk = await gzip(plain);
    const header = { ...reader.header, index: [[0, 0, chunk.length]] };
    const head = new TextEncoder().encode(JSON.stringify(header));
    const broken = new Uint8Array(11 + head.length + chunk.length);
    broken.set(file.subarray(0, 7));
    new DataView(broken.buffer).setUint32(7, head.length, true);
    broken.set(head, 11);
    broken.set(chunk, 11 + head.length);
    const clock = manualSource(broken, false);
    const sink = new CollectingSink();
    clock.source.open(sink);
    await until(() => clock.source.status === "error", "the error");
    expect(clock.source.error).toBeTruthy();
    expect(clock.timerRunning).toBe(false);
  });

  it("reports a file it cannot read", async () => {
    const source = new RecordingSource(new Uint8Array(40));
    const sink = new CollectingSink();
    source.open(sink);
    await until(() => source.status === "error", "the error");
    expect(source.error).toMatch(/recording/);
    source.close();
  });
});
