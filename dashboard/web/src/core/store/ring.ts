// Fixed-capacity history buffers.

/**
 * A ring of float64 values that can hand out any window of its retained history as one contiguous view.
 *
 * Every value is written twice, `capacity` slots apart, so a window never wraps: plotting code gets a
 * `subarray` and no copy is made per paint. Values are addressed by their absolute index (0 for the first
 * value ever pushed).
 */
export class MirrorRing {
  readonly capacity: number;
  private readonly buf: Float64Array;
  private count = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
    this.capacity = capacity;
    this.buf = new Float64Array(capacity * 2);
  }

  /** Number of values pushed so far (also the absolute index of the next value). */
  get total(): number {
    return this.count;
  }

  /** Number of values still retained. */
  get length(): number {
    return Math.min(this.count, this.capacity);
  }

  /** Absolute index of the oldest retained value. */
  get first(): number {
    return Math.max(0, this.count - this.capacity);
  }

  get byteLength(): number {
    return this.buf.byteLength;
  }

  push(value: number): void {
    const i = this.count % this.capacity;
    this.buf[i] = value;
    this.buf[i + this.capacity] = value;
    this.count++;
  }

  /** Overwrites the most recent value. */
  setLast(value: number): void {
    if (this.count === 0) throw new RangeError("ring is empty");
    const i = (this.count - 1) % this.capacity;
    this.buf[i] = value;
    this.buf[i + this.capacity] = value;
  }

  /** The value at an absolute index; the index must still be retained. */
  at(index: number): number {
    return this.buf[index % this.capacity];
  }

  last(): number {
    return this.count === 0 ? Number.NaN : this.buf[(this.count - 1) % this.capacity];
  }

  /** View of the absolute index range `[from, to)`, oldest first. Valid until the next `push`. */
  range(from: number, to: number): Float64Array {
    const lo = Math.max(from, this.first);
    const hi = Math.min(to, this.count);
    if (hi <= lo) return this.buf.subarray(0, 0);
    const start = lo % this.capacity;
    return this.buf.subarray(start, start + (hi - lo));
  }

  /** View of the last `n` values, oldest first. Valid until the next `push`. */
  tail(n: number): Float64Array {
    return this.range(this.count - n, this.count);
  }

  clear(): void {
    this.count = 0;
  }
}

/** Smallest power of two that is not below `n`. */
export function ceilPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}
