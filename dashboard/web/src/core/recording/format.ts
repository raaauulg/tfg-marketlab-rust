// The recording format (`.mlrec`), as laid out in the protocol, §4:
//
//   magic "MLREC1\n"
//   u32 header_len, header (JSON): { proto, hello, index: [[q0, offset, length], …], stats }
//   chunks: each one a gzip member holding consecutive messages, each prefixed by a u32 length
//
// What the protocol leaves open is settled here, in one place:
//   - every u32 is little-endian, like the numeric columns;
//   - `offset` and `length` of an index entry are bytes of the compressed chunk. The writer counts offsets from
//     the first byte after the header, so the header can be written last without moving anything. The reader
//     also takes offsets counted from the start of the file: an offset of the first entry that is at least
//     the size of magic plus header can only be that;
//   - `q0` of an index entry is the first quantum of the first frame of the chunk;
//   - the header may carry `end_q`, one past the last quantum of the recording; without it the reader finds it
//     out from the last chunk.

import type { HelloMessage } from "../protocol";

export const RECORDING_MAGIC = "MLREC1\n";
/** Bytes before the header: the magic and the u32 length of the header. */
export const RECORDING_PREAMBLE = RECORDING_MAGIC.length + 4;
/** Simulated time one chunk covers, about. */
export const DEFAULT_CHUNK_NS = 10_000_000_000;

/** `[q0, offset, length]`. */
export type RecordingIndexRow = [number, number, number];

export interface RecordingHeader {
  proto: number;
  hello: HelloMessage;
  index: RecordingIndexRow[];
  /** Per series, the quantiles needed for relative alert thresholds. */
  stats?: unknown;
  /** One past the last quantum of the recording. */
  end_q?: number;
  [key: string]: unknown;
}

/** One chunk of a recording: where its compressed bytes are in the file and the quantum it starts at. */
export interface RecordingChunk {
  q0: number;
  /** Offset from the start of the file. */
  offset: number;
  length: number;
}

export class RecordingError extends Error {
  override name = "RecordingError";
}

export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
  try {
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (error) {
    throw new RecordingError(`a chunk could not be decompressed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
