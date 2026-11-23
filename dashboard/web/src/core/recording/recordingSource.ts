// A recording (`.mlrec`) as a feed source: it plays the recorded messages back at the pace asked for, can be
// paused, stepped and moved to any instant (`seek`). Only the header and the chunks that are played are read,
// so a recording served over HTTP starts at once whatever its length.

import { peekMessage, type MessageEnvelope } from "../protocol";
import type { FeedSink, FeedSource, SourceBackfill, SourceCapabilities, SourceStatus } from "../sources/types";
import { blobSource, bufferSource, urlSource, type ByteSource, type FetchLike } from "./bytes";
import { RecordingReader } from "./reader";

/** Frames per wall second when the playback runs faster than real time. */
const FAST_FRAME_RATE = 20;
/** Messages delivered and not yet applied by the page beyond which the playback waits for it. */
const MAX_PENDING = 64;

export type RecordingInput = string | Blob | ArrayBuffer | Uint8Array | ByteSource;

export interface RecordingSourceOptions {
  /** Pacing factor at the start. */
  speed: number;
  /** Stay paused once the recording is open. */
  startPaused: boolean;
  /** Instant to start at, in ns of session time; the start of the recording by default. */
  startNs: number;
  /** Clock, in ms. */
  now: () => number;
  /** Repeating timer; replaceable in tests (return a function that stops it). */
  every: (ms: number, run: () => void) => () => void;
  /** `fetch` for a recording given by URL. */
  fetch?: FetchLike;
}

interface Queued {
  bytes: Uint8Array;
  envelope: MessageEnvelope;
}

function byteSourceOf(input: RecordingInput, fetchLike?: FetchLike): ByteSource {
  if (typeof input === "string") return urlSource(input, fetchLike);
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) return bufferSource(input);
  if (typeof Blob !== "undefined" && input instanceof Blob) return blobSource(input);
  return input as ByteSource;
}

export class RecordingSource implements FeedSource {
  readonly kind = "recording";
  readonly capabilities: SourceCapabilities = { pause: true, step: true, speeds: [1, 5, 20, 100], seek: true, inject: false };
  status: SourceStatus = "idle";
  speed = 1;
  error: string | null = null;
  backfill: SourceBackfill | null = null;
  /** The open recording; null until `open` has read its header. */
  reader: RecordingReader | null = null;

  private readonly input: ByteSource;
  private readonly options: RecordingSourceOptions;
  private sink: FeedSink | null = null;
  private stopTimer: (() => void) | null = null;
  private lastTick = 0;
  /** Bumped by every jump and by `close`: chunks that arrive for an older generation are thrown away. */
  private generation = 0;
  private queue: Queued[] = [];
  private head = 0;
  private nextChunk = 0;
  private loading = false;
  /** Playback position, in quanta (fractional): every frame that ends at or before it has been delivered. */
  private playheadQ = 0;
  /** End of the last frame delivered, in quanta. */
  private deliveredQ = 0;
  /**
   * Target of the last step, in quanta. While paused, a frame that starts before it is delivered whole even if it
   * ends after it: a step always delivers at least one frame, however many quanta the frames hold.
   */
  private stepQ = 0;

  constructor(input: RecordingInput, options: Partial<RecordingSourceOptions> = {}) {
    this.options = {
      speed: options.speed ?? 1,
      startPaused: options.startPaused ?? false,
      startNs: options.startNs ?? -1,
      now: options.now ?? (() => performance.now()),
      every:
        options.every ??
        ((ms, run) => {
          const timer = setInterval(run, ms);
          return () => clearInterval(timer);
        }),
      fetch: options.fetch,
    };
    this.input = byteSourceOf(input, options.fetch);
    if (this.capabilities.speeds.includes(this.options.speed)) this.speed = this.options.speed;
  }

  /** Session time of the first quantum of the recording and its length, in ns (0 until it is open). */
  get startNs(): number {
    return this.reader ? this.reader.firstQ * this.reader.quantumNs : 0;
  }

  get durationNs(): number {
    return this.reader?.durationNs ?? 0;
  }

  /** Session time up to which the recording has been delivered, in ns. */
  get positionNs(): number {
    return this.reader ? this.deliveredQ * this.reader.quantumNs : 0;
  }

  open(sink: FeedSink): void {
    this.sink = sink;
    const generation = ++this.generation;
    this.setStatus("connecting");
    RecordingReader.open(this.input).then(
      (reader) => {
        if (generation !== this.generation || !this.sink) return;
        this.reader = reader;
        this.sink.message(reader.helloBytes());
        const startQ =
          this.options.startNs >= 0 ? Math.floor(this.options.startNs / reader.quantumNs) : reader.firstQ;
        this.status = this.options.startPaused ? "paused" : "playing";
        this.jump(startQ, false);
        if (this.status === "playing") this.startTimer();
        this.sink.status(this.status);
      },
      (error: unknown) => this.fail(error),
    );
  }

  close(): void {
    this.generation++;
    this.stop();
    this.sink = null;
    this.queue = [];
    this.head = 0;
    this.backfill = null;
    this.status = "idle";
  }

  play(): void {
    if (!this.sink || !this.reader || this.status === "playing" || this.status === "error") return;
    if (this.status === "finished") this.jump(this.reader.firstQ, true);
    this.setStatus("playing");
    this.startTimer();
  }

  pause(): void {
    if (this.status !== "playing") return;
    this.stop();
    this.setStatus("paused");
  }

  setSpeed(x: number): void {
    this.speed = x > 0 ? x : 1;
    if (this.status === "playing") this.startTimer();
    this.sink?.status(this.status);
  }

