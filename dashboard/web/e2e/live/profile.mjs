#!/usr/bin/env node
// Attributes the cost of the frames of the live market screen: who uses the CPU while the reference session
// plays, thread by thread, and, inside the page's main thread, which module of the front end.
//
//   node web/e2e/live/profile.mjs [--layout linea-de-tiempo] [--speed 1] [--seconds 15]
//        [--warm-s 5] [--preset referencia-26sep] [--drop heatmap,tape] [--switches disable-webgl,…]
//        [--multi-process] [--paused] [--init <script>] [--bin …] [--dist …] [--port 8560] [--out <json>] [--trace <json>]
//
// One session, paused after its warm-up; the page plays it at `--speed`, waits `--warm-s` and then, for
// `--seconds`, records at the same time
//
//   - the CPU time of every thread of the browser and of the server (`/proc/<pid>/task/*/stat`, grouped by
//     thread name): the in-process GPU thread and the software rasteriser's own workers show up here even
//     though they do not write trace events;
//   - a trace of the browser (`Tracing`, the timeline categories): busy time per thread and, on the page's main
//     thread, the self time of each kind of work (script, style, layout, paint, compositing commit, …);
//   - a sampling profile of the page's JavaScript (`Profiler`), its self time grouped by source module (the
//     front end must be built without minification, `vite build --minify false`, so that the module markers of
//     the bundle survive);
//   - the time of each render task as the frame scheduler measures it (`?perf=1`), and the animation frames
//     per second.
//
// `--drop` removes render tasks from the scheduler before measuring (the panel keeps its last picture), to see
// what a panel costs in all, its rasterising included. `--switches` adds Chromium switches, written without their dashes (for
// instance `disable-webgl`: the heat map then draws only its overlay). `--paused` leaves the session paused, for the
// cost of a screen that does not change.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, DEFAULTS, openPage, pageState, scratch, startServer, until } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const preset = String(args.preset ?? "referencia-26sep");
const layout = String(args.layout ?? "linea-de-tiempo");
const speed = Number(args.speed ?? 1);
const seconds = Number(args.seconds ?? 15);
const warmS = Number(args["warm-s"] ?? 5);
const drop = args.drop ? String(args.drop).split(",").filter(Boolean) : [];
// Chromium switches without their leading dashes (a value that starts with "--" would read as another option).
const browserArgs = args.switches ? String(args.switches).split(",").filter(Boolean).map((s) => `--${s}`) : [];
const dist = resolve(String(args.dist ?? DEFAULTS.dist));
const CATEGORIES = [
  "toplevel",
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "blink",
  "cc",
  "gpu",
  "viz",
  "v8.execute",
].join(",");

/** Events counted per thread: how many frames the display drew, how many paints and rasterisations. */
const COUNTED = new Set(["DirectRenderer::DrawFrame", "Paint", "RasterTask", "ProxyMain::BeginMainFrame::commit", "BeginMainFrame", "FireAnimationFrame", "Layout", "UpdateLayoutTree", "Graphics.Pipeline"]);

/** CPU seconds used so far by every thread of `pid`, summed by thread name. */
function threadCpu(pid) {
  const out = new Map();
  let tasks = [];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return out;
  }
  for (const tid of tasks) {
    let stat;
    try {
      stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
    } catch {
      continue;
    }
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    // Worker pools number their threads; one row per pool.
    const name = stat.slice(open + 1, close).replace(/\d+$/, "#");
    const fields = stat.slice(close + 2).split(" ");
    const ticks = Number(fields[11]) + Number(fields[12]);
    out.set(name, (out.get(name) ?? 0) + ticks / 100);
  }
  return out;
}

function cpuDelta(before, after) {
  const rows = [];
  for (const [name, value] of after) {
    const d = value - (before.get(name) ?? 0);
    if (d > 0) rows.push({ thread: name, cpuS: d });
  }
  return rows.sort((a, b) => b.cpuS - a.cpuS);
}

/** Every process started from the browser's profile directory, with its children. */
function browserPids(profile) {
  try {
    const roots = execFileSync("pgrep", ["-f", profile], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    const rows = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
    const tree = new Set(roots);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [pid, ppid] of rows) {
        if (tree.has(ppid) && !tree.has(pid)) {
          tree.add(pid);
          grew = true;
        }
      }
    }
    return [...tree];
  } catch {
    return [];
  }
}

