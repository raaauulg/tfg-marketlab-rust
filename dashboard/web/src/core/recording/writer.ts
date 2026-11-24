// Writer of `.mlrec` recordings. It takes the encoded messages of a session, in order, and cuts them into
// chunks of about ten simulated seconds that start with a key frame of instrument 0 (protocol §2.5, §4): the frames
// of another instrument of the feed follow those of instrument 0 for the same quanta, so a key frame of theirs
// never opens a chunk. Every chunk opens with the `phase` events in force (the last one of every instrument that
// announced one, as it was received), before its key frame, as the server's chunks do: playback that starts at a
// chunk knows the phase without the events before it. With no phase announced nothing is added.

import { decodeMessage, peekMessage, PROTO_VERSION, type HelloMessage } from "../protocol";
import { DEFAULT_CHUNK_NS, gzip, RECORDING_MAGIC, type RecordingHeader, type RecordingIndexRow } from "./format";

export interface RecordingWriterOptions {
  /** Simulated time after which the next key frame starts a new chunk, in ns. */
  chunkNs: number;
}

interface OpenChunk {
  /** First quantum of the first frame of the chunk; -1 until a frame arrives. */
  q0: number;
  /** Feed of the key frame that opened the chunk: a key frame of the same feed closes it. */
  feed: number;
  parts: Uint8Array[];
  bytes: number;
}

export class RecordingWriter {
  readonly hello: HelloMessage;
  /** Messages written and messages left out because they came before the first key frame. */
  messages = 0;
  skipped = 0;

  private readonly chunkQuanta: number;
  private current: OpenChunk | null = null;
  private readonly closed: Array<{ q0: number; compressed: Promise<Uint8Array> }> = [];
  private endQ = -1;
  private finished = false;
  /** The `phase` event in force of every feed and instrument that announced one: its stamp and its bytes. */
  private readonly phases = new Map<string, { ts: number; bytes: Uint8Array }>();

  constructor(hello: HelloMessage, options: Partial<RecordingWriterOptions> = {}) {
    this.hello = hello;
    this.chunkQuanta = Math.max(1, Math.round((options.chunkNs ?? DEFAULT_CHUNK_NS) / hello.session.quantum_ns));
  }

  /** Chunks started so far. */
  get chunks(): number {
    return this.closed.length + (this.current ? 1 : 0);
  }

  /**
   * Adds one encoded message (a frame or an event; a `hello` is not stored, the header carries it). The
   * recording starts at the first key frame: whatever comes before it is left out.
   */
  add(bytes: Uint8Array): void {
    if (this.finished) throw new Error("the recording is already finished");
    const envelope = peekMessage(bytes);
    if (envelope.t === "hello" || envelope.t === "ack") return;
    const frame = envelope.t === "f";
    if (envelope.t === "ev") this.notePhase(bytes);
    let chunk = this.current;
    const opens = frame && envelope.key && (envelope.inst ?? 0) === 0;
    if (opens && (!chunk || (envelope.feed === chunk.feed && envelope.q0 - chunk.q0 >= this.chunkQuanta))) {
      this.closeChunk();
      chunk = this.current = { q0: envelope.q0, feed: envelope.feed, parts: [], bytes: 0 };
      for (const key of [...this.phases.keys()].sort()) this.put(chunk, this.phases.get(key)!.bytes);
    }
    if (!chunk) {
      this.skipped++;
      return;
    }
    this.put(chunk, bytes);
    if (frame) this.endQ = Math.max(this.endQ, envelope.q0 + envelope.n);
  }

  /** Appends one message to a chunk. */
  private put(chunk: OpenChunk, bytes: Uint8Array): void {
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, bytes.length, true);
    // The message is copied: the buffer it came in belongs to someone else.
    chunk.parts.push(prefix, bytes.slice());
    chunk.bytes += 4 + bytes.length;
    this.messages++;
  }

  /**
   * Keeps the `phase` event in force of its instrument: the one with the latest stamp (a repeated one has the stamp
   * of the change and does not displace a later one). After a `jump` the phases start again: the server repeats
   * those in force at the target.
   */
  private notePhase(bytes: Uint8Array): void {
    let event;
    try {
      event = decodeMessage(bytes);
    } catch {
      return;
    }
    if (event.t !== "ev") return;
    if (event.kind === "jump") {
      this.phases.clear();
      return;
    }
    if (event.kind !== "phase" || typeof event.ts !== "number") return;
    const key = `${typeof event.feed === "number" ? event.feed : 0}:${typeof event.inst === "number" ? event.inst : 0}`;
    const known = this.phases.get(key);
    if (!known || event.ts >= known.ts) this.phases.set(key, { ts: event.ts, bytes: bytes.slice() });
  }

  /** Closes the recording and returns the whole file. */
  async finish(stats: unknown = {}): Promise<Uint8Array> {
    this.closeChunk();
    this.finished = true;
    const chunks = await Promise.all(this.closed.map((chunk) => chunk.compressed));
    const index: RecordingIndexRow[] = [];
    let offset = 0;
    for (const [i, chunk] of chunks.entries()) {
      index.push([this.closed[i].q0, offset, chunk.length]);
      offset += chunk.length;
    }
    const header: RecordingHeader = { proto: PROTO_VERSION, hello: this.hello, index, stats };
    if (this.endQ >= 0) header.end_q = this.endQ;
    const headerBytes = new TextEncoder().encode(JSON.stringify(header));
    const magic = RECORDING_MAGIC.length;
    const out = new Uint8Array(magic + 4 + headerBytes.length + offset);
    for (let i = 0; i < magic; i++) out[i] = RECORDING_MAGIC.charCodeAt(i);
    new DataView(out.buffer).setUint32(magic, headerBytes.length, true);
    out.set(headerBytes, magic + 4);
    let at = magic + 4 + headerBytes.length;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  private closeChunk(): void {
    const chunk = this.current;
    this.current = null;
    if (!chunk || chunk.parts.length === 0) return;
    const plain = new Uint8Array(chunk.bytes);
    let at = 0;
    for (const part of chunk.parts) {
      plain.set(part, at);
      at += part.length;
    }
    this.closed.push({ q0: chunk.q0, compressed: gzip(plain) });
  }
}
