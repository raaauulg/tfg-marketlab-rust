// Benchmark mode: `?bench=<scenario>`.
//
// It feeds the real pipeline (MessagePack bytes → decoder → store → panels) with frames generated ahead of
// time, at a fixed rate, and records where the main thread spends its time. The result is left in
// `window.__benchResult` and `<html data-bench="done">` signals the end; `e2e/bench.mjs` collects it.
//
// Parameters
//   bench=rt10    100 ms quanta, one per frame, 10 frames per second (real time)
//   bench=rt20    50 ms quanta, one per frame, 20 frames per second (real time)
//   bench=fast    100 ms quanta, ten per frame, 20 frames per second (20× real time)
//   bench=mem     as much simulated time as `minutes`, as fast as the page can take it; reports memory
//   bench=uplot   uPlot alone: six streaming line series over growing windows
//   paint=N       cap on painted frames per second (0 or absent: every animation frame)
//   clock=timer   paint from a timer at exactly `paint` Hz instead of from requestAnimationFrame. A machine
//                 that composites in software cannot present 60 frames per second, and requestAnimationFrame
//                 then fires far less often; the timer still measures what painting at that cadence costs
//   seconds=N     measured wall time (default 30)
//   prefill=N     simulated seconds of history loaded before measuring (default 300)
//   present=0     draw without showing: the page is hidden, so nothing is composited. Together with
//                 clock=timer this isolates the JavaScript cost of painting from the display pipeline
//   finish=1      force rasterisation inside the measured time (`gl.finish()`, canvas read-back)
//   seed=N        seed of the synthetic market

import { useApp } from "../app/appState";
import { scheduler } from "../core/render/scheduler";
import { encodeMessage } from "../core/protocol";
import type { FeedSink, FeedSource, SourceCapabilities, SourceStatus } from "../core/sources";
import { SyntheticMarket } from "../core/sources";
import { renderFlags } from "../panels/shared/renderer";
import { readTheme } from "../ui";
import { uPlot } from "../panels/shared/uplot";

interface Stats {
  n: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  sum: number;
}

function stats(values: number[]): Stats {
  if (values.length === 0) return { n: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0, sum: 0 };
  const sorted = Float64Array.from(values).sort();
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  let sum = 0;
  for (const value of sorted) sum += value;
  return { n: sorted.length, mean: sum / sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted[sorted.length - 1], sum };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Waits for the next animation frame, or 100 ms if the display pipeline is too busy to give one. */
const nextFrame = () =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 100);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });

/** A source whose frames are pushed by the benchmark itself. */
class BenchSource implements FeedSource {
  readonly kind = "synthetic";
  readonly capabilities: SourceCapabilities = { pause: false, step: false, speeds: [1], seek: false, inject: false };
  status: SourceStatus = "idle";
  speed = 1;
  readonly error = null;
  readonly backfill = null;
  sink: FeedSink | null = null;
  readonly market: SyntheticMarket;

  constructor(market: SyntheticMarket) {
    this.market = market;
  }

  open(sink: FeedSink): void {
    this.sink = sink;
    sink.message(encodeMessage(this.market.hello()));
    this.status = "playing";
    sink.status(this.status);
  }

  close(): void {
    this.sink = null;
  }

  push(bytes: Uint8Array): void {
    this.sink?.message(bytes);
  }

  play(): void {}
  pause(): void {}
  setSpeed(): void {}
  step(): void {}
}