function sumCpu(pids) {
  const total = new Map();
  for (const pid of pids) for (const [name, v] of threadCpu(pid)) total.set(name, (total.get(name) ?? 0) + v);
  return total;
}

/** Busy time per thread and self time per event name on each thread, from the complete events of a trace. */
function analyseTrace(events) {
  const names = new Map();
  for (const e of events) if (e.ph === "M" && e.name === "thread_name") names.set(`${e.pid}:${e.tid}`, e.args?.name ?? "?");
  const byThread = new Map();
  for (const e of events) {
    if (e.ph !== "X" || typeof e.dur !== "number") continue;
    const key = `${e.pid}:${e.tid}`;
    if (!byThread.has(key)) byThread.set(key, []);
    byThread.get(key).push(e);
  }
  const threads = [];
  for (const [key, list] of byThread) {
    list.sort((a, b) => a.ts - b.ts || b.dur - a.dur);
    // Events of one thread nest; the self time of an event is its duration less that of its children.
    const self = new Map();
    let busy = 0;
    const st = [];
    const flush = (until) => {
      while (st.length && st[st.length - 1].end <= until) {
        const n = st.pop();
        self.set(n.e.name, (self.get(n.e.name) ?? 0) + Math.max(0, n.e.dur - n.child));
      }
    };
    for (const e of list) {
      flush(e.ts);
      const parent = st[st.length - 1];
      if (parent) parent.child += Math.min(e.dur, parent.end - e.ts);
      else busy += e.dur;
      st.push({ e, end: e.ts + e.dur, child: 0 });
    }
    flush(Infinity);
    const counted = {};
    for (const e of list) if (COUNTED.has(e.name)) counted[e.name] = (counted[e.name] ?? 0) + 1;
    const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([name, us]) => ({ name, ms: us / 1000 }));
    threads.push({ thread: names.get(key) ?? key, busyMs: busy / 1000, self: top, counted });
  }
  return threads.sort((a, b) => b.busyMs - a.busyMs);
}

/** Source module of each line of a bundle built without minification (`// src/…` markers). */
function moduleIndex(file) {
  const lines = readFileSync(file, "utf8").split("\n");
  const marks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\/\/ ((?:src|node_modules)\/\S+)$/.exec(lines[i]);
    if (m) marks.push([i, m[1].replace(/^node_modules\/(?:\.pnpm\/)?((?:@[^/]+\/)?[^/]+).*$/, "npm:$1")]);
  }
  return (line) => {
    let lo = 0;
    let hi = marks.length - 1;
    let found = "?";
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (marks[mid][0] <= line) {
        found = marks[mid][1];
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
}

function analyseProfile(profile) {
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = profile.timeDeltas[i + 1] ?? 0;
    self.set(profile.samples[i], (self.get(profile.samples[i]) ?? 0) + dt);
  }
  const indexes = new Map();
  const moduleOf = (url, line) => {
    if (!url) return null;
    const file = basename(new URL(url, "http://x").pathname);
    if (!indexes.has(file)) {
      try {
        indexes.set(file, moduleIndex(join(dist, "assets", file)));
      } catch {
        indexes.set(file, () => `?${file}`);
      }
    }
    return indexes.get(file)(line);
  };
  const byModule = new Map();
  const byFunction = new Map();
  let total = 0;
  for (const [id, us] of self) {
    const node = nodes.get(id);
    const { functionName, url, lineNumber } = node.callFrame;
    const module = moduleOf(url, lineNumber) ?? (functionName || "(anonymous)");
    total += us;
    byModule.set(module, (byModule.get(module) ?? 0) + us);
    const fn = `${module} ${functionName || "(anonymous)"}`;
    byFunction.set(fn, (byFunction.get(fn) ?? 0) + us);
  }
  const sorted = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, us]) => ({ name, ms: us / 1000 }));
  return { totalMs: total / 1000, modules: sorted(byModule, 30), functions: sorted(byFunction, 40) };
}

