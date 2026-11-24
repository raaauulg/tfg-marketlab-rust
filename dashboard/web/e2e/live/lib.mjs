// Helpers of the live end-to-end tests: the server process, its HTTP API, a static file server for the
// recordings played without a server, and what the page under test exposes (`?e2e=1` puts the live source and
// its session on `window.__mlLive`, see `src/core/sources/liveSource.ts`).
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** The front end's directory (`web/` of the workspace). */
const WEB = resolve(here, "..", "..");

/**
 * Where the tests leave their screenshots unless told (`--shots <dir>`): `DASH_E2E_SHOTS`, else `shots/` of the
 * front end's directory, which git ignores. Each test writes into a directory of its own under it.
 */
export const SHOTS = process.env.DASH_E2E_SHOTS ?? join(WEB, "shots");

/**
 * Default locations: the release binary of the workspace (under `CARGO_TARGET_DIR` when set) and the front end
 * built for these tests (`DASH_E2E_DIST`, else the build output of `npx vite build`); the ports of the server
 * and of the plain file server (`--port` / `--static-port`, or `DASH_E2E_PORT` / `DASH_E2E_STATIC_PORT`).
 */
export const DEFAULTS = {
  bin: join(process.env.CARGO_TARGET_DIR ?? resolve(WEB, "..", "target"), "release", "marketlab-dash"),
  dist: process.env.DASH_E2E_DIST ?? join(WEB, "dist"),
  port: Number(process.env.DASH_E2E_PORT ?? 8510),
  staticPort: Number(process.env.DASH_E2E_STATIC_PORT ?? 8511),
};

