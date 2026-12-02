#!/usr/bin/env node
// Runs the benchmark scenarios of the application in the bundled headless browser and prints the tables.
//
//   node e2e/bench.mjs [--url http://127.0.0.1:8502] [--out bench.json] [--set main|charts|uplot|mem|all]
//                      [--seconds 20] [--single-process]
//
// The page must be the production build (`npm run build && npm run preview`). Each scenario is one page load
// with `?bench=…`; see `src/bench/bench.ts` for what the page measures.
//
// Every scenario of the application is measured twice:
//   "presentado"  the real pipeline: painted from requestAnimationFrame and shown. On a machine that
//                 composites in software the display cannot keep up, so fewer frames are painted than asked
//                 for; the time per painted frame is still the script time of a frame.
//   "forzado"     painted from a timer at exactly the requested cadence, not shown, and with every panel
//                 forced to finish its drawing inside the measured time (`gl.finish()`, canvas read-back):
//                 script plus rasterisation, at the true cadence.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { launchBrowser, parseArgs } from "./browser.mjs";

const args = parseArgs(process.argv.slice(2));
const base = String(args.url ?? "http://127.0.0.1:8502");
const seconds = Number(args.seconds ?? 20);
const set = String(args.set ?? "all");
const multiProcess = !args["single-process"];

/** Resident memory, in MiB, of the browser started from a profile and of all the processes it spawned. */
function residentMiB(profile) {
  try {
    const roots = execFileSync("pgrep", ["-f", profile], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
    const rows = execFileSync("ps", ["-eo", "pid=,ppid=,rss="], { encoding: "utf8" }).trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number));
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
    let kib = 0;
    for (const [pid, , rss] of rows) if (tree.has(pid)) kib += rss;
    return Math.round(kib / 1024);
  } catch {
    return null;
  }
}

async function runScenario(query, { timeoutMs = 600_000 } = {}) {
  const { context, close, profile } = await launchBrowser({
    viewport: { width: 1920, height: 1080 },
    locale: "es-ES",
    multiProcess,
    isolated: true,
    extraArgs: ["--enable-precise-memory-info"],
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const cdp = await context.newCDPSession(page);
    await page.goto(`${base}/?${query}`, { waitUntil: "load", timeout: 60_000 });
    await page.waitForSelector('html[data-bench="done"]', { state: "attached", timeout: timeoutMs });
    const result = await page.evaluate(() => window.__benchResult);
    await cdp.send("HeapProfiler.collectGarbage");
    const heap = await cdp.send("Runtime.getHeapUsage");
    result.process = {
      jsHeapUsedAfterGcMiB: +(heap.usedSize / 2 ** 20).toFixed(1),
      jsHeapTotalMiB: +(heap.totalSize / 2 ** 20).toFixed(1),
      backingStoreMiB: heap.backingStorageSize === undefined ? null : +(heap.backingStorageSize / 2 ** 20).toFixed(1),
      residentMiB: residentMiB(profile),
      multiProcess,
    };
    result.query = query;
    result.loadAverage = readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).map(Number);
    result.pageErrors = errors;
    return result;
  } finally {
    await close();
  }
}

const f = (x, digits = 2) => (x === undefined || x === null ? "–" : x.toFixed(digits));
const triple = (s, digits = 2) => (s && s.n > 0 ? `${f(s.p50, digits)} / ${f(s.p95, digits)} / ${f(s.max, digits)}` : "–");

const PANELS = ["heatmap", "ladder", "tape", "price", "spread", "depth-curve"];
const FEEDS = { rt10: "1× (10 tramas/s)", rt20: "cuanto de 50 ms (20 tramas/s)", fast: "rápido (10 cuantos/trama, 20 tramas/s)" };
/** The two ways every scenario is measured. */
const MODES = [
  ["presentado", "clock=raf&present=1&finish=0"],
  ["forzado", "clock=timer&present=0&finish=1"],
];

