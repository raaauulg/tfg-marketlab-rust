#!/usr/bin/env node
// Measures in the browser how far the live market on screen lags behind the wall clock.
//
//   node repo/dashboard/web/e2e/live/lag.mjs [--preset referencia-26sep] [--duration-s 1800] [--seconds 120]
//                                            [--speeds 1,10] [--seed N] [--shots <dir>] [--out <json>] [--port 8510]
//
// One session, paused after its warm-up; for each speed the page sets the speed, notes the simulated time on
// screen (s0) and the wall time just before it sends `play` (w0), and from then on, at every animation frame in
// which the simulated clock of the page moved, records
//
//   shown lag = (now − w0) − (shown simulated time − s0) / speed
//
// that is, how long after its due instant a simulated instant appears on the page (the server re-anchors its
// pacing when it takes `play`, a little after w0, so the figure errs on the high side). The same figure is also
// taken when the page applies each quantum to its store (`onQuantum`), before it is painted: the difference
// between the two is the wait for the next animation frame. It also records the lag the server reports in
// `slow.perf.lag_ms` (pacing target against its own clock), once per simulated second, and the animation
// frames per second the page managed.
// Quantiles p50, p95, p99 and the maximum go to stdout (and to `--out` as JSON).
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, DASH_HOME, DEFAULTS, openPage, pageState, quantiles, scratch, startServer, until } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const preset = String(args.preset ?? "referencia-26sep");
const seconds = Number(args.seconds ?? 120);
const speeds = String(args.speeds ?? "1,10").split(",").map(Number);
const durationS = Number(args["duration-s"] ?? 1800);
const shots = resolve(String(args.shots ?? join(DASH_HOME, "shots", "h1-integracion")));
mkdirSync(shots, { recursive: true });

const work = scratch("integ-lag");
let server = null;
let browser = null;
const out = { preset, durationS, seconds, cases: [] };
let code = 0;
try {
  server = await startServer({ bin: String(args.bin ?? DEFAULTS.bin), dist: resolve(String(args.dist ?? DEFAULTS.dist)), port: Number(args.port ?? DEFAULTS.port), dir: work.dir });
  const request = { preset, duration_s: durationS, speed: 1, paused: true, ...(args.seed ? { seed: Number(args.seed) } : {}), ...(preset === "sintetico" ? { warmup_s: 30 } : {}) };
  const created = await api(server.origin, "POST", "/api/sessions", request);
  if (created.status !== 201) throw new Error(`creating the session: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id;
  console.log(`session ${id}: ${preset}, ${durationS} s, ${JSON.stringify(request)}`);
  browser = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  const { page, errors } = await openPage(browser.context, `${server.origin}/?source=live&session=${id}&e2e=1&lang=es`);
  await until(async () => {
    const state = await pageState(page);
    return state && state.status === "paused" && state.warming === null;
  }, 120_000, "the session paused after its warm-up");

  for (const speed of speeds) {
    await page.evaluate((x) => window.__mlLive.source.setSpeed(x), speed);
    await until(async () => (await pageState(page)).speed === speed, 10_000, `speed ${speed}`);
    await new Promise((done) => setTimeout(done, 1000));
    // Start the sampler and the pacing in the same task of the page.
    await page.evaluate((x) => {
      const { source, sink } = window.__mlLive;
      const store = sink.store();
      const s0 = store.timeNs;
      const samples = { shown: [], applied: [], server: [], frames: 0, s0, x, first: null, last: null, stop: null };
      window.__lagSamples = samples;
      let lastTime = s0;
      let lastSlow = store.slow;
      const w0 = performance.now();
      samples.stop = store.onQuantum((_q, info) => {
        samples.applied.push(performance.now() - w0 - (info.endNs - s0) / x / 1e6);
      });
      source.play();
      const tick = () => {
        if (window.__lagSamples !== samples) return;
        samples.frames++;
        const current = sink.store();
        const now = performance.now();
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
    }, speed);
    await new Promise((done) => setTimeout(done, seconds * 1000));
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
      shown: quantiles(samples.shown),
      applied: quantiles(samples.applied),
      server: quantiles(samples.server),
    };
    out.cases.push(result);
    const fmt = (q) => `n ${q.n}, p50 ${q.p50?.toFixed(1)}, p95 ${q.p95?.toFixed(1)}, p99 ${q.p99?.toFixed(1)}, max ${q.max?.toFixed(1)} ms`;
    console.log(`${label}: ${result.simS.toFixed(1)} s simulated in ${seconds} s (achieved ${achieved.toFixed(2)}x), ${result.paintsPerSecond.toFixed(1)} animation frames/s`);
    console.log(`  shown lag:   ${fmt(result.shown)}`);
    console.log(`  applied lag: ${fmt(result.applied)}`);
    console.log(`  server lag: ${fmt(result.server)}`);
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
