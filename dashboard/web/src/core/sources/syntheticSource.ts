// The synthetic market as a feed source: it encodes its frames with MessagePack, exactly as the server
// would, and paces them with a timer.

import { encodeMessage } from "../protocol";
import { SyntheticMarket, type SyntheticOptions } from "./syntheticMarket";
import type { FeedSink, FeedSource, SourceCapabilities, SourceStatus } from "./types";

/** Frames per wall second when the session runs faster than real time. */
const FAST_FRAME_RATE = 20;
/** A stalled tab never tries to catch up more than this many quanta at once. */
const MAX_CATCH_UP_QUANTA = 400;

export interface SyntheticSourceOptions extends Partial<SyntheticOptions> {
  /** Simulated seconds of history delivered at once when the source opens. */
  prefillSeconds?: number;
  /** Start paused instead of playing (after the prefill). */
  startPaused?: boolean;
  speed?: number;
}

export class SyntheticSource implements FeedSource {
  readonly kind = "synthetic";
  readonly capabilities: SourceCapabilities = { pause: true, step: true, speeds: [1, 5, 20] };
  readonly market: SyntheticMarket;
  status: SourceStatus = "idle";
  speed = 1;

  private sink: FeedSink | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  /** Quanta owed to the sink, including fractions. */
  private owed = 0;

  private readonly prefillSeconds: number;
  private readonly startPaused: boolean;

  constructor(options: SyntheticSourceOptions = {}) {
    const { prefillSeconds = 0, startPaused = false, speed = 1, ...market } = options;
    this.market = new SyntheticMarket(market);
    this.prefillSeconds = prefillSeconds;
    this.startPaused = startPaused;
    if (this.capabilities.speeds.includes(speed)) this.speed = speed;
  }

  open(sink: FeedSink): void {
    this.sink = sink;
    sink.message(encodeMessage(this.market.hello()));
    const prefill = Math.round((this.prefillSeconds * 1e9) / this.market.options.quantumNs);
    if (prefill > 0) this.emit(prefill, 50);
    if (this.startPaused) this.setStatus("paused");
    else this.play();
  }

  close(): void {
    this.stopTimer();
    this.sink = null;
    this.status = "idle";
  }

  play(): void {
    if (!this.sink || this.status === "playing" || this.status === "finished") return;
    this.setStatus("playing");
    this.startTimer();
  }

  pause(): void {
    if (this.status !== "playing") return;
    this.stopTimer();
    this.setStatus("paused");
  }

  setSpeed(x: number): void {
    this.speed = x > 0 ? x : 1;
    if (this.status === "playing") {
      this.stopTimer();
      this.startTimer();
    }
  }

  step(quanta: number): void {
    if (this.status !== "paused") return;
    this.emit(Math.max(1, Math.floor(quanta)), 1);
  }

  /** Quanta per wall second at the current speed. */
  private get quantaPerSecond(): number {
    return (this.speed * 1e9) / this.market.options.quantumNs;
  }

  private startTimer(): void {
    const framesPerSecond = this.speed > 1 ? FAST_FRAME_RATE : this.quantaPerSecond;
    this.lastTick = performance.now();
    this.owed = 0;
    this.timer = setInterval(() => this.tick(), 1000 / framesPerSecond);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    const now = performance.now();
    this.owed = Math.min(MAX_CATCH_UP_QUANTA, this.owed + ((now - this.lastTick) / 1000) * this.quantaPerSecond);
    this.lastTick = now;
    const due = Math.floor(this.owed + 1e-6);
    if (due < 1) return;
    this.owed -= due;
    // In real time every quantum is its own frame; when running fast, the quanta of a tick share one.
    this.emit(due, this.speed > 1 ? due : 1);
  }

  private emit(quanta: number, perFrame: number): void {
    const sink = this.sink;
    if (!sink) return;
    const { horizonNs, quantumNs } = this.market.options;
    let left = quanta;
    while (left > 0) {
      if (this.market.nextQuantum * quantumNs >= horizonNs) {
        this.stopTimer();
        this.setStatus("finished");
        return;
      }
      const frame = this.market.nextFrame(Math.min(left, perFrame));
      left -= frame.n;
      sink.message(encodeMessage(frame));
    }
  }

  private setStatus(status: SourceStatus): void {
    this.status = status;
    this.sink?.status(status);
  }
}
