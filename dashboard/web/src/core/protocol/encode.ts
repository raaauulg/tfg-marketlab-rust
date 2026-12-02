// Encoder of `mlf/1` messages. The browser only needs it for the synthetic source, the recordings it writes
// itself and the tests; it is the exact inverse of `decodeMessage`.

import { encode as pack } from "@msgpack/msgpack";
import { columnToBytes, suffixOf, type NumericArray } from "./columns";
import type { ServerMessage } from "./types";

function isTypedArray(value: unknown): value is NumericArray {
  return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

function lowerColumns(value: unknown): unknown {
  if (isTypedArray(value) || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(lowerColumns);
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (isTypedArray(field)) out[key + suffixOf(field)] = columnToBytes(field);
    else out[key] = lowerColumns(field);
  }
  return out;
}

/** Encodes one message as a MessagePack map with binary numeric columns. */
export function encodeMessage(message: ServerMessage): Uint8Array {
  return pack(lowerColumns(message));
}
