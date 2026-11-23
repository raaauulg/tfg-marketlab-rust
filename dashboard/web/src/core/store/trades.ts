// Rings of trades and of reference prints, as parallel typed arrays addressed by sequence number.

import type { RefBlock, TradeBlock } from "../protocol";
import { ceilPow2 } from "./ring";

type Column = Float64Array | Int32Array | Int8Array | Uint8Array;

/** Copies the last `rows` values of `source` into the ring `target`, starting at slot `start`. */
function appendWrapped(target: Column, source: Column, start: number, rows: number): void {
  const from = source.length - rows;
  const head = Math.min(rows, target.length - start);
  target.set(source.subarray(from, from + head), start);
  if (head < rows) target.set(source.subarray(from + head), 0);
}

/** Every trade of the feed, newest last. Row `seq` lives in slot `seq & mask` while it is retained. */
export class TradeRing {
  readonly capacity: number;
  readonly mask: number;
  /** Total number of trades appended so far. */
  count = 0;
  readonly ts: Float64Array;
  readonly p: Int32Array;
  readonly q: Float64Array;
  readonly a: Int8Array;
  readonly tg: Uint8Array;
  readonly mg: Uint8Array;
  readonly pb: Int32Array;
  readonly pa: Int32Array;
  readonly fl: Uint8Array;

  constructor(capacity: number) {
    this.capacity = ceilPow2(capacity);
    this.mask = this.capacity - 1;
    this.ts = new Float64Array(this.capacity);
    this.p = new Int32Array(this.capacity);
    this.q = new Float64Array(this.capacity);
    this.a = new Int8Array(this.capacity);
    this.tg = new Uint8Array(this.capacity);
    this.mg = new Uint8Array(this.capacity);
    this.pb = new Int32Array(this.capacity);
    this.pa = new Int32Array(this.capacity);
    this.fl = new Uint8Array(this.capacity);
  }

  /** Sequence number of the oldest retained trade. */
  get first(): number {
    return Math.max(0, this.count - this.capacity);
  }

  get byteLength(): number {
    return this.capacity * 32;
  }

  append(block: TradeBlock): void {
    const incoming = block.ts.length;
    // A block larger than the ring keeps only its newest rows.
    const rows = Math.min(incoming, this.capacity);
    this.count += incoming - rows;
    const start = this.count & this.mask;
    appendWrapped(this.ts, block.ts, start, rows);
    appendWrapped(this.p, block.p, start, rows);
    appendWrapped(this.q, block.q, start, rows);
    appendWrapped(this.a, block.a, start, rows);
    appendWrapped(this.tg, block.tg, start, rows);
    appendWrapped(this.mg, block.mg, start, rows);
    appendWrapped(this.pb, block.pb, start, rows);
    appendWrapped(this.pa, block.pa, start, rows);
    appendWrapped(this.fl, block.fl, start, rows);
    this.count += rows;
  }

  /** Sequence number of the first retained trade stamped at or after `tsNs` (`count` when there is none). */
  lowerBound(tsNs: number): number {
    let lo = this.first;
    let hi = this.count;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.ts[mid & this.mask] < tsNs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Appends the rows `[from, to)` of a block, one by one (meant for the few trades of one quantum). */
  appendRows(block: TradeBlock, from: number, to: number): void {
    const mask = this.mask;
    let seq = this.count;
    for (let i = from; i < to; i++, seq++) {
      const slot = seq & mask;
      this.ts[slot] = block.ts[i];
      this.p[slot] = block.p[i];
      this.q[slot] = block.q[i];
      this.a[slot] = block.a[i];
      this.tg[slot] = block.tg[i];
      this.mg[slot] = block.mg[i];
      this.pb[slot] = block.pb[i];
      this.pa[slot] = block.pa[i];
      this.fl[slot] = block.fl[i];
    }
    this.count = seq;
  }

  clear(): void {
    this.count = 0;
  }
}

/** Prints of the reference instrument (the perpetual), newest last. */
export class RefRing {
  readonly capacity: number;
  readonly mask: number;
  count = 0;
  readonly ts: Float64Array;
  readonly p: Int32Array;
  readonly s: Int8Array;

  constructor(capacity: number) {
    this.capacity = ceilPow2(capacity);
    this.mask = this.capacity - 1;
    this.ts = new Float64Array(this.capacity);
    this.p = new Int32Array(this.capacity);
    this.s = new Int8Array(this.capacity);
  }

  get first(): number {
    return Math.max(0, this.count - this.capacity);
  }

  get byteLength(): number {
    return this.capacity * 13;
  }

  append(block: RefBlock): void {
    const incoming = block.ts.length;
    const rows = Math.min(incoming, this.capacity);
    this.count += incoming - rows;
    const start = this.count & this.mask;
    appendWrapped(this.ts, block.ts, start, rows);
    appendWrapped(this.p, block.p, start, rows);
    appendWrapped(this.s, block.s, start, rows);
    this.count += rows;
  }

  /** Appends the rows `[from, to)` of a block, one by one (meant for the few prints of one quantum). */
  appendRows(block: RefBlock, from: number, to: number): void {
    const mask = this.mask;
    let seq = this.count;
    for (let i = from; i < to; i++, seq++) {
      const slot = seq & mask;
      this.ts[slot] = block.ts[i];
      this.p[slot] = block.p[i];
      this.s[slot] = block.s[i];
    }
    this.count = seq;
  }

  clear(): void {
    this.count = 0;
  }
}
