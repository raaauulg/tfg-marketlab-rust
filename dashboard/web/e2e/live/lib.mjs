// Helpers of the live end-to-end tests: the server process, its HTTP API, a static file server for the
// recordings played without a server, and what the page under test exposes (`?e2e=1` puts the live source and
// its session on `window.__mlLive`, see `src/core/sources/liveSource.ts`).
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DASH_HOME = process.env.DASH_HOME ?? resolve(here, "..", "..", "..", "..", "..");

/** Default locations: the release binary of the workspace and the front end built for these tests. */
export const DEFAULTS = {
  bin: join(process.env.CARGO_TARGET_DIR ?? join(DASH_HOME, "target"), "release", "marketlab-dash"),
  dist: join(DASH_HOME, "tmp", "dist-integ"),
  port: 8510,
  staticPort: 8511,
};

/** A fresh scratch directory under `tmp/` of the dashboard, removed by `cleanup()`. */
export function scratch(prefix) {
  const base = join(DASH_HOME, "tmp");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, `${prefix}-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Starts `marketlab-dash serve` with its live sessions and library inside `dir`, the front end of `dist` and
 * the test routes. Resolves once it listens; `stop()` ends it (SIGTERM, then SIGKILL after 5 s).
 */
export async function startServer({ bin = DEFAULTS.bin, dist = DEFAULTS.dist, port = DEFAULTS.port, dir, debugApi = true, log = false }) {
  if (!existsSync(bin)) throw new Error(`no server binary at ${bin} (heavy cargo build --release --offline -p marketlab-dash)`);
  if (!existsSync(join(dist, "index.html"))) throw new Error(`no front end at ${dist} (npx vite build --outDir ${dist})`);
  const settings = join(dir, "dashboard.toml");
  writeFileSync(settings, `state_dir = "${join(dir, "live")}"\nlibrary_dir = "${join(dir, "library")}"\n`);
  const args = ["serve", "--addr", `127.0.0.1:${port}`, "--web", dist, "--data", settings, ...(debugApi ? ["--debug-api"] : [])];
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MARKETLAB_EXT: "", MARKETLAB_REPLAY_DIR: "" } });
  const stderr = [];
  child.stderr.on("data", (chunk) => {
    stderr.push(String(chunk));
    if (log) process.stderr.write(`[server] ${chunk}`);
  });
  const origin = await new Promise((done, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error(`the server did not start in 30 s: ${stderr.join("")}`)), 30_000);
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      const match = out.match(/listening on (http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        done(match[1]);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`the server exited with ${code}: ${stderr.join("")}`));
    });
  });
  const stop = () =>
    new Promise((done) => {
      if (child.exitCode !== null) return done(child.exitCode);
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      child.once("exit", (code) => {
        clearTimeout(kill);
        done(code);
      });
      child.kill("SIGTERM");
    });
  return { origin, child, stop, stderr };
}

/** JSON request to the server; resolves with `{ status, body }` (body parsed when it is JSON). */
export async function api(origin, method, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: kept as text.
  }
  return { status: response.status, body: parsed };
}

/** Polls `check` until it returns a truthy value or `ms` pass. */
export async function until(check, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".mlrec": "application/octet-stream",
};

/**
 * A plain static file server for `roots` (first match wins), with single `bytes=` ranges, as any file server
 * would offer: this is the front end opened without the simulator server.
 */
export async function startStatic(roots, port = DEFAULTS.staticPort) {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
    const rel = normalize(path === "/" ? "/index.html" : path).replace(/^([/\\])+/, "");
    if (rel.split(sep).includes("..")) {
      response.writeHead(400).end();
      return;
    }
    const file = roots.map((root) => join(root, rel)).find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
    if (!file) {
      response.writeHead(404).end();
      return;
    }
    const size = statSync(file).size;
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
    if (range && (range[1] !== "" || range[2] !== "")) {
      const start = range[1] === "" ? Math.max(0, size - Number(range[2])) : Number(range[1]);
      const end = range[1] === "" || range[2] === "" ? size - 1 : Math.min(size - 1, Number(range[2]));
      if (start >= size || end < start) {
        response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
        return;
      }
      response.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
      createReadStream(file, { start, end }).pipe(response);
      return;
    }
    response.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
    createReadStream(file).pipe(response);
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  return { origin: `http://127.0.0.1:${port}`, stop: () => new Promise((done) => server.close(() => done(undefined))) };
}

/** What the page under test shows, read from `window.__mlLive` (live) or from its state when it is absent. */
export function pageState(page) {
  return page.evaluate(() => {
    const live = window.__mlLive;
    if (!live) return null;
    const { source, sink } = live;
    const store = sink.store?.() ?? null;
    return {
      status: source.status,
      speed: source.speed,
      attempts: source.attempts,
      error: source.error,
      droppedFrames: source.droppedFrames,
      keyRequests: source.keyRequests,
      helloId: source.hello?.session?.id ?? null,
      verify: source.verify ?? null,
      warming: source.warming,
      lastQ: store ? store.lastQ : -1,
      baseQ: store ? store.baseQ : -1,
      timeNs: store ? store.timeNs : 0,
      staleLevels: store ? store.book.staleLevels : 0,
      lagMs: store?.slow?.perf?.lag_ms ?? null,
      hash: store?.slow?.hash?.log ?? null,
      totals: { ...sink.totals },
    };
  });
}

/** The book the page rebuilt, every level, best first: `{ q, bids: [[p, q]], asks: [[p, q]] }`. */
export function pageBook(page) {
  return page.evaluate(() => {
    const store = window.__mlLive.sink.store();
    const side = (s) => {
      const book = store.book.sideOf(s);
      const rows = [];
      for (let i = 0; i < book.length; i++) rows.push([book.prices[i], book.qtys[i]]);
      return s > 0 ? rows.reverse() : rows;
    };
    return { q: store.lastQ, bids: side(1), asks: side(-1) };
  });
}

/**
 * Compares the book of the page with the book of the kernel, level by level. Returns `null` when they are the
 * same, else a description of the first difference.
 */
export function compareBooks(front, kernel) {
  if (front.q !== kernel.q) return `the page is at quantum ${front.q}, the kernel at ${kernel.q}`;
  for (const name of ["bids", "asks"]) {
    const a = front[name];
    const b = kernel[name];
    if (a.length !== b.length) return `${name}: ${a.length} levels on the page, ${b.length} in the kernel`;
    for (let i = 0; i < a.length; i++) {
      if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return `${name}[${i}]: page ${a[i]} vs kernel ${b[i]}`;
    }
  }
  return null;
}

/** Quantiles of a list of numbers (nearest rank). */
export function quantiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => (sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]);
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.length ? sorted[sorted.length - 1] : NaN };
}

/** Opens a page of the application with the test hooks; page errors are collected in `errors`. */
export async function openPage(context, url) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`[console] ${message.text()}`);
  });
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  return { page, errors };
}
