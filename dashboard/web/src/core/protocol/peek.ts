// A look at the envelope of an encoded message without decoding it: its type and, for a frame, its feed, its
// quanta and whether it is a key frame. Sources use it to pace and to check continuity; the full decoding is
// done once, by the session.

import { ProtocolError } from "./types";

export interface MessageEnvelope {
  /** Message type (`hello`, `f`, `ev`, `ack`). */
  t: string;
  /** For a frame: its feed, first quantum and number of quanta; -1 otherwise. */
  feed: number;
  /** For a frame: its instrument (draft 7; 0 when absent). */
  inst?: number;
  q0: number;
  n: number;
  /** For a frame: whether it is a key frame. */
  key: boolean;
}

/** A cursor over MessagePack bytes that reads the few types an envelope needs and skips everything else. */
class Reader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  at = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private need(count: number): void {
    if (this.at + count > this.bytes.length) throw new ProtocolError("truncated message");
  }

  private u8(): number {
    this.need(1);
    return this.bytes[this.at++];
  }

  private u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.at);
    this.at += 2;
    return value;
  }

  private u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.at);
    this.at += 4;
    return value;
  }

  /** Number of entries of the map that starts here, or -1 when the value is not a map (nothing is consumed). */
  mapHeader(): number {
    this.need(1);
    const b = this.bytes[this.at];
    if (b >= 0x80 && b <= 0x8f) {
      this.at++;
      return b & 0x0f;
    }
    if (b === 0xde) {
      this.at++;
      return this.u16();
    }
    if (b === 0xdf) {
      this.at++;
      return this.u32();
    }
    return -1;
  }

  /** The string that starts here, or null (after skipping the value) when it is not a string. */
  str(): string | null {
    this.need(1);
    const b = this.bytes[this.at];
    let length: number;
    if (b >= 0xa0 && b <= 0xbf) {
      this.at++;
      length = b & 0x1f;
    } else if (b === 0xd9) {
      this.at++;
      length = this.u8();
    } else if (b === 0xda) {
      this.at++;
      length = this.u16();
    } else if (b === 0xdb) {
      this.at++;
      length = this.u32();
    } else {
      this.skip();
      return null;
    }
    this.need(length);
    let out = "";
    // Keys and types are short ASCII strings.
    for (let i = 0; i < length; i++) out += String.fromCharCode(this.bytes[this.at + i]);
    this.at += length;
    return out;
  }

  /** The number or boolean that starts here; NaN (after skipping the value) for anything else. */
  scalar(): number {
    this.need(1);
    const b = this.bytes[this.at];
    if (b <= 0x7f) {
      this.at++;
      return b;
    }
    if (b >= 0xe0) {
      this.at++;
      return b - 0x100;
    }
    const view = this.view;
    const take = (size: number, read: (at: number) => number): number => {
      this.at++;
      this.need(size);
      const value = read(this.at);
      this.at += size;
      return value;
    };
    switch (b) {
      case 0xc2:
        this.at++;
        return 0;
      case 0xc3:
        this.at++;
        return 1;
      case 0xca:
        return take(4, (at) => view.getFloat32(at));
      case 0xcb:
        return take(8, (at) => view.getFloat64(at));
      case 0xcc:
        return take(1, (at) => view.getUint8(at));
      case 0xcd:
        return take(2, (at) => view.getUint16(at));
      case 0xce:
        return take(4, (at) => view.getUint32(at));
      case 0xcf:
        return take(8, (at) => Number(view.getBigUint64(at)));
      case 0xd0:
        return take(1, (at) => view.getInt8(at));
      case 0xd1:
        return take(2, (at) => view.getInt16(at));
      case 0xd2:
        return take(4, (at) => view.getInt32(at));
      case 0xd3:
        return take(8, (at) => Number(view.getBigInt64(at)));
      default:
        this.skip();
        return Number.NaN;
    }
  }

  /** Skips one value of any type. */
  skip(): void {
    const b = this.u8();
    if (b <= 0x7f || b >= 0xe0 || b === 0xc0 || b === 0xc2 || b === 0xc3) return;
    if (b >= 0xa0 && b <= 0xbf) return this.advance(b & 0x1f);
    if (b >= 0x90 && b <= 0x9f) return this.skipMany(b & 0x0f);
    if (b >= 0x80 && b <= 0x8f) return this.skipMany((b & 0x0f) * 2);
    switch (b) {
      case 0xc4:
      case 0xd9:
        return this.advance(this.u8());
      case 0xc5:
      case 0xda:
        return this.advance(this.u16());
      case 0xc6:
      case 0xdb:
        return this.advance(this.u32());
      case 0xc7:
        return this.advance(this.u8() + 1);
      case 0xc8:
        return this.advance(this.u16() + 1);
      case 0xc9:
        return this.advance(this.u32() + 1);
      case 0xca:
      case 0xce:
      case 0xd2:
        return this.advance(4);
      case 0xcb:
      case 0xcf:
      case 0xd3:
        return this.advance(8);
      case 0xcc:
      case 0xd0:
        return this.advance(1);
      case 0xcd:
      case 0xd1:
        return this.advance(2);
      case 0xd4:
        return this.advance(2);
      case 0xd5:
        return this.advance(3);
      case 0xd6:
        return this.advance(5);
      case 0xd7:
        return this.advance(9);
      case 0xd8:
        return this.advance(17);
      case 0xdc:
        return this.skipMany(this.u16());
      case 0xdd:
        return this.skipMany(this.u32());
      case 0xde:
        return this.skipMany(this.u16() * 2);
      case 0xdf:
        return this.skipMany(this.u32() * 2);
      default:
        throw new ProtocolError(`unexpected MessagePack byte 0x${b.toString(16)}`);
    }
  }

  private advance(count: number): void {
    this.need(count);
    this.at += count;
  }

  private skipMany(count: number): void {
    for (let i = 0; i < count; i++) this.skip();
  }
}

/** Reads the envelope of an encoded message. Throws `ProtocolError` when the bytes are not a message. */
export function peekMessage(bytes: Uint8Array): MessageEnvelope {
  const reader = new Reader(bytes);
  const entries = reader.mapHeader();
  if (entries < 0) throw new ProtocolError("message is not a map with a type");
  const out: MessageEnvelope = { t: "", feed: -1, q0: -1, n: -1, key: false };
  for (let i = 0; i < entries; i++) {
    const key = reader.str();
    if (key === "t") out.t = reader.str() ?? "";
    else if (key === "feed") out.feed = reader.scalar();
    else if (key === "inst") out.inst = reader.scalar();
    else if (key === "q0") out.q0 = reader.scalar();
    else if (key === "n") out.n = reader.scalar();
    else if (key === "book") {
      const fields = reader.mapHeader();
      if (fields < 0) reader.skip();
      for (let j = 0; j < fields; j++) {
        if (reader.str() === "key") out.key = reader.scalar() === 1;
        else reader.skip();
      }
    } else reader.skip();
  }
  if (out.t === "") throw new ProtocolError("message is not a map with a type");
  return out;
}
