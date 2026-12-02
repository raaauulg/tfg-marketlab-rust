// Decoder of `mlf/1` messages: MessagePack map → typed message.

import { decode as unpack } from "@msgpack/msgpack";
import { bytesToColumn, splitSuffix } from "./columns";
import {
  PROTO_VERSION,
  ProtocolError,
  type AckMessage,
  type EventMessage,
  type FrameMessage,
  type HelloMessage,
  type ServerMessage,
} from "./types";

// This is the decoding boundary: what comes out of MessagePack is untyped until it has been checked.
type Raw = Record<string, any>;

function isMap(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

/**
 * Replaces, in place and recursively, every `name_<type>` binary field by a typed array under `name`.
 * Keys without a numeric suffix are left as they are, so unknown fields survive untouched.
 */
function liftColumns(map: Raw): Raw {
  for (const key of Object.keys(map)) {
    const value = map[key];
    if (value instanceof Uint8Array) {
      const split = splitSuffix(key);
      if (split) {
        delete map[key];
        map[split[0]] = bytesToColumn(value, split[1], key);
      }
    } else if (isMap(value)) {
      liftColumns(value);
    } else if (Array.isArray(value)) {
      for (const item of value) if (isMap(item)) liftColumns(item);
    }
  }
  return map;
}

function requireColumns(block: Raw | undefined, name: string, keys: readonly string[], length?: number): number {
  if (block === undefined) return 0;
  if (!isMap(block)) throw new ProtocolError(`frame.${name} is not a map`);
  let rows = length ?? -1;
  for (const key of keys) {
    const column = block[key];
    if (!ArrayBuffer.isView(column)) throw new ProtocolError(`frame.${name}.${key} is missing`);
    const n = (column as unknown as ArrayLike<number>).length;
    if (rows < 0) rows = n;
    else if (n !== rows) throw new ProtocolError(`frame.${name}.${key} has ${n} rows, expected ${rows}`);
  }
  return rows;
}

function checkFrame(raw: Raw): FrameMessage {
  if (!Number.isInteger(raw.feed) || !Number.isInteger(raw.q0) || !Number.isInteger(raw.n) || raw.n < 1) {
    throw new ProtocolError("frame without feed, q0 or n");
  }
  if (raw.inst !== undefined && !(Number.isInteger(raw.inst) && raw.inst >= 0)) throw new ProtocolError("frame with a malformed inst");
  liftColumns(raw);
  requireColumns(raw.l1, "l1", ["bb", "bq", "ba", "aq"], raw.n);
  if (raw.book !== undefined) {
    requireColumns(raw.book, "book", ["k", "s", "p", "q"]);
    raw.book.key = raw.book.key === true;
  }
  requireColumns(raw.tr, "tr", ["ts", "p", "q", "a", "tg", "mg", "pb", "pa", "fl"]);
  requireColumns(raw.ref, "ref", ["ts", "p", "s"]);
  requireColumns(raw.flow, "flow", ["k", "g", "kind", "c"]);
  if (raw.slow !== undefined) {
    if (!isMap(raw.slow)) throw new ProtocolError("frame.slow is not a map");
    const agents = requireColumns(raw.slow.acct, "slow.acct", ["quote", "base", "mkr", "tkr"]);
    // Optional, and together: recordings written before the columns existed have no `feeq` / `feeb`.
    const acct = raw.slow.acct;
    if (acct !== undefined && (acct.feeq !== undefined || acct.feeb !== undefined)) requireColumns(acct, "slow.acct", ["feeq", "feeb"], agents);
    requireColumns(raw.slow.lat, "slow.lat", ["g", "dir", "bin", "c"]);
    requireColumns(raw.slow.own, "slow.own", ["s", "p", "g", "q"]);
  }
  return raw as FrameMessage;
}

function validInstruments(list: unknown): boolean {
  if (!Array.isArray(list) || list.length === 0) return false;
  const seen = new Set<number>();
  for (const item of list) {
    if (!isMap(item) || !Number.isInteger(item.inst) || item.inst < 0 || seen.has(item.inst)) return false;
    if (typeof item.symbol !== "string" || !(item.tick_size > 0) || !Number.isFinite(item.price_base)) return false;
    if (item.calendar !== undefined && !(isMap(item.calendar) && Array.isArray(item.calendar.sessions))) return false;
    seen.add(item.inst);
  }
  return seen.has(0);
}

function checkHello(raw: Raw): HelloMessage {
  if (raw.proto !== PROTO_VERSION) throw new ProtocolError(`unsupported protocol version ${String(raw.proto)}`);
  const session = raw.session;
  if (!isMap(session) || !Array.isArray(session.feeds) || !(session.quantum_ns > 0)) {
    throw new ProtocolError("hello without a session description");
  }
  for (const feed of session.feeds) {
    if (!isMap(feed) || !Number.isInteger(feed.feed) || !(feed.tick_size > 0) || !(feed.lot_size > 0)) {
      throw new ProtocolError("hello with a malformed feed description");
    }
    // Optional: a basis that is not a finite number is treated as absent.
    if ("ref_base_ticks" in feed && !(typeof feed.ref_base_ticks === "number" && Number.isFinite(feed.ref_base_ticks))) {
      delete feed.ref_base_ticks;
    }
    // Optional (draft 7): a list of instruments that cannot be used is treated as absent (derived from the feed).
    if ("instruments" in feed && !validInstruments(feed.instruments)) delete feed.instruments;
  }
  return raw as HelloMessage;
}

/**
 * Decodes one message. Typed arrays in the result may alias `bytes` (see `bytesToColumn`): consume the
 * message before the buffer is reused.
 */
export function decodeMessage(bytes: Uint8Array): ServerMessage {
  const raw: unknown = unpack(bytes);
  if (!isMap(raw) || typeof raw.t !== "string") throw new ProtocolError("message is not a map with a type");
  switch (raw.t) {
    case "f":
      return checkFrame(raw);
    case "hello":
      return checkHello(raw);
    case "ev":
      return liftColumns(raw) as EventMessage;
    case "ack":
      return raw as AckMessage;
    default:
      throw new ProtocolError(`unknown message type ${raw.t}`);
  }
}
