// Numeric columns: MessagePack `bin` ⇄ typed array, keyed by the type suffix of the field name.

import { ProtocolError } from "./types";

export type NumericArray =
  | Int8Array
  | Uint8Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array;

interface NumericArrayConstructor {
  new (buffer: ArrayBufferLike, byteOffset: number, length: number): NumericArray;
  readonly BYTES_PER_ELEMENT: number;
}

const SUFFIXES: ReadonlyArray<readonly [string, NumericArrayConstructor]> = [
  ["_i8", Int8Array],
  ["_u8", Uint8Array],
  ["_u16", Uint16Array],
  ["_i32", Int32Array],
  ["_u32", Uint32Array],
  ["_f32", Float32Array],
  ["_f64", Float64Array],
];

const BY_SUFFIX = new Map<string, NumericArrayConstructor>(SUFFIXES);

/** True on every platform the browsers run on today; the slow path below keeps the decoder correct elsewhere. */
export const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Splits `p_i32` into `["p", Int32Array]`; returns null for a key without a numeric suffix. */
export function splitSuffix(key: string): [string, NumericArrayConstructor] | null {
  const at = key.lastIndexOf("_");
  if (at <= 0) return null;
  const ctor = BY_SUFFIX.get(key.slice(at));
  return ctor ? [key.slice(0, at), ctor] : null;
}

/** The wire suffix of a typed array. */
export function suffixOf(values: NumericArray): string {
  for (const [suffix, ctor] of SUFFIXES) {
    if (values instanceof ctor) return suffix;
  }
  throw new ProtocolError("unsupported typed array");
}

function swapBytes(bytes: Uint8Array, size: number): void {
  for (let i = 0; i < bytes.length; i += size) {
    for (let a = i, b = i + size - 1; a < b; a++, b--) {
      const tmp = bytes[a];
      bytes[a] = bytes[b];
      bytes[b] = tmp;
    }
  }
}

/**
 * Turns the bytes of a `bin` into a typed array.
 *
 * No copy is made when the bytes happen to be aligned for the element type (always for 8-bit types); the
 * result then aliases the message buffer and is valid for as long as that buffer is left alone. A misaligned
 * column costs one copy of that column.
 */
export function bytesToColumn(bytes: Uint8Array, ctor: NumericArrayConstructor, key: string): NumericArray {
  const size = ctor.BYTES_PER_ELEMENT;
  if (bytes.byteLength % size !== 0) {
    throw new ProtocolError(`column ${key}: ${bytes.byteLength} bytes is not a multiple of ${size}`);
  }
  const length = bytes.byteLength / size;
  if (size === 1) return new ctor(bytes.buffer, bytes.byteOffset, length);
  if (LITTLE_ENDIAN && bytes.byteOffset % size === 0) return new ctor(bytes.buffer, bytes.byteOffset, length);
  const copy = bytes.slice();
  if (!LITTLE_ENDIAN) swapBytes(copy, size);
  return new ctor(copy.buffer, 0, length);
}

/** The little-endian bytes of a typed array, without a copy on little-endian platforms. */
export function columnToBytes(values: NumericArray): Uint8Array {
  const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  if (LITTLE_ENDIAN || values.BYTES_PER_ELEMENT === 1) return bytes;
  const copy = bytes.slice();
  swapBytes(copy, values.BYTES_PER_ELEMENT);
  return copy;
}