function environment(): Record<string, unknown> {
  let renderer = "none";
  const gl = document.createElement("canvas").getContext("webgl2");
  if (gl) {
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    renderer = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return {
    userAgent: navigator.userAgent,
    renderer,
    devicePixelRatio: window.devicePixelRatio,
    viewport: [window.innerWidth, window.innerHeight],
    hardwareConcurrency: navigator.hardwareConcurrency,
    crossOriginIsolated: window.crossOriginIsolated,
  };
}

function heapUsed(): number | null {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return memory ? memory.usedJSHeapSize : null;
}

function publish(result: Record<string, unknown>): void {
  (window as unknown as { __benchResult: unknown }).__benchResult = result;
  document.documentElement.dataset.bench = "done";
}

/** uPlot on its own: `series` line series of `points` points each, one point appended per redraw. */
async function benchUplot(params: URLSearchParams): Promise<void> {
  const series = Number(params.get("series") ?? 6);
  const redraws = Number(params.get("redraws") ?? 150);
  const theme = readTheme();
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:0;top:0;width:900px;height:300px;z-index:5000;background:${theme.surface1}`;
  document.body.appendChild(host);
  const out: Record<string, Stats> = {};
  for (const points of [600, 3000, 18_000, 36_000]) {
    const capacity = points + redraws + 1;
    const columns = Array.from({ length: series + 1 }, () => new Float64Array(capacity));
    let value = 0;
    const fill = (i: number) => {
      columns[0][i] = i * 0.1;
      for (let s = 1; s <= series; s++) {
        value += Math.sin(i * 0.37 + s) * 0.5;
        columns[s][i] = value + s * 40 + Math.sin(i / (30 * s)) * 20;
      }
    };
    for (let i = 0; i < points; i++) fill(i);
    const chart = new uPlot(
      {
        width: 900,
        height: 300,
        scales: { x: { time: false } },
        series: [
          {},
          ...Array.from({ length: series }, (_, s) => ({
            stroke: theme.categorical[s % theme.categorical.length],
            width: theme.lineWidth,
            points: { show: false },
          })),
        ],
        axes: [{ stroke: theme.ink3 }, { stroke: theme.ink3 }],
        legend: { show: false },
      },
      columns.map((column) => column.subarray(0, points)) as uPlot.AlignedData,
      host,
    );
    const samples: number[] = [];
    for (let r = 0; r < redraws; r++) {
      await nextFrame();
      fill(points + r);
      const t0 = performance.now();
      chart.batch(() => chart.setData(columns.map((column) => column.subarray(r + 1, points + r + 1)) as uPlot.AlignedData, true));
      if (renderFlags.forceFinish) chart.ctx.getImageData(0, 0, 1, 1);
      samples.push(performance.now() - t0);
    }
    out[String(points)] = stats(samples.slice(10));
    chart.destroy();
  }
  host.remove();
  publish({ scenario: "uplot", series, redraws, forced: renderFlags.forceFinish, environment: environment(), redrawMs: out });
}

export async function runBench(params: URLSearchParams): Promise<void> {
  const scenario = params.get("bench") ?? "rt10";
  const number = (name: string, fallback: number): number => {
    const value = Number(params.get(name));
    return params.has(name) && Number.isFinite(value) ? value : fallback;
  };
  const paintHz = number("paint", 0);
  const seconds = number("seconds", 30);
  const prefillS = number("prefill", 300);
  const minutes = number("minutes", 30);
  const seed = number("seed", 1);
  const clock = params.get("clock") === "timer" && paintHz > 0 ? "timer" : "raf";
  const presented = params.get("present") !== "0";
  // Not presented: everything is laid out and drawn as usual, but the page shows none of it, so the browser
  // has nothing to composite and the display pipeline cannot hold the main thread back.
  if (!presented) document.body.style.visibility = "hidden";
  renderFlags.forceFinish = params.get("finish") === "1";
  scheduler.maxFps = paintHz;
  scheduler.setClock(clock);

  if (scenario === "uplot") {
    await benchUplot(params);
    return;
  }

  const quantumNs = scenario === "rt20" ? 50_000_000 : 100_000_000;
  const quantaPerFrame = scenario === "fast" || scenario === "mem" ? 10 : 1;
  const framesPerSecond = scenario === "rt10" ? 10 : 20;
  const market = new SyntheticMarket({ seed, quantumNs });
  const source = new BenchSource(market);
  const session = useApp.getState().start(source);
  const store = session.store();
  if (!store) throw new Error("the synthetic source did not say hello");

  // History before the measurement, so windows and rings are in their steady state.
  const prefillQuanta = scenario === "mem" ? 0 : Math.round((prefillS * 1e9) / quantumNs);
  for (let done = 0; done < prefillQuanta; ) {
    const frame = market.nextFrame(Math.min(50, prefillQuanta - done));
    done += frame.n;
    source.push(encodeMessage(frame));
    if (done % 1000 < 50) await sleep(0);
  }
  await sleep(1500);
  await nextFrame();

  const decodeMs: number[] = [];
  const applyMs: number[] = [];
  const frameBytes: number[] = [];
  const paintMs: number[] = [];
  const idleMs: number[] = [];
  const rafIntervals: number[] = [];
  const lateness: number[] = [];
  const perTask = new Map<string, number[]>();
  const idleTask = new Map<string, number[]>();
  const longTasks: number[] = [];
  const lateAt: Array<[number, number]> = [];
  const gapAt: Array<[number, number]> = [];
  let startedAt = 0;
  let measuring = false;

  session.onSample = (sample) => {
    if (!measuring) return;
    decodeMs.push(sample.decodeMs);
    applyMs.push(sample.applyMs);
    frameBytes.push(sample.bytes);
  };
  scheduler.onAnimationFrame = (interval) => {
    if (!measuring) return;
    rafIntervals.push(interval);
    if (interval > 100) gapAt.push([+((performance.now() - startedAt) / 1000).toFixed(2), Math.round(interval)]);
  };
  scheduler.onFrame = (sample) => {
    if (!measuring) return;
    // A tick in which no panel had anything new to paint only costs the checks; it is counted apart.
    if (sample.painted === 0) {
      idleMs.push(sample.totalMs);
      return;
    }
    paintMs.push(sample.totalMs);
    for (const [id, ms] of sample.tasks) {
      const target = sample.paintedIds.has(id) ? perTask : idleTask;
      let list = target.get(id);
      if (!list) target.set(id, (list = []));
      list.push(ms);
    }
  };
  let observer: PerformanceObserver | null = null;
  try {
    observer = new PerformanceObserver((list) => {
      if (measuring) for (const entry of list.getEntries()) longTasks.push(entry.duration);
    });
    observer.observe({ type: "longtask" });
  } catch {
    observer = null;
  }

  const heapBefore = heapUsed();
  const depthMsBefore = store.depthMs;
  const quantaBefore = session.totals.quanta;
  let wallMs = 0;

  if (scenario === "mem") {
    // As fast as the page takes it, yielding to the animation loop so the panels keep painting.
    const totalQuanta = Math.round((minutes * 60 * 1e9) / quantumNs);
    measuring = true;
    const t0 = performance.now();
    startedAt = t0;
    let sliceStart = t0;
    for (let done = 0; done < totalQuanta; ) {
      const frame = market.nextFrame(Math.min(quantaPerFrame, totalQuanta - done));
      done += frame.n;
      source.push(encodeMessage(frame));
      if (performance.now() - sliceStart > 12) {
        await sleep(0);
        sliceStart = performance.now();
      }
    }
    await nextFrame();
    await nextFrame();
    wallMs = performance.now() - t0;
    measuring = false;
  } else {
    // Frames are generated and encoded before the clock starts: the cost of the generator is not measured.
    const frameCount = Math.round(seconds * framesPerSecond);
    const frames: Uint8Array[] = [];
    for (let i = 0; i < frameCount; i++) frames.push(encodeMessage(market.nextFrame(quantaPerFrame)));
    await sleep(300);
    await nextFrame();

    const period = 1000 / framesPerSecond;
    measuring = true;
    const t0 = performance.now();
    startedAt = t0;
    await new Promise<void>((resolve) => {
      let sent = 0;
      const pump = (): void => {
        const now = performance.now();
        while (sent < frameCount && now >= t0 + sent * period) {
          const late = now - (t0 + sent * period);
          lateness.push(late);
          if (late > 50) lateAt.push([+((now - t0) / 1000).toFixed(2), Math.round(late)]);
          source.push(frames[sent]);
          sent++;
        }
        if (sent >= frameCount) {
          resolve();
          return;
        }
        setTimeout(pump, Math.max(0, t0 + sent * period - performance.now()));
      };
      pump();
    });
    await sleep(250);
    wallMs = performance.now() - t0;
    measuring = false;
  }
  observer?.disconnect();
  scheduler.onFrame = null;
  scheduler.onAnimationFrame = null;
  session.onSample = null;

  const wallSeconds = wallMs / 1000;
  const quanta = session.totals.quanta - quantaBefore;
  const tasks: Record<string, { paints: number; ms: Stats; idleMs: Stats }> = {};
  for (const id of new Set([...perTask.keys(), ...idleTask.keys()])) {
    const painted = perTask.get(id) ?? [];
    tasks[id] = { paints: painted.length, ms: stats(painted), idleMs: stats(idleTask.get(id) ?? []) };
  }
  const decode = stats(decodeMs);
  const apply = stats(applyMs);
  const paint = stats(paintMs);
  publish({
    scenario,
    params: { paintHz, clock, presented, seconds, prefillS, minutes, seed, forced: renderFlags.forceFinish, quantumNs, quantaPerFrame, framesPerSecond },
    environment: environment(),
    wallSeconds,
    feed: {
      frames: decode.n,
      quanta,
      quantaPerWallSecond: quanta / wallSeconds,
      bytesPerFrame: stats(frameBytes),
      decodeMs: decode,
      applyMs: apply,
      depthHistoryMsPerQuantum: quanta > 0 ? (store.depthMs - depthMsBefore) / quanta : 0,
      latenessMs: stats(lateness),
      mainThreadMsPerSecond: (decode.sum + apply.sum) / wallSeconds,
    },
    paint: {
      frames: paint.n,
      paintedPerSecond: paint.n / wallSeconds,
      totalMs: paint,
      idleTicks: stats(idleMs),
      ticksPerSecond: (paint.n + idleMs.length) / wallSeconds,
      mainThreadMsPerSecond: (paint.sum + idleMs.reduce((a, b) => a + b, 0)) / wallSeconds,
      rafIntervalMs: stats(rafIntervals),
      over8ms: paintMs.filter((ms) => ms > 8).length,
      over16ms: paintMs.filter((ms) => ms > 16.7).length,
      tasks,
    },
    longTasks: { count: longTasks.length, totalMs: longTasks.reduce((a, b) => a + b, 0), maxMs: longTasks.reduce((a, b) => Math.max(a, b), 0) },
    // When, in seconds from the start, the main thread was held: frames delivered late and long gaps of the loop.
    stalls: { lateFrames: lateAt, loopGaps: gapAt },
    memory: {
      store: store.memory(),
      storeOptions: { historyQuanta: store.options.historyQuanta, tradeCapacity: store.trades.capacity, depth: store.options.depth },
      quantaHeld: store.quanta,
      tradesSeen: store.trades.count,
      jsHeapUsedBefore: heapBefore,
      jsHeapUsedAfter: heapUsed(),
    },
  });
}