function table(header, rows) {
  return [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}

const results = [];
const run = async (query, options) => {
  process.stderr.write(`· ${query}\n`);
  const result = await runScenario(query, options);
  if (result.pageErrors.length) process.stderr.write(`  page errors: ${result.pageErrors.join(" | ")}\n`);
  results.push(result);
  return result;
};

const sections = [];

if (set === "all" || set === "main") {
  const frames = [];
  const panels = [];
  const data = [];
  for (const [mode, modeQuery] of MODES) {
    for (const [scenario, paints] of [["rt10", [10, 20, 60]], ["rt20", [20, 60]], ["fast", [20, 60]]]) {
      for (const paint of paints) {
        const r = await run(`bench=${scenario}&paint=${paint}&seconds=${seconds}&prefill=300&${modeQuery}`);
        const key = [FEEDS[scenario], String(paint), mode];
        frames.push([
          ...key, f(r.paint.ticksPerSecond, 1), f(r.paint.paintedPerSecond, 1), triple(r.paint.totalMs), f(r.paint.mainThreadMsPerSecond, 1),
          String(r.paint.over8ms), String(r.paint.over16ms), `${r.longTasks.count} (${f(r.longTasks.maxMs, 0)})`,
          triple(r.feed.latenessMs, 1), f(r.loadAverage[0], 1),
        ]);
        panels.push([...key, ...PANELS.map((id) => triple(r.paint.tasks[id]?.ms))]);
        if (mode === "presentado") {
          data.push([
            FEEDS[scenario], String(paint), triple(r.feed.bytesPerFrame, 0), triple(r.feed.decodeMs, 3), triple(r.feed.applyMs, 3),
            f(r.feed.depthHistoryMsPerQuantum * 1000, 0), f(r.feed.mainThreadMsPerSecond, 1),
          ]);
        }
      }
    }
  }
  sections.push(
    "## Fotograma completo (p50 / p95 / máx)\n\n" +
      table(
        ["alimentación", "pintado pedido (Hz)", "modo", "vueltas del bucle por s", "fotogramas con pintado por s", "JS por fotograma con pintado (ms)", "pintado (ms de hilo principal por s)",
          "fotogramas > 8 ms", "fotogramas > 16,7 ms", "tareas largas (máx ms)", "retraso de entrega de tramas (ms)", "carga del sistema"],
        frames,
      ),
    "## Por panel, por pintado (ms; p50 / p95 / máx)\n\n" + table(["alimentación", "pintado pedido (Hz)", "modo", ...PANELS], panels),
    "## Descodificado y almacenes, por trama (modo presentado)\n\n" +
      table(
        ["alimentación", "pintado pedido (Hz)", "bytes por trama", "descodificar (ms)", "aplicar al almacén (ms)", "historial de profundidad (µs por cuanto)", "datos (ms de hilo principal por s)"],
        data,
      ),
  );
}

if (set === "all" || set === "charts") {
  const rows = [];
  for (const [mode, modeQuery] of MODES) {
    for (const [candles, spreadWindow, prefill] of [[240, 60, 300], [600, 300, 700], [1800, 1800, 1900], [3600, 3600, 3700]]) {
      const r = await run(`bench=rt10&paint=60&seconds=${seconds}&prefill=${prefill}&${modeQuery}&candles=${candles}&spreadWindow=${spreadWindow}`);
      rows.push([
        String(candles), String((spreadWindow * 1e9) / r.params.quantumNs), mode,
        triple(r.paint.tasks.price?.ms), triple(r.paint.tasks.spread?.ms), triple(r.paint.totalMs),
      ]);
    }
  }
  sections.push(
    "## uPlot dentro de la espiga, con ventanas crecientes (1×, pintado pedido 60 Hz; p50 / p95 / máx)\n\n" +
      table(["velas en pantalla (más mid y perpetuo)", "puntos por serie del spread (2 series)", "modo", "price (ms)", "spread (ms)", "JS por fotograma con pintado (ms)"], rows),
  );
}

if (set === "all" || set === "uplot") {
  const rows = [];
  for (const forced of [0, 1]) {
    const r = await run(`bench=uplot&series=6&redraws=150&finish=${forced}`);
    for (const [points, s] of Object.entries(r.redrawMs)) rows.push(["6", points, forced ? "con lectura forzada" : "solo script", triple(s)]);
  }
  sections.push(
    "## uPlot aislado: seis series de líneas, 900 × 300 px, un punto nuevo por repintado (p50 / p95 / máx)\n\n" +
      table(["series", "puntos por serie", "medida", "setData + repintado (ms)"], rows),
  );
}

if (set === "all" || set === "mem") {
  const rows = [];
  for (const minutes of [0, 30, 120]) {
    const r = await run(`bench=mem&minutes=${minutes}&paint=20`, { timeoutMs: 1_800_000 });
    const m = r.memory;
    const mib = (bytes) => f(bytes / 2 ** 20, 1);
    rows.push([
      String(minutes), String(m.quantaHeld), String(m.tradesSeen), f(r.wallSeconds, 1), f(r.feed.quantaPerWallSecond, 0),
      mib(m.store.total), mib(m.store.depth), mib(m.store.trades), mib(m.store.touch), mib(m.store.candles), mib(m.store.refs),
      f(r.process.jsHeapUsedAfterGcMiB, 1), f(r.process.backingStoreMiB, 1), String(r.process.residentMiB),
      triple(r.feed.decodeMs, 3), triple(r.feed.applyMs, 3),
    ]);
  }
  sections.push(
    "## Memoria tras N minutos simulados (tramas de 10 cuantos, tan rápido como admite la página)\n\n" +
      table(
        ["minutos simulados", "cuantos recibidos", "operaciones", "pared (s)", "cuantos/s", "almacén, total (MiB)", "historial de profundidad (MiB)",
          "operaciones (MiB)", "toque (MiB)", "velas (MiB)", "perpetuo (MiB)", "montón JS tras GC (MiB)", "memoria de ArrayBuffer (MiB)", "RSS del navegador (MiB)",
          "descodificar/trama (ms)", "almacén/trama (ms)"],
        rows,
      ),
  );
}

const env = results[0]?.environment;
const report = [
  `Navegador: ${env?.userAgent}`,
  `WebGL: ${env?.renderer}`,
  `Ventana: ${env?.viewport?.join("×")} · DPR ${env?.devicePixelRatio} · núcleos ${env?.hardwareConcurrency} · aislamiento de origen ${env?.crossOriginIsolated} · procesos separados ${multiProcess}`,
  "",
  sections.join("\n\n"),
].join("\n");
console.log(report);
if (args.out) writeFileSync(String(args.out), JSON.stringify(results, null, 1));
