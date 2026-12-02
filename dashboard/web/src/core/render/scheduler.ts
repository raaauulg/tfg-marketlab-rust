// One animation loop for the whole application.
//
// Every panel registers a task; on each animation frame the scheduler calls them in turn and times each
// one. A panel decides by itself whether anything changed since it last painted, so an idle panel costs a
// comparison. The paint cadence can be capped below the display rate without touching the data path: frames
// keep arriving and being stored, only the repaint is skipped.

export interface RenderTask {
  /** Stable identifier; the timings are reported under it. */
  readonly id: string;
  /** Called once per painted animation frame. Returns true when it actually painted. */
  frame(nowMs: number): boolean;
}

export interface FrameSample {
  /** Time of the animation frame, as given by `requestAnimationFrame`. */
  now: number;
  /** Time since the previous tick of the loop (painted or skipped), in ms. */
  interval: number;
  /** JavaScript time of all the tasks of this frame, in ms. */
  totalMs: number;
  /** Number of tasks that painted. */
  painted: number;
  /** JavaScript time per task id, in ms. Reused between frames: copy what you keep. */
  tasks: ReadonlyMap<string, number>;
  /** Ids of the tasks that painted in this frame. Reused between frames. */
  paintedIds: ReadonlySet<string>;
}

export class FrameScheduler {
  /** Upper bound of painted frames per second; 0 paints on every animation frame. */
  maxFps = 0;
  /** Called after every painted frame. */
  onFrame: ((sample: FrameSample) => void) | null = null;
  /** Called on every tick of the loop, painted or skipped, with the time since the previous one in ms. */
  onAnimationFrame: ((interval: number) => void) | null = null;
  /** JavaScript time of the last painted frame, in ms. */
  lastTotalMs = 0;

  private readonly tasks: RenderTask[] = [];
  private readonly taskMs = new Map<string, number>();
  private readonly paintedIds = new Set<string>();
  private handle = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private clock: "raf" | "timer" = "raf";
  private nextDue = 0;
  private running = false;
  private lastRaf = 0;
  private lastPaint = -Infinity;

  /** Registers a task; returns the function that removes it. */
  add(task: RenderTask): () => void {
    this.tasks.push(task);
    if (!this.running) this.start();
    return () => {
      const at = this.tasks.indexOf(task);
      if (at >= 0) this.tasks.splice(at, 1);
      this.taskMs.delete(task.id);
    };
  }

  start(): void {
    if (this.running || typeof requestAnimationFrame === "undefined") return;
    this.running = true;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.handle);
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Chooses what paces the loop. `"raf"` (the default) follows the display. `"timer"` paints `maxFps` times
   * per second from a timer, whatever the compositor manages to show: the benchmark uses it to measure the
   * cost of painting at a given cadence on machines whose display pipeline cannot keep up.
   */
  setClock(clock: "raf" | "timer"): void {
    if (clock === this.clock) return;
    const wasRunning = this.running;
    this.stop();
    this.clock = clock;
    this.lastRaf = 0;
    this.lastPaint = -Infinity;
    if (wasRunning) this.start();
  }

  private schedule(): void {
    if (this.clock === "raf") {
      this.handle = requestAnimationFrame(this.tick);
      return;
    }
    const period = 1000 / (this.maxFps > 0 ? this.maxFps : 60);
    const now = performance.now();
    // Keep the long-run rate exact: aim at multiples of the period, skipping the ones already missed.
    this.nextDue = this.nextDue + period > now ? this.nextDue + period : now + period;
    this.timer = setTimeout(this.timerTick, Math.max(0, this.nextDue - now));
  }

  private readonly timerTick = (): void => {
    if (!this.running) return;
    const now = performance.now();
    const interval = this.lastRaf === 0 ? 0 : now - this.lastRaf;
    this.lastRaf = now;
    if (interval > 0) this.onAnimationFrame?.(interval);
    this.paint(now, interval);
    this.schedule();
  };

  private readonly tick = (now: number): void => {
    if (!this.running) return;
    this.schedule();
    const interval = this.lastRaf === 0 ? 0 : now - this.lastRaf;
    this.lastRaf = now;
    if (interval > 0) this.onAnimationFrame?.(interval);
    // Half a display frame of tolerance, so a 20 Hz cap on a 60 Hz display paints every third frame.
    if (this.maxFps > 0 && now - this.lastPaint < 1000 / this.maxFps - 8) return;
    this.paint(now, interval);
  };

  private paint(now: number, interval: number): void {
    this.lastPaint = now;
    const taskMs = this.taskMs;
    const paintedIds = this.paintedIds;
    paintedIds.clear();
    const start = performance.now();
    let before = start;
    for (const task of this.tasks) {
      if (task.frame(now)) paintedIds.add(task.id);
      const after = performance.now();
      taskMs.set(task.id, after - before);
      before = after;
    }
    this.lastTotalMs = before - start;
    this.onFrame?.({ now, interval, totalMs: this.lastTotalMs, painted: paintedIds.size, tasks: taskMs, paintedIds });
  }
}

/** The scheduler of the application. */
export const scheduler = new FrameScheduler();