/** A fresh scratch directory (under `DASH_E2E_TMP`, else the system's temporary directory), removed by `cleanup()`. */
export function scratch(prefix) {
  const base = process.env.DASH_E2E_TMP ?? tmpdir();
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
      e2eLagMs: sink.endToEndLagMs?.() ?? null,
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

/**
 * What the price ladder painted, from the register of canvas text (`panels/shared/canvasLabels.ts`, on with
 * `?labels=1`). The ladder registers one entry per visible row under `ladder.rows`, with the texts it painted:
 * «bid|ask<TAB>price<TAB>quantity<TAB>running total» (a field is empty when that text was not painted). Without
 * those entries (an older ladder) every text it painted (`ladder`) is read instead: rows are told apart by their
 * top edge; in a row, the price is the text nearest to the middle of the canvas, the bid quantity and its running
 * total are on its left (the total at the outer edge), the ask ones on its right. Returns `{ source, lang, feed,
 * q, rows: [{ price, bid?, bidCum?, ask?, askCum? }] }` with every figure as painted (human units).
 */
export async function paintedLadder(page) {
  const raw = await page.evaluate(() => {
    const all = (window.__mlCanvasLabels?.() ?? []).filter((label) => label.panel === "panel-ladder");
    const source = all.some((label) => label.source === "ladder.rows") ? "ladder.rows" : "ladder";
    const store = window.__mlLive?.sink?.store?.();
    return {
      source,
      lang: document.documentElement.lang || "es",
      labels: all.filter((label) => label.source === source),
      feed: store ? { tick: store.feed.tick_size, lot: store.feed.lot_size, base: store.feed.price_base } : null,
      q: store ? store.lastQ : -1,
    };
  });
  const number = (text) => {
    let t = String(text).replace(/[\s\u00a0\u202f]/g, "").replace(/\u2212/g, "-");
    t = raw.lang.startsWith("es") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
    return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
  };
  if (raw.source === "ladder.rows") {
    const rows = [];
    for (const label of raw.labels) {
      const [side, price, qty, cum] = String(label.text).split("\t");
      const name = side === "bid" ? "bid" : side === "ask" ? "ask" : null;
      if (!name) continue;
      const row = { top: Math.round(label.top), side: name, price: number(price ?? "") };
      if (qty) row[name] = number(qty);
      if (cum) row[`${name}Cum`] = number(cum);
      rows.push(row);
    }
    return { source: raw.source, lang: raw.lang, feed: raw.feed, q: raw.q, rows };
  }
  const byRow = new Map();
  for (const label of raw.labels) {
    const value = number(label.text);
    if (!Number.isFinite(value)) continue;
    const key = Math.round(label.top);
    if (!byRow.has(key)) byRow.set(key, []);
    byRow.get(key).push({ ...label, value, centre: label.left + label.width / 2 });
  }
  const rows = [];
  for (const [top, labels] of [...byRow].sort((a, b) => a[0] - b[0])) {
    const middle = (labels[0].clip.left + labels[0].clip.right) / 2;
    const price = labels.reduce((best, label) => (Math.abs(label.centre - middle) < Math.abs(best.centre - middle) ? label : best));
    const row = { top, price: price.value };
    for (const label of labels) {
      if (label === price) continue;
      if (label.centre < price.left) {
        // left of the price: the bid side; its running total sits against the left edge
        const outer = label.left - label.clip.left < price.left - (label.left + label.width);
        row[outer ? "bidCum" : "bid"] = label.value;
      } else if (label.centre > price.left + price.width) {
        const outer = label.clip.right - (label.left + label.width) < label.left - (price.left + price.width);
        row[outer ? "askCum" : "ask"] = label.value;
      }
    }
    rows.push(row);
  }
  return { source: raw.source, lang: raw.lang, feed: raw.feed, q: raw.q, rows };
}

/**
 * Compares the ladder as painted with the book of the kernel (`GET …/debug/book`): every painted quantity and
 * running total, bucket by bucket (the grouping is read from the painted prices), and the best bid and ask.
 * Returns `null` when they agree, else a description of the first difference.
 */
export function compareLadder(painted, kernel) {
  const { feed, rows } = painted;
  if (!feed) return "the page has no store";
  if (painted.q !== kernel.q) return `the page is at quantum ${painted.q}, the kernel at ${kernel.q}`;
  const priced = rows.filter((row) => Number.isFinite(row.price));
  const withQty = priced.filter((row) => row.bid !== undefined || row.ask !== undefined);
  if (!withQty.some((row) => row.bid !== undefined) || !withQty.some((row) => row.ask !== undefined)) {
    return `no painted bid or ask row with a quantity (${withQty.length} rows; labels from «${painted.source}»)`;
  }
  const offsets = [...new Set(priced.map((row) => Math.round(row.price / feed.tick) - feed.base))].sort((a, b) => a - b);
  let group = Infinity;
  for (let i = 1; i < offsets.length; i++) group = Math.min(group, offsets[i] - offsets[i - 1]);
  if (!Number.isFinite(group) || group < 1) group = 1;
  // The painted figures have three decimals of the base unit.
  const close = (shown, lots) => Math.abs(shown - lots * feed.lot) <= 0.0005 + 1e-9;
  const sum = (levels, keep) => levels.reduce((total, [p, q]) => (keep(p) ? total + q : total), 0);
  let bestBid = -Infinity;
  let bestAsk = Infinity;
  // A painted row without a quantity is a bucket the kernel has no orders in.
  for (const row of priced) {
    if (row.bid !== undefined || row.ask !== undefined || row.bidCum !== undefined || row.askCum !== undefined) continue;
    const o = Math.round(row.price / feed.tick) - feed.base;
    const lots = sum(kernel.bids, (p) => p >= o && p < o + group) + sum(kernel.asks, (p) => p <= o && p > o - group);
    if (row.side === "bid" && sum(kernel.bids, (p) => p >= o && p < o + group) > 0) return `bid row ${row.price}: painted empty, kernel ${lots * feed.lot}`;
    if (row.side === "ask" && sum(kernel.asks, (p) => p <= o && p > o - group) > 0) return `ask row ${row.price}: painted empty, kernel ${lots * feed.lot}`;
  }
  for (const row of withQty) {
    const o = Math.round(row.price / feed.tick) - feed.base;
    if (row.bid !== undefined) {
      bestBid = Math.max(bestBid, o);
      const lots = sum(kernel.bids, (p) => p >= o && p < o + group);
      if (!close(row.bid, lots)) return `bid row ${row.price}: painted ${row.bid}, kernel ${lots * feed.lot}`;
      if (row.bidCum !== undefined && !close(row.bidCum, sum(kernel.bids, (p) => p >= o))) {
        return `bid row ${row.price}: painted total ${row.bidCum}, kernel ${sum(kernel.bids, (p) => p >= o) * feed.lot}`;
      }
    }
    if (row.ask !== undefined) {
      bestAsk = Math.min(bestAsk, o);
      const lots = sum(kernel.asks, (p) => p <= o && p > o - group);
      if (!close(row.ask, lots)) return `ask row ${row.price}: painted ${row.ask}, kernel ${lots * feed.lot}`;
      if (row.askCum !== undefined && !close(row.askCum, sum(kernel.asks, (p) => p <= o))) {
        return `ask row ${row.price}: painted total ${row.askCum}, kernel ${sum(kernel.asks, (p) => p <= o) * feed.lot}`;
      }
    }
  }
  const kernelBestBid = kernel.bids.length ? Math.floor(kernel.bids[0][0] / group) * group : null;
  const kernelBestAsk = kernel.asks.length ? Math.ceil(kernel.asks[0][0] / group) * group : null;
  if (kernelBestBid !== null && bestBid !== kernelBestBid) return `best bid painted at offset ${bestBid}, kernel ${kernelBestBid}`;
  if (kernelBestAsk !== null && bestAsk !== kernelBestAsk) return `best ask painted at offset ${bestAsk}, kernel ${kernelBestAsk}`;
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