const work = scratch("prof");
let server = null;
let browser = null;
let code = 0;
const out = { preset, layout, speed, seconds, drop, browserArgs };
try {
  server = await startServer({ bin: String(args.bin ?? DEFAULTS.bin), dist, port: Number(args.port ?? 8560), dir: work.dir });
  const created = await api(server.origin, "POST", "/api/sessions", { preset, duration_s: 1800, speed: 1, paused: true });
  if (created.status !== 201) throw new Error(`creating the session: ${created.status} ${JSON.stringify(created.body)}`);
  const id = created.body.id;
  browser = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES", extraArgs: browserArgs, multiProcess: Boolean(args["multi-process"]) });
  // `--init <file>`: a script run in the page before its own (to stub a browser interface for an experiment).
  if (args.init) await browser.context.addInitScript({ path: resolve(String(args.init)) });
  const { page, errors } = await openPage(browser.context, `${server.origin}/?source=live&session=${id}&e2e=1&lang=es&layout=${layout}&perf=1`);
  await until(async () => {
    const state = await pageState(page);
    return state && state.status === "paused" && state.warming === null;
  }, 120_000, "the session paused after its warm-up");
  await page.evaluate((x) => window.__mlLive.source.setSpeed(x), speed);
  await until(async () => (await pageState(page)).speed === speed, 10_000, `speed ${speed}`);
  if (!args.paused) await page.evaluate(() => window.__mlLive.source.play());
  await new Promise((done) => setTimeout(done, warmS * 1000));
  out.tasks = await page.evaluate((drop) => {
    const s = window.__marketlabScheduler;
    const ids = s.tasks.map((t) => t.id);
    for (const id of drop) {
      const at = s.tasks.findIndex((t) => t.id === id);
      if (at >= 0) s.tasks.splice(at, 1);
      s.taskMs.delete(id);
    }
    const acc = { frames: 0, ticks: 0, totalMs: 0, tasks: {}, painted: {}, intervals: [] };
    window.__profAcc = acc;
    const prevFrame = s.onFrame;
    const prevTick = s.onAnimationFrame;
    s.onAnimationFrame = (interval) => {
      prevTick?.(interval);
      acc.ticks++;
      acc.intervals.push(interval);
    };
    s.onFrame = (sample) => {
      prevFrame?.(sample);
      acc.frames++;
      acc.totalMs += sample.totalMs;
      for (const [id, ms] of sample.tasks) acc.tasks[id] = (acc.tasks[id] ?? 0) + ms;
      for (const id of sample.paintedIds) acc.painted[id] = (acc.painted[id] ?? 0) + 1;
    };
    return ids;
  }, drop);

  const cdp = await browser.context.newCDPSession(page);
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 250 });
  const traceDone = new Promise((done) => cdp.once("Tracing.tracingComplete", done));
  await cdp.send("Tracing.start", { categories: CATEGORIES, transferMode: "ReturnAsStream" });
  await cdp.send("Profiler.start");
  const pids = browserPids(browser.profile);
  const cpu0 = sumCpu(pids);
  const srv0 = sumCpu([server.child.pid]);
  const load0 = readFileSync("/proc/loadavg", "utf8").split(" ")[0];
  const t0 = Date.now();
  await new Promise((done) => setTimeout(done, seconds * 1000));
  const wallS = (Date.now() - t0) / 1000;
  const cpu1 = sumCpu(pids);
  const srv1 = sumCpu([server.child.pid]);
  const load1 = readFileSync("/proc/loadavg", "utf8").split(" ")[0];
  const { profile } = await cdp.send("Profiler.stop");
  await cdp.send("Tracing.end");
  const { stream } = await traceDone;
  let text = "";
  for (;;) {
    const chunk = await cdp.send("IO.read", { handle: stream, size: 1 << 20 });
    text += chunk.base64Encoded ? Buffer.from(chunk.data, "base64").toString("utf8") : chunk.data;
    if (chunk.eof) break;
  }
  await cdp.send("IO.close", { handle: stream });
  const acc = await page.evaluate(() => {
    const a = window.__profAcc;
    window.__profAcc = null;
    return a;
  });
  const trace = JSON.parse(text);
  const events = Array.isArray(trace) ? trace : trace.traceEvents;
  if (args.trace) writeFileSync(resolve(String(args.trace)), text);

  out.wallS = wallS;
  out.load = [Number(load0), Number(load1)];
  out.browserCpu = cpuDelta(cpu0, cpu1);
  out.serverCpu = cpuDelta(srv0, srv1);
  out.trace = analyseTrace(events).slice(0, 12);
  out.js = analyseProfile(profile);
  const intervals = acc.intervals.slice().sort((a, b) => a - b);
  out.scheduler = {
    animationFramesPerS: acc.ticks / wallS,
    paintedFramesPerS: acc.frames / wallS,
    jsMsPerPaintedFrame: acc.frames ? acc.totalMs / acc.frames : 0,
    intervalP50: intervals[Math.floor(intervals.length * 0.5)] ?? null,
    intervalP99: intervals[Math.floor(intervals.length * 0.99)] ?? null,
    tasks: Object.entries(acc.tasks)
      .map(([id, ms]) => ({ id, msPerS: ms / wallS, paints: acc.painted[id] ?? 0, msPerPaint: acc.painted[id] ? ms / acc.painted[id] : 0 }))
      .sort((a, b) => b.msPerS - a.msPerS),
  };
  out.pageErrors = errors;

  const f = (x, d = 1) => x.toFixed(d);
  console.log(`${layout} at ${speed}x, ${f(wallS)} s, load ${out.load.join(" → ")}, dropped [${drop.join(",")}], switches [${browserArgs.join(" ")}]`);
  console.log(`  animation frames/s ${f(out.scheduler.animationFramesPerS)}, painted ${f(out.scheduler.paintedFramesPerS)}, interval p50 ${f(out.scheduler.intervalP50 ?? NaN)} p99 ${f(out.scheduler.intervalP99 ?? NaN)} ms, scheduler JS ${f(out.scheduler.jsMsPerPaintedFrame, 2)} ms/frame`);
  const browserTotal = out.browserCpu.reduce((a, r) => a + r.cpuS, 0);
  console.log(`  browser CPU ${f(browserTotal / wallS, 2)} cores; server ${f(out.serverCpu.reduce((a, r) => a + r.cpuS, 0) / wallS, 2)} cores`);
  for (const r of out.browserCpu.slice(0, 10)) console.log(`    ${r.thread.padEnd(24)} ${f((100 * r.cpuS) / wallS)} % of a core`);
  console.log("  render tasks (ms per wall second, paints, ms per paint):");
  for (const t of out.scheduler.tasks) console.log(`    ${t.id.padEnd(16)} ${f(t.msPerS)} ms/s  ${t.paints}  ${f(t.msPerPaint, 2)}`);
  console.log("  trace, busy per thread (ms per wall second) and top self time:");
  for (const th of out.trace.slice(0, 6)) {
    console.log(`    ${th.thread.padEnd(24)} ${f(th.busyMs / wallS)} ms/s ${Object.entries(th.counted).map(([k, n]) => `${k} ${f(n / wallS)}/s`).join(", ")}`);
    for (const s of th.self.slice(0, 8)) console.log(`      ${s.name.padEnd(40)} ${f(s.ms / wallS)} ms/s`);
  }
  console.log(`  JavaScript samples ${f(out.js.totalMs / wallS)} ms/s; by module (ms/s):`);
  for (const m of out.js.modules.slice(0, 18)) console.log(`    ${m.name.padEnd(48)} ${f(m.ms / wallS)}`);
  console.log("  top functions (ms/s):");
  for (const m of out.js.functions.slice(0, 20)) console.log(`    ${m.name.padEnd(70)} ${f(m.ms / wallS)}`);
  if (errors.length) console.log(`  page errors: ${errors.slice(0, 3).join(" | ")}`);
  await api(server.origin, "DELETE", `/api/sessions/${id}`);
} catch (error) {
  console.error(`FAIL ${error instanceof Error ? error.stack : String(error)}`);
  code = 1;
} finally {
  await browser?.close().catch(() => undefined);
  await server?.stop().catch(() => undefined);
  work.cleanup();
}
if (args.out) writeFileSync(resolve(String(args.out)), JSON.stringify(out, null, 2));
process.exitCode = code;
