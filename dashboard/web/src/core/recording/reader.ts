// Reader of `.mlrec` recordings: the header and the index up front, the chunks on demand.

import { encodeMessage, peekMessage, PROTO_VERSION, type HelloMessage } from "../protocol";
import type { ByteSource } from "./bytes";
import {
  gunzip,
  RECORDING_MAGIC,
  RECORDING_PREAMBLE,
  RecordingError,
  type RecordingChunk,
  type RecordingHeader,
} from "./format";

/** Bytes read with the first request: enough for the preamble and, nearly always, the whole header. */
const FIRST_READ = 256 * 1024;
const MAX_HEADER = 256 * 1024 * 1024;

/** Splits a decompressed chunk into its messages (views into `chunk`). */
export function splitMessages(chunk: Uint8Array): Uint8Array[] {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const out: Uint8Array[] = [];
  let at = 0;
  while (at < chunk.length) {
    if (at + 4 > chunk.length) throw new RecordingError("a chunk ends in the middle of a message length");
    const length = view.getUint32(at, true);
    at += 4;
    if (at + length > chunk.length) throw new RecordingError("a chunk ends in the middle of a message");
    out.push(chunk.subarray(at, at + length));
    at += length;
  }
  return out;
}

export class RecordingReader {
  readonly header: RecordingHeader;
  readonly hello: HelloMessage;
  readonly quantumNs: number;
  /** The chunks, in order, with offsets from the start of the file. */
  readonly chunks: readonly RecordingChunk[];
  /** First quantum of the recording and one past the last. */
  readonly firstQ: number;
  readonly endQ: number;

  private readonly source: ByteSource;

  private constructor(source: ByteSource, header: RecordingHeader, chunks: RecordingChunk[], endQ: number) {
    this.source = source;
    this.header = header;
    this.hello = header.hello;
    this.quantumNs = header.hello.session.quantum_ns;
    this.chunks = chunks;
    this.firstQ = chunks.length > 0 ? chunks[0].q0 : 0;
    this.endQ = endQ;
  }

  static async open(source: ByteSource): Promise<RecordingReader> {
    const first = await source.read(0, FIRST_READ);
    if (first.length < RECORDING_PREAMBLE) throw new RecordingError("the file is too short to be a recording");
    for (let i = 0; i < RECORDING_MAGIC.length; i++) {
      if (first[i] !== RECORDING_MAGIC.charCodeAt(i)) throw new RecordingError("the file is not a recording (bad magic)");
    }
    const headerLength = new DataView(first.buffer, first.byteOffset, first.byteLength).getUint32(RECORDING_MAGIC.length, true);
    if (headerLength > MAX_HEADER) throw new RecordingError("the header of the recording is implausibly long");
    const dataStart = RECORDING_PREAMBLE + headerLength;
    let headerBytes = first.subarray(RECORDING_PREAMBLE, Math.min(first.length, dataStart));
    if (headerBytes.length < headerLength) {
      const rest = await source.read(RECORDING_PREAMBLE + headerBytes.length, headerLength - headerBytes.length);
      const joined = new Uint8Array(headerLength);
      joined.set(headerBytes);
      joined.set(rest.subarray(0, headerLength - headerBytes.length), headerBytes.length);
      if (headerBytes.length + rest.length < headerLength) throw new RecordingError("the file ends inside its header");
      headerBytes = joined;
    }
    let header: RecordingHeader;
    try {
      header = JSON.parse(new TextDecoder().decode(headerBytes)) as RecordingHeader;
    } catch {
      throw new RecordingError("the header of the recording is not valid JSON");
    }
    if (header === null || typeof header !== "object") throw new RecordingError("the header of the recording is not an object");
    if (header.proto !== PROTO_VERSION) throw new RecordingError(`unsupported protocol version ${String(header.proto)}`);
    const session = header.hello?.session;
    if (!session || !(session.quantum_ns > 0) || !Array.isArray(session.feeds)) {
      throw new RecordingError("the header of the recording has no session description");
    }
    if (!Array.isArray(header.index)) throw new RecordingError("the header of the recording has no index");

    // Offsets count from the end of the header unless they can only be counted from the start of the file.
    const absolute = header.index.length > 0 && header.index[0][1] >= dataStart;
    const base = absolute ? 0 : dataStart;
    const chunks: RecordingChunk[] = [];
    for (const row of header.index) {
      if (!Array.isArray(row) || row.length < 3 || !row.every((value) => Number.isInteger(value) && value >= 0)) {
        throw new RecordingError("the index of the recording is malformed");
      }
      const chunk = { q0: row[0], offset: base + row[1], length: row[2] };
      const previous = chunks[chunks.length - 1];
      if (previous && (chunk.q0 < previous.q0 || chunk.offset < previous.offset + previous.length)) {
        throw new RecordingError("the index of the recording is not in order");
      }
      chunks.push(chunk);
    }

    let endQ = typeof header.end_q === "number" && Number.isInteger(header.end_q) ? header.end_q : -1;
    const reader = new RecordingReader(source, header, chunks, 0);
    if (endQ < 0) {
      endQ = reader.firstQ;
      if (chunks.length > 0) {
        for (const message of await reader.chunk(chunks.length - 1)) {
          const envelope = peekMessage(message);
          if (envelope.t === "f") endQ = Math.max(endQ, envelope.q0 + envelope.n);
        }
      }
    }
    return new RecordingReader(source, header, chunks, endQ);
  }

  /** Length of the recording, in ns of session time, from its first quantum. */
  get durationNs(): number {
    return (this.endQ - this.firstQ) * this.quantumNs;
  }

  /** The `hello` of the recording, encoded as it would arrive from a server. */
  helloBytes(): Uint8Array {
    return encodeMessage(this.hello);
  }

  /** Index of the chunk that holds quantum `q`: the last one that starts at or before it. */
  chunkOf(q: number): number {
    const chunks = this.chunks;
    let lo = 0;
    let hi = chunks.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (chunks[mid].q0 <= q) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(0, lo);
  }

  /** The messages of a chunk, as they were recorded. */
  async chunk(index: number): Promise<Uint8Array[]> {
    const chunk = this.chunks[index];
    if (!chunk) throw new RecordingError(`the recording has no chunk ${index}`);
    const compressed = await this.source.read(chunk.offset, chunk.length);
    if (compressed.length < chunk.length) throw new RecordingError(`the file ends inside chunk ${index}`);
    return splitMessages(await gunzip(compressed));
  }
}
