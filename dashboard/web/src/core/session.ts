// A feed session: one source, the decoder and one store per feed.

import { decodeMessage, type HelloMessage, type ServerMessage } from "./protocol";
import type { FeedSink, FeedSource, SourceStatus } from "./sources";
import { FeedStore, type FeedStoreOptions } from "./store";

/** Cost of one incoming message, for the benchmark mode and the status readout. */
export interface MessageSample {
  bytes: number;
  quanta: number;
  decodeMs: number;
  applyMs: number;
}

export interface SessionTotals {
  messages: number;
  frames: number;
  quanta: number;
  bytes: number;
  decodeMs: number;
  applyMs: number;
}

export class FeedSession implements FeedSink {
  readonly source: FeedSource;
  hello: HelloMessage | null = null;
  readonly stores = new Map<number, FeedStore>();
  readonly totals: SessionTotals = { messages: 0, frames: 0, quanta: 0, bytes: 0, decodeMs: 0, applyMs: 0 };
  /** Called after every frame with what it cost. */
  onSample: ((sample: MessageSample) => void) | null = null;
  /** Called when the session description or the status of the source changes. */
  onChange: (() => void) | null = null;
  /** Called with the messages that are not frames (events, acknowledgements). */
  onMessage: ((message: ServerMessage) => void) | null = null;

  private readonly storeOptions: Partial<FeedStoreOptions>;
  private readonly sample: MessageSample = { bytes: 0, quanta: 0, decodeMs: 0, applyMs: 0 };

  constructor(source: FeedSource, storeOptions: Partial<FeedStoreOptions> = {}) {
    this.source = source;
    this.storeOptions = storeOptions;
  }

  open(): void {
    this.source.open(this);
  }

  close(): void {
    this.source.close();
  }

  get sourceStatus(): SourceStatus {
    return this.source.status;
  }

  /** The store of a feed; the first feed of the session by default. */
  store(feed?: number): FeedStore | null {
    if (feed !== undefined) return this.stores.get(feed) ?? null;
    for (const store of this.stores.values()) return store;
    return null;
  }

  message(bytes: Uint8Array): void {
    const t0 = performance.now();
    const message = decodeMessage(bytes);
    const t1 = performance.now();
    const totals = this.totals;
    totals.messages++;
    totals.bytes += bytes.byteLength;
    totals.decodeMs += t1 - t0;
    if (message.t === "f") {
      const store = this.stores.get(message.feed);
      if (!store) return;
      store.applyFrame(message, t1);
      const t2 = performance.now();
      totals.frames++;
      totals.quanta += message.n;
      totals.applyMs += t2 - t1;
      if (this.onSample) {
        const sample = this.sample;
        sample.bytes = bytes.byteLength;
        sample.quanta = message.n;
        sample.decodeMs = t1 - t0;
        sample.applyMs = t2 - t1;
        this.onSample(sample);
      }
      return;
    }
    if (message.t === "hello") {
      this.hello = message;
      this.stores.clear();
      for (const feed of message.session.feeds) {
        this.stores.set(feed.feed, new FeedStore(feed, message.session.quantum_ns, this.storeOptions));
      }
      this.onChange?.();
      return;
    }
    this.onMessage?.(message);
  }

  status(_status: SourceStatus): void {
    this.onChange?.();
  }
}
