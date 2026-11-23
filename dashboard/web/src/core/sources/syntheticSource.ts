// The synthetic market as a feed source: it encodes its frames with MessagePack, exactly as the server
// would, and paces them with a timer.

import { encodeMessage } from "../protocol";
import { SyntheticMarket, type SyntheticOptions } from "./syntheticMarket";
import type { FeedSink, FeedSource, SourceBackfill, SourceCapabilities, SourceStatus } from "./types";

/** Frames per wall second when the session runs faster than real time. */
const FAST_FRAME_RATE = 20;
/** A stalled tab never tries to catch up more than this many quanta at once. */
const MAX_CATCH_UP_QUANTA = 400;
/** Quanta per frame while the history is generated: one simulated second, so every frame has its slow block. */
const PREFILL_FRAME_QUANTA = 10;
/** Wall time spent generating history before yielding to the page, in ms. */
const PREFILL_SLICE_MS = 6;

export interface SyntheticSourceOptions extends Partial<SyntheticOptions> {
  /** Simulated seconds of history delivered, as fast as the page takes them, when the source opens. */
  prefillSeconds?: number;
  /** Start paused instead of playing (after the prefill). */
  startPaused?: boolean;
  speed?: number;
  /** Clock, in ms, and timers; replaceable in tests. */
  now?: () => number;
}

export class SyntheticSource implements FeedSource {
  readonly kind = "synthetic";
  readonly capabilities: SourceCapabilities = { pause: true, step: true, speeds: [1, 5, 20, 100], seek: false, inject: false };
  readonly market: SyntheticMarket;
  status: SourceStatus = "idle";
  speed = 1;
  readonly error = null;
  backfill: SourceBackfill | null = null;

  private sink: FeedSink | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private prefillTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTick = 0;
  /** Quanta owed to the sink, including fractions. */
  private owed = 0;

  private readonly prefillSeconds: number;
  private readonly startPaused: boolean;
  private readonly now: () => number;

  constructor(options: SyntheticSourceOptions = {}) {
    const { prefillSeconds = 0, startPaused = false, speed = 1, now, ...market } = options;
    this.market = new SyntheticMarket(market);
    this.prefillSeconds = prefillSeconds;
    this.startPaused = startPaused;
    this.now = now ?? (() => performance.now());
    if (this.capabilities.speeds.includes(speed)) this.speed = speed;
  }

  open(sink: FeedSink): void {
    this.sink = sink;
    sink.message(encodeMessage(this.market.hello()));
    const { quantumNs, horizonNs } = this.market.options;
    const prefill = Math.min(Math.round((this.prefillSeconds * 1e9) / quantumNs), Math.floor(horizonNs / quantumNs));
    this.setStatus(this.startPaused ? "paused" : "playing");
    if (prefill > 0) {
      this.backfill = { fromQ: 0, toQ: prefill };
      this.prefill();
    } else if (this.status === "playing") {
      this.startTimer();
    }
  }

  close(): void {
    this.stopTimer();
    if (this.prefillTimer !== null) clearTimeout(this.prefillTimer);
    this.prefillTimer = null;
    this.backfill = null;
    this.sink = null;
    this.status = "idle";
  }

  play(): void {
    if (!this.sink || this.status === "playing" || this.status === "finished") return;
    this.setStatus("playing");
    if (!this.backfill) this.startTimer();
  }

  pause(): void {
    if (this.status !== "playing") return;
    this.stopTimer();
    this.setStatus("paused");
  }

  setSpeed(x: number): void {
    this.speed = x > 0 ? x : 1;
    if (this.status === "playing" && !this.backfill) {
      this.stopTimer();
      this.startTimer();
    }
    this.sink?.status(this.status);
  }

  step(quanta: number): void {
    if (this.status !== "paused" || this.backfill) return;
    this.emit(Math.max(1, Math.floor(quanta)), 1);
  }

  /** Quanta per wall second at the current speed. */
  private get quantaPerSecond(): number {
    return (this.speed * 1e9) / this.market.options.quantumNs;
  }

  /** Generates the history a slice at a time, so the page keeps painting while it arrives. */
  private prefill(): void {
    this.prefillTimer = null;
    const span = this.backfill;
    if (!span || !this.sink) return;
    const start = this.now();
    this.market.perf.speed = 0;
    while (this.market.nextQuantum < span.toQ) {
      if (!this.emit(Math.min(PREFILL_FRAME_QUANTA, span.toQ - this.market.nextQuantum), PREFILL_FRAME_QUANTA)) break;
      if (this.now() - start >= PREFILL_SLICE_MS) break;
    }
    if (this.market.nextQuantum < span.toQ && this.status !== "finished") {
      this.prefillTimer = setTimeout(() => this.prefill(), 0);
      return;
    }
    this.backfill = null;
    this.market.perf.speed = this.speed;
    if (this.status === "playing") this.startTimer();
    this.sink.status(this.status);
  }

  private startTimer(): void {
    this.stopTimer();
    const framesPerSecond = this.speed > 1 ? FAST_FRAME_RATE : this.quantaPerSecond;
    this.lastTick = this.now();
    this.owed = 0;
    this.market.perf.speed = this.speed;
    this.market.perf.lagMs = 0;
    this.timer = setInterval(() => this.tick(), 1000 / framesPerSecond);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    const now = this.now();
    const wanted = this.owed + ((now - this.lastTick) / 1000) * this.quantaPerSecond;
    this.owed = Math.min(MAX_CATCH_UP_QUANTA, wanted);
    this.lastTick = now;
    const due = Math.floor(this.owed + 1e-6);
    if (due < 1) return;
    this.owed -= due;
    // What the low-cadence block reports: the pacing asked for unless quanta had to be given up, and how far
    // behind the target the feed is.
    const quantumMs = this.market.options.quantumNs / 1e6;
    this.market.perf.speed = Math.round(Math.min(this.speed, (this.speed * (this.owed + due)) / Math.max(wanted, 1e-9)) * 100) / 100;
    this.market.perf.lagMs = Math.round(this.owed * quantumMs * 10) / 10;
    // In real time every quantum is its own frame; when running fast, the quanta of a tick share one.
    this.emit(due, this.speed > 1 ? due : 1);
  }

  /** Delivers `quanta` quanta, `perFrame` per frame at most. Returns false once the horizon is reached. */
  private emit(quanta: number, perFrame: number): boolean {
    const sink = this.sink;
    if (!sink) return false;
    const { horizonNs, quantumNs } = this.market.options;
    let left = quanta;
    while (left > 0) {
      if (this.market.nextQuantum * quantumNs >= horizonNs) {
        this.stopTimer();
        this.setStatus("finished");
        return false;
      }
      const frame = this.market.nextFrame(Math.min(left, perFrame));
      left -= frame.n;
      sink.message(encodeMessage(frame));
    }
    return true;
  }

  private setStatus(status: SourceStatus): void {
    this.status = status;
    this.sink?.status(status);
  }
}