  step(quanta: number): void {
    if (this.status !== "paused") return;
    // Counted from what was delivered: with frames of several quanta the playhead may lie inside the next frame.
    this.playheadQ = Math.max(this.playheadQ, this.deliveredQ) + Math.max(1, Math.floor(quanta));
    this.stepQ = this.playheadQ;
    this.pump();
  }

  /**
   * Moves the playback to `tNs`: from the chunk that holds it, starting with its key frame. With `prerollNs`
   * the delivery starts at the chunk that holds `tNs − prerollNs`, so the history the charts show before the
   * new instant is filled at once (the visible window after a jump).
   */
  seek(tNs: number, prerollNs = 0): void {
    const reader = this.reader;
    if (!reader || !this.sink) return;
    const q = Math.max(reader.firstQ, Math.min(reader.endQ, Math.floor(tNs / reader.quantumNs)));
    const fromQ = Math.max(reader.firstQ, q - Math.max(0, Math.round(prerollNs / reader.quantumNs)));
    if (this.status === "finished") this.status = "paused";
    this.jump(q, true, fromQ);
    if (this.status === "playing") this.startTimer();
    this.sink.status(this.status);
  }

  /** Advances the playhead by the wall time elapsed and delivers what became due (the timer calls it). */
  tick(): void {
    const reader = this.reader;
    if (!reader || this.status !== "playing") return;
    const now = this.options.now();
    const elapsedMs = now - this.lastTick;
    this.lastTick = now;
    // The page is behind: hold the playhead instead of piling messages on it.
    if ((this.sink?.pending ?? 0) > MAX_PENDING) return;
    this.playheadQ += ((elapsedMs / 1000) * this.speed * 1e9) / reader.quantumNs;
    this.pump();
  }

  /** Restarts the playback at quantum `q`, delivering at once what lies between the chunk of `fromQ` and `q`. */
  private jump(q: number, discontinuous: boolean, fromQ = q): void {
    const reader = this.reader!;
    this.generation++;
    this.queue = [];
    this.head = 0;
    this.loading = false;
    const chunk = reader.chunkOf(Math.min(q, fromQ));
    this.nextChunk = chunk;
    const from = reader.chunks[chunk]?.q0 ?? q;
    this.deliveredQ = from;
    this.playheadQ = q;
    this.stepQ = 0;
    this.backfill = q > from ? { fromQ: from, toQ: q } : null;
    if (discontinuous) this.sink?.discontinuity();
    this.load();
  }

  /** Delivers every message up to the playhead, and asks for the next chunk when the queue runs low. */
  private pump(): void {
    const sink = this.sink;
    const reader = this.reader;
    if (!sink || !reader) return;
    let waiting = false;
    while (this.head < this.queue.length) {
      const item = this.queue[this.head];
      const envelope = item.envelope;
      if (envelope.t === "f") {
        const end = envelope.q0 + envelope.n;
        if (end > this.playheadQ + 1e-9) {
          if (this.status !== "paused" || envelope.q0 >= this.stepQ - 1e-9) {
            waiting = true;
            break;
          }
          // A step that ends inside this frame: the whole frame is delivered and the playhead moves to its end.
          this.playheadQ = end;
        }
        this.deliveredQ = Math.max(this.deliveredQ, end);
      }
      this.queue[this.head++] = EMPTY_ITEM;
      sink.message(item.bytes);
    }
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    }
    if (this.backfill && (waiting || this.deliveredQ >= this.backfill.toQ)) {
      this.backfill = null;
      sink.status(this.status);
    }
    const remaining = this.queue.length - this.head;
    if (remaining === 0 && this.nextChunk >= reader.chunks.length && !this.loading) {
      this.deliveredQ = Math.max(this.deliveredQ, Math.min(this.playheadQ, reader.endQ));
      if (this.status === "playing" || this.status === "paused") {
        this.stop();
        this.setStatus("finished");
      }
      return;
    }
    if (remaining === 0 && !waiting && this.status === "playing") {
      // Starved while playing: the playhead waits for the chunk instead of running ahead of the data. A step
      // asked for while paused is kept, and delivered when the chunk arrives.
      this.playheadQ = Math.min(this.playheadQ, Math.max(this.deliveredQ, this.backfill?.toQ ?? 0));
    }
    // Keep about one chunk ahead of the playhead.
    if (remaining < 64) this.load();
  }

  private load(): void {
    const reader = this.reader;
    if (!reader || this.loading || this.nextChunk >= reader.chunks.length) return;
    const generation = this.generation;
    const index = this.nextChunk++;
    this.loading = true;
    reader.chunk(index).then(
      (messages) => {
        if (generation !== this.generation) return;
        this.loading = false;
        try {
          for (const bytes of messages) this.queue.push({ bytes, envelope: peekMessage(bytes) });
          this.pump();
        } catch (error) {
          // A message that cannot be read stops the playback with its reason, instead of leaving it "playing".
          this.fail(error);
        }
      },
      (error: unknown) => {
        if (generation === this.generation) this.fail(error);
      },
    );
  }

  private startTimer(): void {
    this.stop();
    const reader = this.reader;
    if (!reader) return;
    const quantumMs = reader.quantumNs / 1e6;
    const periodMs = this.speed > 1 ? 1000 / FAST_FRAME_RATE : quantumMs / this.speed;
    this.lastTick = this.options.now();
    this.stopTimer = this.options.every(periodMs, () => this.tick());
  }

  private stop(): void {
    this.stopTimer?.();
    this.stopTimer = null;
  }

  private fail(error: unknown): void {
    this.stop();
    this.error = error instanceof Error ? error.message : String(error);
    this.setStatus("error");
  }

  private setStatus(status: SourceStatus): void {
    this.status = status;
    this.sink?.status(status);
  }
}

const EMPTY_ITEM: Queued = { bytes: new Uint8Array(0), envelope: { t: "", feed: -1, q0: -1, n: 0, key: false } };
