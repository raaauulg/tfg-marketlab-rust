// Helpers of the end-to-end tests of Sesiones: the server (`marketlab-dash serve`, also `--offline`), a static site
// written by `marketlab-dash export-static`, the most minimal file server (no ranges, no index fallback: what any
// web host offers), the captures audited for text that does not fit, and the downloads of the page.
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { ALLOW, auditOverflow, formatOverflow } from "../overflow.mjs";

export const LOCALES = { es: "es-ES", en: "en-US" };

let failures = 0;
/** One check: printed, and counted when it fails. */
export function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
  return ok;
}
export function failed() {
  return failures;
}

/** Writes the settings of a server whose sessions and library live in `dir`. */
export function settingsIn(dir) {
  mkdirSync(join(dir, "library"), { recursive: true });
  const settings = join(dir, "dashboard.toml");
  writeFileSync(settings, `state_dir = "${join(dir, "live")}"\nlibrary_dir = "${join(dir, "library")}"\n`);
  return settings;
}

/** Starts `marketlab-dash serve` (with `--offline` when asked); resolves once it listens. */
export async function startDash({ bin, dist, port, dir, offline = false, log = false }) {
  if (!existsSync(bin)) throw new Error(`no server binary at ${bin}`);
  if (!existsSync(join(dist, "index.html"))) throw new Error(`no front end at ${dist}`);
  const settings = settingsIn(dir);
  const args = ["serve", "--addr", `127.0.0.1:${port}`, "--web", dist, "--data", settings, ...(offline ? ["--offline"] : [])];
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
  return { origin, stop, settings };
}

/** `marketlab-dash export-static` of the library of `settings` into `out`; returns its JSON answer. */
export function exportStatic({ bin, dist, settings, out, recordings }) {
  const args = ["export-static", "--out", out, "--web", dist, "--data", settings, ...(recordings ? ["--recordings", recordings.join(",")] : ["--all"])];
  const run = spawnSync(bin, args, { encoding: "utf8", env: { ...process.env, MARKETLAB_EXT: "", MARKETLAB_REPLAY_DIR: "" } });
  if (run.status !== 0) throw new Error(`export-static failed (${run.status}): ${run.stderr}`);
  return JSON.parse(run.stdout);
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

/**
 * The plainest file server: every file whole with `200` (a `Range` header is ignored), `404` for anything else,
 * no index fallback but `/`. `requests` lists what was asked, with the status given.
 */
export async function startPlain(root, port) {
  const requests = [];
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
    const rel = normalize(path === "/" ? "/index.html" : path).replace(/^([/\\])+/, "");
    const file = join(root, rel);
    if (rel.split(sep).includes("..") || !existsSync(file) || !statSync(file).isFile()) {
      requests.push({ path, status: 404, range: request.headers.range ?? null });
      response.writeHead(404).end();
      return;
    }
    requests.push({ path, status: 200, range: request.headers.range ?? null });
    response.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Content-Length": statSync(file).size });
    createReadStream(file).pipe(response);
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    stop: () =>
      new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done(undefined));
      }),
  };
}

/** JSON request to the server: `{ status, body }`. */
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
    // Not JSON.
  }
  return { status: response.status, body: parsed };
}

export async function until(check, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 150));
  }
}

/** Makes a session through the API, lets it reach its horizon and saves it under `name`; returns its row. */
export async function recordSession(origin, request, name, description) {
  const created = await api(origin, "POST", "/api/sessions", { speed: 0, warmup_s: 0, ...request });
  if (created.status !== 201 && created.status !== 200) throw new Error(`session not created: ${JSON.stringify(created.body)}`);
  const id = created.body.id;
  await until(async () => (await api(origin, "GET", "/api/sessions")).body.find((s) => s.id === id)?.state === "finished", 120_000, `session ${id} at its horizon`);
  const saved = await api(origin, "POST", `/api/sessions/${id}/save`, { name, ...(description ? { description } : {}) });
  if (saved.status >= 300) throw new Error(`not saved: ${JSON.stringify(saved.body)}`);
  await api(origin, "DELETE", `/api/sessions/${id}`);
  return (await api(origin, "GET", `/api/recordings/${name}/info`)).body;
}

/** Opens a page and collects its page errors and console errors (`ignore`: console texts to leave out). */
export async function openPage(context, url, ignore = []) {
  const page = context.pages()[0] ?? (await context.newPage());
  const errors = [];
  page.on("pageerror", (error) => errors.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = `${message.text()} ${message.location()?.url ?? ""}`;
    if (!ignore.some((pattern) => pattern.test(text))) errors.push(`console: ${text}`);
  });
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { page, errors };
}

export const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));

/** A capture with its overflow audit; a warning fails the run. */
export async function capture(page, dir, name) {
  mkdirSync(dir, { recursive: true });
  // The notice of an alert of the live session floats over any screen: closed, as the other captures do.
  for (let i = 0; i < 5 && (await page.locator('[data-testid="toast-close"]').count()) > 0; i++) {
    await page.locator('[data-testid="toast-close"]').first().click({ timeout: 2_000 }).catch(() => undefined);
  }
  await settle(page);
  await page.screenshot({ path: join(dir, `${name}.png`), timeout: 120_000 });
  const report = await auditOverflow(page, { allow: ALLOW });
  console.error(formatOverflow(report, name));
  check(report.warnings.length === 0, `${name}: ${report.warnings.length} overflow warnings`);
  return report.warnings.length;
}

export const byId = (page, id) => page.locator(`[data-testid="${id}"]`);

/** Runs `act` and collects every download it starts within `ms`, read as text or bytes. */
export async function downloads(page, act, count, ms = 60_000) {
  const files = [];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`only ${files.length} of ${count} downloads in ${ms} ms`)), ms);
    page.on("download", async function onDownload(download) {
      const path = await download.path();
      files.push({ name: download.suggestedFilename(), bytes: readFileSync(path) });
      if (files.length >= count) {
        clearTimeout(timer);
        page.off("download", onDownload);
        resolve(files);
      }
    });
  });
  await act();
  return done;
}

/** Lines of a CSV text, without the last empty one. */
export function csvLines(bytes) {
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
