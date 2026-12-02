// The journal of the book: what it takes to rebuild the full book exactly as it stood at the end of any retained
// quantum, for the panels that show a fixed instant instead of the present.
//
// The store keeps only the book of now. The journal records every level change the book takes, in order (the
// side, the price and the quantity after the change; 0 removes the level), the position of the end of each quantum
// in that record, and every `snapshotEvery` quanta a copy of the whole book. The book at the end of quantum `q` is
// the latest snapshot at or before `q` with the changes recorded after it up to the end of `q` applied in order:
// the same operations, in the same order, that built the live book, so the result is the same book, level by
// level. (Key frames that only repeat what the book holds change nothing and record nothing; the levels a key
// frame drops are recorded as removals.)
//
// Memory is bounded and explicit (`BookJournalOptions`): the record grows by doubling up to `maxRows` changes and
// then keeps the newest ones; snapshots are dropped, oldest first, once their changes are gone or the levels they
// hold pass `maxSnapshotLevels`. What can be rebuilt is what both still cover (`firstQ` … `lastQ`).

import type { Book, BookChangeSink, BookSide } from "./book";

export interface BookJournalOptions {
  /** Most level changes kept (13 bytes each); the oldest go first. */
  maxRows: number;
  /** Quanta between two snapshots of the whole book. */
  snapshotEvery: number;
  /** Most levels held over all the snapshots (12 bytes each). */
  maxSnapshotLevels: number;
  /** Quanta whose end is indexed in the record (8 bytes each). */
  quanta: number;
}

/**
 * About 10 minutes of a busy book at 100 ms (the span of the depth history and of the rewinder) in at most
 * 26 MiB of changes and 24 MiB of snapshots; a quieter book is covered for longer, up to an hour of quanta.
 */
export const DEFAULT_JOURNAL_OPTIONS: BookJournalOptions = {
  maxRows: 1 << 21,
  snapshotEvery: 100,
  maxSnapshotLevels: 1 << 21,
  quanta: 36_000,
};

/** Changes the record starts with room for; it doubles as it fills, up to `maxRows`. */
const INITIAL_ROWS = 1 << 14;

interface Snapshot {
  /** The book at the end of this quantum. */
  q: number;
  /** Absolute index of the first change recorded after it. */
  rowEnd: number;
  bidPrices: Int32Array;
  bidQtys: Float64Array;
  askPrices: Int32Array;
  askQtys: Float64Array;
}

function copySide(side: BookSide): { prices: Int32Array; qtys: Float64Array } {
  return { prices: side.prices.slice(0, side.length), qtys: side.qtys.slice(0, side.length) };
}

export class BookJournal implements BookChangeSink {
  readonly options: BookJournalOptions;
  /** Bumped when the journal forgets everything (the store started again): a rebuilt book from before is stale. */
  epoch = 0;

  private side = new Int8Array(INITIAL_ROWS);
  private price = new Int32Array(INITIAL_ROWS);
  private qty = new Float64Array(INITIAL_ROWS);
  private mask = INITIAL_ROWS - 1;
  /** Changes recorded so far (absolute index of the next one). */
  private rows = 0;
  /** Absolute index, in the record, of the end of each indexed quantum; quantum `q` lives in slot `q % quanta`. */
  private readonly ends: Float64Array;
  /** First quantum recorded since the journal started, and one past the last one; -1 before the first. */
  private startQ = -1;
  private nextQ = -1;
  private readonly snapshots: Snapshot[] = [];
  private snapshotLevels = 0;

  constructor(options: Partial<BookJournalOptions> = {}) {
    this.options = { ...DEFAULT_JOURNAL_OPTIONS, ...options };
    if (this.options.maxRows < INITIAL_ROWS || (this.options.maxRows & (this.options.maxRows - 1)) !== 0) {
      throw new RangeError(`maxRows must be a power of two of at least ${INITIAL_ROWS}`);
    }
    this.ends = new Float64Array(this.options.quanta);
  }

  /** Records one change of a level (called by the book). */
  record(side: number, price: number, qty: number): void {
    if (this.rows - this.oldestRow >= this.side.length) this.grow();
    const at = this.rows & this.mask;
    this.side[at] = side;
    this.price[at] = price;
    this.qty[at] = qty;
    this.rows++;
  }

  /** Closes quantum `q`: the changes recorded since the previous one are its own. `book` is the book at its end. */
  endQuantum(q: number, book: Book): void {
    if (this.nextQ < 0 || q !== this.nextQ) {
      // The first quantum, or a quantum that does not follow (the store jumped without telling): start over from
      // the book as it stands.
      this.startQ = q;
      this.snapshots.length = 0;
      this.snapshotLevels = 0;
    }
    this.ends[q % this.ends.length] = this.rows;
    this.nextQ = q + 1;
    const last = this.snapshots[this.snapshots.length - 1];
    // A burst of changes takes a snapshot early, so the changes after the latest one are never overwritten.
    if (!last || q - last.q >= this.options.snapshotEvery || this.rows - last.rowEnd >= this.options.maxRows / 4) this.snapshot(q, book);
    this.prune();
  }

