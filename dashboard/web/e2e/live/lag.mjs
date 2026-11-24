#!/usr/bin/env node
// Measures in the browser how far the live market on screen lags behind the wall clock.
//
//   node web/e2e/live/lag.mjs [--preset referencia-26sep] [--duration-s 1800] [--seconds 120]
//                             [--speeds 1,10] [--seed N] [--shots <dir>] [--out <json>] [--port 8510]
//                             [--max-p99-ms 250] [--stall-ms 250] [--switches a,b] [--multi-process]
//                             [--layout linea-de-tiempo|terminal-denso|libro-protagonista]
//
// One session, paused after its warm-up; for each speed the page sets the speed and sends `play`, and from then
// on, at EVERY animation frame, records
//
//   end-to-end lag = now − due instant of the last frame applied   (`FeedSession.endToEndLagMs`)
//
// where the due instant is the wall-clock time at which the server's pacing wanted the end of that frame shown
// (`due_ms` of the frame, protocol §2.2; server and browser run on this machine and share the clock). It is the
// figure the session bar shows as lag: transport, decoding, the queue of the page and the wait for the paint are
// all in it, and it keeps growing while the screen is frozen, so a freeze shows in it. From the paints it takes
// the same lag weighted by wall time («on screen»: between two paints the screen keeps showing the last one, so the
// lag of what is on screen keeps growing until the next paint; sampled every 10 ms of wall time, it counts a
// freeze for as long as it lasts). That one is the criterion of the plan: the run fails when, at 1x, the p99 on
// screen passes `--max-p99-ms` (250 ms by default), or when there is no figure at all. The p99 of the bar (one
// sample per paint) is reported beside it.
//
// It also records, for reference: the gaps between two animation frames longer than `--stall-ms` (freezes of the
// painting, 250 ms by default); the older figure of this script, «shown lag» = (now − w0) − (shown simulated
// time − s0) / speed, taken only when the simulated clock of the page moved; the same figure when the page
// applies each quantum (`onQuantum`); the lag the server reports in `slow.perf.lag_ms` (its pacing against its
// target, once per simulated second); and the animation frames per second the page managed.
// Quantiles p50, p95, p99 and the maximum go to stdout (and to `--out` as JSON), with the load average of the
// machine before and after each speed.
//
// The browser is the bundled headless one. On a machine without a GPU it draws WebGL and composites the page with
// a software GPU (SwiftShader); `--switches` adds Chromium switches, written without their dashes (for instance
// `disable-gpu-compositing`, which composites the page on the CPU as a browser without a usable GPU does), and
// `--multi-process` runs the renderer and the GPU work in processes of their own, as on a desktop.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, DEFAULTS, SHOTS, openPage, pageState, quantiles, scratch, startServer, until } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const preset = String(args.preset ?? "referencia-26sep");
const seconds = Number(args.seconds ?? 120);
const speeds = String(args.speeds ?? "1,10").split(",").map(Number);
const durationS = Number(args["duration-s"] ?? 1800);
const maxP99Ms = Number(args["max-p99-ms"] ?? 250);
const stallMs = Number(args["stall-ms"] ?? 250);
const shots = resolve(String(args.shots ?? join(SHOTS, "h1-integracion")));
const switches = args.switches ? String(args.switches).split(",").filter(Boolean).map((name) => `--${name}`) : [];
const loadAverage = () => Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
mkdirSync(shots, { recursive: true });

/**
 * The lag of what is on screen every 10 ms of wall time, from the paints `[wall ms, lag ms | null]`: between two
 * paints the screen keeps the first one, whose lag grows with the wall clock.
 */
function onScreen(paints) {
  const out = [];
  for (let i = 0; i + 1 < paints.length; i++) {
    const [t, lag] = paints[i];
    if (lag === null) continue;
    for (let dt = 0; t + dt < paints[i + 1][0]; dt += 10) out.push(lag + dt);
  }
  return out;
}

const work = scratch("integ-lag");
let server = null;
let browser = null;
const out = { preset, durationS, seconds, layout: args.layout ?? null, switches, multiProcess: Boolean(args["multi-process"]), cases: [] };
let code = 0;
try {
  server = await startServer({ bin: String(args.bin ?? DEFAULTS.bin), dist: resolve(String(args.dist ?? DEFAULTS.dist)), port: Number(args.port ?? DEFAULTS.port), dir: work.dir });
  const request = { preset, duration_s: durationS, speed: 1, paused: true, ...(args.seed ? { seed: Number(args.seed) } : {}), ...(preset === "sintetico" ? { warmup_s: 30 } : {}) };
  const created = await api(server.origin, "POST", "/api/sessions", request);
  if (created.status !== 201) throw new Error(`creating the session: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id;
  console.log(`session ${id}: ${preset}, ${durationS} s, ${JSON.stringify(request)}`);
  browser = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES", extraArgs: switches, multiProcess: Boolean(args["multi-process"]) });
  const { page, errors } = await openPage(browser.context, `${server.origin}/?source=live&session=${id}&e2e=1&lang=es${args.layout ? `&layout=${args.layout}` : ""}`);
  await until(async () => {
    const state = await pageState(page);
    return state && state.status === "paused" && state.warming === null;
  }, 120_000, "the session paused after its warm-up");

  for (const speed of speeds) {
    await page.evaluate((x) => window.__mlLive.source.setSpeed(x), speed);
    await until(async () => (await pageState(page)).speed === speed, 10_000, `speed ${speed}`);
    await new Promise((done) => setTimeout(done, 1000));
    // Start the sampler and the pacing in the same task of the page.
    await page.evaluate(([x, stallMs]) => {
      const { source, sink } = window.__mlLive;
      const store = sink.store();
      const s0 = store.timeNs;
      const samples = { e2e: [], paints: [], unmeasurable: 0, stalls: [], shown: [], applied: [], server: [], frames: 0, s0, x, first: null, last: null, stop: null };
      window.__lagSamples = samples;
      let lastTime = s0;
      let lastSlow = store.slow;
      const w0 = performance.now();
      samples.stop = store.onQuantum((_q, info) => {
        samples.applied.push(performance.now() - w0 - (info.endNs - s0) / x / 1e6);
      });
      source.play();
      let lastPaint = null;
      const tick = () => {
        if (window.__lagSamples !== samples) return;
        samples.frames++;
        const current = sink.store();
        const now = performance.now();
        if (lastPaint !== null && now - lastPaint > stallMs) samples.stalls.push(now - lastPaint);
        lastPaint = now;
        const lag = sink.endToEndLag();
        if (lag.kind === "ms") samples.e2e.push(lag.ms);
        else if (lag.kind === "unmeasurable") samples.unmeasurable++;
        samples.paints.push([now, lag.kind === "ms" ? lag.ms : null]);
        if (current.timeNs !== lastTime) {
          lastTime = current.timeNs;
          samples.shown.push(now - w0 - (current.timeNs - s0) / x / 1e6);
          samples.first ??= { wall: now, sim: current.timeNs };
          samples.last = { wall: now, sim: current.timeNs };
        }
        if (current.slow !== lastSlow) {
          lastSlow = current.slow;
          const lag = current.slow?.perf?.lag_ms;
          if (typeof lag === "number") samples.server.push(lag);
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, [speed, stallMs]);
    const loadBefore = loadAverage();
    await new Promise((done) => setTimeout(done, seconds * 1000));
    const loadAfter = loadAverage();
    const samples = await page.evaluate(() => {
      const s = window.__lagSamples;
      window.__lagSamples = null;
      s.stop?.();
      s.stop = null;
      return s;
    });
    const label = `${speed}x`;
    await page.screenshot({ path: join(shots, `retraso-${preset}-${label}.png`), timeout: 120_000 });
    await page.evaluate(() => window.__mlLive.source.pause());
    await until(async () => (await pageState(page)).status === "paused", 15_000, "paused");
    const achieved = samples.last && samples.first ? (samples.last.sim - samples.first.sim) / 1e9 / ((samples.last.wall - samples.first.wall) / 1000) : NaN;
    const result = {
      speed,
      wallS: seconds,
      simS: samples.last ? (samples.last.sim - samples.s0) / 1e9 : 0,
      achieved,
      paintsPerSecond: samples.frames / seconds,
      e2e: quantiles(samples.e2e),
      onScreen: quantiles(onScreen(samples.paints)),
      unmeasurable: samples.unmeasurable,
      stalls: { count: samples.stalls.length, maxMs: samples.stalls.length ? Math.max(...samples.stalls) : 0, totalMs: samples.stalls.reduce((a, b) => a + b, 0) },
      shown: quantiles(samples.shown),
      applied: quantiles(samples.applied),
      server: quantiles(samples.server),
      load: [loadBefore, loadAfter],
    };
    out.cases.push(result);
    const fmt = (q) => `n ${q.n}, p50 ${q.p50?.toFixed(1)}, p95 ${q.p95?.toFixed(1)}, p99 ${q.p99?.toFixed(1)}, max ${q.max?.toFixed(1)} ms`;
    console.log(`${label}: ${result.simS.toFixed(1)} s simulated in ${seconds} s (achieved ${achieved.toFixed(2)}x), ${result.paintsPerSecond.toFixed(1)} animation frames/s, load ${loadBefore.toFixed(2)} → ${loadAfter.toFixed(2)}`);
    console.log(`  end-to-end lag (shown in the bar): ${fmt(result.e2e)}${result.unmeasurable ? `; not measurable in ${result.unmeasurable} paints` : ""}`);
    console.log(`  end-to-end lag on screen (every 10 ms of wall time): ${fmt(result.onScreen)}`);
    console.log(`  paint stalls > ${stallMs} ms: ${result.stalls.count} (longest ${result.stalls.maxMs.toFixed(0)} ms, ${result.stalls.totalMs.toFixed(0)} ms in all)`);
    console.log(`  shown lag:   ${fmt(result.shown)}`);
    console.log(`  applied lag: ${fmt(result.applied)}`);
    console.log(`  server lag: ${fmt(result.server)}`);
    if (speed === 1) {
      // The criterion is the lag on screen, weighted by wall time; the bar's figure (per paint) is only reported.
      const ok = result.onScreen.n > 0 && result.onScreen.p99 <= maxP99Ms;
      result.criterion = { maxP99Ms, on: "onScreen", ok };
      const p99 = (q) => (q.n > 0 ? `${q.p99.toFixed(1)} ms` : "not measured");
      console.log(`${ok ? "ok  " : "FAIL"} 1x: end-to-end lag p99 on screen ${p99(result.onScreen)} (limit ${maxP99Ms} ms); in the bar ${p99(result.e2e)}`);
      if (!ok) code = 1;
    }
  }
  out.pageErrors = errors;
  if (errors.length) console.log(`page errors: ${errors.slice(0, 3).join(" | ")}`);
  await api(server.origin, "DELETE", `/api/sessions/${id}`);
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  code = 1;
} finally {
  await browser?.close().catch(() => undefined);
  await server?.stop().catch(() => undefined);
  work.cleanup();
}
if (args.out) writeFileSync(resolve(String(args.out)), JSON.stringify(out, null, 2));
process.exitCode = code;