  /** Forgets everything; the next quantum closed starts the journal again. */
  reset(): void {
    this.rows = 0;
    this.startQ = -1;
    this.nextQ = -1;
    this.snapshots.length = 0;
    this.snapshotLevels = 0;
    this.epoch++;
  }

  /** First quantum whose book can be rebuilt, or -1 when none can. */
  get firstQ(): number {
    const first = this.snapshots[0];
    return first ? Math.max(first.q, this.oldestIndexedQ) : -1;
  }

  /** Last quantum whose book can be rebuilt (the latest one closed), or -1. */
  get lastQ(): number {
    return this.snapshots.length > 0 ? this.nextQ - 1 : -1;
  }

  /** Changes and snapshots held, and the room they have, in bytes. */
  get byteLength(): number {
    let snapshots = 0;
    for (const s of this.snapshots) snapshots += s.bidPrices.byteLength + s.bidQtys.byteLength + s.askPrices.byteLength + s.askQtys.byteLength;
    return this.side.byteLength + this.price.byteLength + this.qty.byteLength + this.ends.byteLength + snapshots;
  }

  /** Levels held by the snapshots. */
  get heldSnapshotLevels(): number {
    return this.snapshotLevels;
  }

  /**
   * Rebuilds into `out` the book at the end of quantum `q`. Returns false, and leaves `out` alone, when `q` is not
   * retained (see `firstQ` and `lastQ`). `out` is rebuilt without touching its change log.
   */
  bookAt(q: number, out: Book): boolean {
    const first = this.firstQ;
    if (first < 0 || q < first || q > this.lastQ) return false;
    // The latest snapshot at or before q.
    let lo = 0;
    let hi = this.snapshots.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.snapshots[mid].q <= q) lo = mid;
      else hi = mid - 1;
    }
    const snapshot = this.snapshots[lo];
    if (snapshot.q > q || (q > snapshot.q && snapshot.rowEnd < this.oldestRow)) return false;
    out.clear();
    out.bids.load(snapshot.bidPrices, snapshot.bidQtys);
    out.asks.load(snapshot.askPrices, snapshot.askQtys);
    const end = this.ends[q % this.ends.length];
    const { side, price, qty, mask } = this;
    for (let row = snapshot.rowEnd; row < end; row++) {
      const at = row & mask;
      (side[at] > 0 ? out.bids : out.asks).set(price[at], qty[at]);
    }
    return true;
  }

  /** Absolute index of the oldest change still held. */
  private get oldestRow(): number {
    return Math.max(0, this.rows - this.side.length);
  }

  /** Oldest quantum whose end is still indexed. */
  private get oldestIndexedQ(): number {
    return Math.max(this.startQ, this.nextQ - this.ends.length);
  }

  private snapshot(q: number, book: Book): void {
    const bids = copySide(book.bids);
    const asks = copySide(book.asks);
    this.snapshots.push({ q, rowEnd: this.rows, bidPrices: bids.prices, bidQtys: bids.qtys, askPrices: asks.prices, askQtys: asks.qtys });
    this.snapshotLevels += bids.prices.length + asks.prices.length;
  }

  /**
   * Drops the snapshots that cannot serve any more: those whose changes after them are no longer all held, or
   * whose quantum is no longer indexed, and the oldest ones while the snapshots hold too many levels. The latest
   * snapshot always stays.
   */
  private prune(): void {
    const snapshots = this.snapshots;
    let drop = 0;
    const oldestRow = this.oldestRow;
    const oldestQ = this.oldestIndexedQ;
    let levels = this.snapshotLevels;
    while (drop < snapshots.length - 1) {
      const s = snapshots[drop];
      // A snapshot is still useful while the one after it is not yet the oldest that can serve.
      const next = snapshots[drop + 1];
      const stale = s.rowEnd < oldestRow || next.q <= oldestQ || levels > this.options.maxSnapshotLevels;
      if (!stale) break;
      levels -= s.bidPrices.length + s.askPrices.length;
      drop++;
    }
    if (drop > 0) {
      snapshots.splice(0, drop);
      this.snapshotLevels = levels;
    }
  }

  /** Doubles the record, up to `maxRows`; beyond that the oldest changes are overwritten. */
  private grow(): void {
    const capacity = this.side.length;
    if (capacity >= this.options.maxRows) return;
    const next = capacity * 2;
    const side = new Int8Array(next);
    const price = new Int32Array(next);
    const qty = new Float64Array(next);
    const nextMask = next - 1;
    for (let row = this.oldestRow; row < this.rows; row++) {
      const from = row & this.mask;
      const to = row & nextMask;
      side[to] = this.side[from];
      price[to] = this.price[from];
      qty[to] = this.qty[from];
    }
    this.side = side;
    this.price = price;
    this.qty = qty;
    this.mask = nextMask;
  }
}
