#!/usr/bin/env node
// End-to-end test of the live terminal: the server, the front end it serves and a headless browser.
//
//   source tools/env.sh
//   heavy cargo build --release --offline -p marketlab-dash          # the server
//   (cd repo/dashboard/web && heavy npx vite build --outDir $DASH_HOME/tmp/dist-integ --emptyOutDir)
//   node repo/dashboard/web/e2e/live/run.mjs [--shots <dir>] [--port 8510] [--bin <server>] [--dist <dir>]
//                                            [--require-badge] [--strict-overflow] [--log]
//
// What it does, in about a minute and a half (it fails past three):
//   1. a `sintetico` session in the page: hello, the history of the warm-up and the live stream; 1x and 10x
//      with the keyboard shortcuts (achieved speed measured on the page); pause; step; a dropped WebSocket that
//      reconnects and resumes where it was, without emptying the store; play again; save the session;
//   2. at several paused quanta, the book the page rebuilt from the frames is compared, level by level and on
//      every level, with the book of the kernel (`GET /api/sessions/{id}/debug/book`, `serve --debug-api`);
//   3. a pure `sintetico` session of 2 s: the `verify` event reaches the page and matches version 1.0
//      (log hash 89128788…, economic hash 31ca2f2a…); with `--require-badge` the page must also say so
//      («idéntico a la v1.0»);
//   4. with the server stopped, the saved recording plays in the front end served by a plain file server.
// Screenshots of every step go to `--shots` (default `shots/h1-integracion/` of the dashboard), each audited for
// text that does not fit (`../overflow.mjs`): the warnings are listed, and fail the run with
// `--strict-overflow`. The exit code is 0 only when every check passed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { auditOverflow, formatOverflow } from "../overflow.mjs";
import { api, compareBooks, DASH_HOME, DEFAULTS, openPage, pageBook, pageState, scratch, startServer, startStatic, until } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const shots = resolve(String(args.shots ?? join(DASH_HOME, "shots", "h1-integracion")));
const port = Number(args.port ?? DEFAULTS.port);
const bin = String(args.bin ?? DEFAULTS.bin);
const dist = resolve(String(args.dist ?? DEFAULTS.dist));
const BUDGET_MS = 180_000;
const EXPECTED = { log: "89128788", econ: "31ca2f2a" };

const started = Date.now();
const results = [];
let failures = 0;
let overflowWarnings = 0;

function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;

async function shot(page, name) {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
  const path = join(shots, `${name}.png`);
  await page.screenshot({ path, timeout: 120_000 });
  const report = await auditOverflow(page);
  overflowWarnings += report.warnings.length;
  if (report.warnings.length > 0) console.log(`     ${name}.png: ${report.warnings.length} overflow warning(s)\n${formatOverflow(report)}`);
  else console.log(`     ${name}.png (no overflow)`);
  if (args["strict-overflow"]) check(`${name}: no overflow`, report.warnings.length === 0);
}

/** Achieved speed over `ms` of wall time, from the simulated clock of the page. */
async function achievedSpeed(page, ms) {
  const a = await pageState(page);
  const t0 = Date.now();
  await new Promise((done) => setTimeout(done, ms));
  const b = await pageState(page);
  return (b.timeNs - a.timeNs) / 1e9 / ((Date.now() - t0) / 1000);
}

async function press(page, key) {
  await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  await page.keyboard.press(key);
}

/** Compares the page's book with the kernel's at the quantum the paused session is at. */
async function bookMatches(page, origin, id, label) {
  const kernel = (await api(origin, "GET", `/api/sessions/${id}/debug/book`)).body;
  await until(async () => (await pageState(page)).lastQ === kernel.q, 10_000, `the page at quantum ${kernel.q}`);
  const front = await pageBook(page);
  const diff = compareBooks(front, kernel);
  return check(`book at q ${kernel.q} (${label}) equals the kernel's`, diff === null, diff ?? `${front.bids.length} bid and ${front.asks.length} ask levels`);
}

const work = scratch("integ-e2e");
const staticDir = join(work.dir, "static");
mkdirSync(join(staticDir, "rec"), { recursive: true });
mkdirSync(shots, { recursive: true });
let server = null;
let files = null;
let browser = null;
const watchdog = setTimeout(() => {
  console.error(`FAIL the run took more than ${BUDGET_MS / 1000} s`);
  process.exitCode = 1;
  void shutdown().then(() => process.exit(1));
}, BUDGET_MS + 60_000);

async function shutdown() {
  await browser?.close().catch(() => undefined);
  browser = null;
  await files?.stop().catch(() => undefined);
  files = null;
  await server?.stop().catch(() => undefined);
  server = null;
}

try {
  server = await startServer({ bin, dist, port, dir: work.dir, log: Boolean(args.log) });
  const origin = server.origin;
  console.log(`server ${origin} (${elapsed()})`);
  const meta = (await api(origin, "GET", "/api/meta")).body;
  const presets = Object.fromEntries((meta.presets ?? []).map((preset) => [preset.id, preset]));
  check("meta lists the synthetic preset as available", presets.sintetico?.available === true);
  console.log(`     referencia-26sep: ${presets["referencia-26sep"]?.available ? "available" : `unavailable (${presets["referencia-26sep"]?.missing})`}`);

  browser = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  const { context } = browser;

  // ---- 1. a live session in the page -------------------------------------------------------------------
  const created = await api(origin, "POST", "/api/sessions", { preset: "sintetico", seed: 1, duration_s: 600, warmup_s: 20, seats: 1, speed: 1, name: "integ-h1" });
  check("POST /api/sessions creates the session", created.status === 201, `${created.status} ${created.body?.error ?? created.body?.id}`);
  const id = created.body.id;
  const { page, errors } = await openPage(context, `${origin}/?source=live&session=${id}&e2e=1&lang=es&labels=1`);
  await until(async () => {
    const state = await pageState(page);
    return state && state.helloId === id && state.lastQ > 200 && state.status === "playing" && state.warming === null;
  }, 60_000, "hello, the warm-up and the live stream");
  let state = await pageState(page);
  check("hello and the whole warm-up history reached the page", state.baseQ === 0 && state.lastQ >= 200, `baseQ ${state.baseQ}, lastQ ${state.lastQ}`);
  const speed1 = await achievedSpeed(page, 3000);
  check("1x: the page follows the wall clock", speed1 > 0.7 && speed1 < 1.3, `${speed1.toFixed(2)}x`);
  await shot(page, "01-directo-1x");

  for (let i = 0; i < 3; i++) {
    await press(page, "+");
    await new Promise((done) => setTimeout(done, 150));
  }
  await until(async () => (await pageState(page)).speed === 10, 10_000, "speed 10");
  const info10 = (await api(origin, "GET", "/api/sessions")).body[0];
  check("10x: the shortcut reached the server", info10.speed === 10, `server speed ${info10.speed}`);
  await new Promise((done) => setTimeout(done, 500));
  const speed10 = await achievedSpeed(page, 4000);
  check("10x: the page shows ten simulated seconds per second", speed10 > 7 && speed10 < 12, `${speed10.toFixed(2)}x`);
  await shot(page, "02-directo-10x");

  await press(page, " ");
  await until(async () => (await pageState(page)).status === "paused", 10_000, "paused");
  const serverPaused = await until(async () => (await api(origin, "GET", "/api/sessions")).body[0].state === "paused", 5_000, "the server paused");
  const a = await pageState(page);
  await new Promise((done) => setTimeout(done, 1000));
  const b = await pageState(page);
  check("pause: the session stops on both ends", Boolean(serverPaused) && a.lastQ === b.lastQ, `q ${a.lastQ} → ${b.lastQ}`);
  await shot(page, "03-pausa");

  // ---- 2. the book of the page against the kernel -------------------------------------------------------
  await bookMatches(page, origin, id, "paused");
  const before = (await pageState(page)).lastQ;
  await press(page, ".");
  await until(async () => (await pageState(page)).lastQ === before + 1, 10_000, "one step");
  check("step: «.» advances one quantum", true, `q ${before} → ${before + 1}`);
  await bookMatches(page, origin, id, "after one step");
  for (const quanta of [7, 49, 123]) {
    await page.evaluate((n) => window.__mlLive.source.step(n), quanta);
    await bookMatches(page, origin, id, `after a step of ${quanta}`);
  }
  await shot(page, "04-paso");

  // ---- reconnection ---------------------------------------------------------------------------------------
  const kept = await pageState(page);
  await page.evaluate(() => window.__mlLive.source.socket.close(4000, "dropped by the test"));
  await until(async () => (await pageState(page)).status === "connecting", 5_000, "the page to notice the drop");
  await until(async () => {
    const s = await pageState(page);
    return s.status === "paused" && s.attempts === 0;
  }, 15_000, "the reconnection");
  state = await pageState(page);
  check("reconnection: the page resumes paused, with its store", state.baseQ === kept.baseQ && state.lastQ === kept.lastQ, `baseQ ${state.baseQ}, lastQ ${kept.lastQ} → ${state.lastQ}`);
  const url = await page.evaluate(() => window.__mlLive.source.url);
  check("reconnection: it asks for the stream from where it was", url.includes(`from_q=${kept.lastQ + 1}`), url);
  await page.evaluate(() => window.__mlLive.source.step(10));
  await bookMatches(page, origin, id, "after the reconnection");
  await press(page, " ");
  await until(async () => (await pageState(page)).status === "playing", 10_000, "playing again");
  const resumed = await achievedSpeed(page, 2000);
  check("play after the reconnection", resumed > 5, `${resumed.toFixed(1)}x`);
  await shot(page, "05-reconexion");

  // ---- the desk: `seats.pos` / `cash` (lots, tick·lot) against the desk's trades on the tape -------------
  const buy = await page.evaluate(() => window.__mlLive.source.inject({ kind: "large_order", seat: 0, side: 1, qty: 3000 }));
  const sell = await page.evaluate(() => window.__mlLive.source.inject({ kind: "large_order", seat: 0, side: -1, qty: 1000 }));
  check("desk orders accepted", buy.ok && sell.ok, `${buy.reason ?? "ok"} / ${sell.reason ?? "ok"}`);
  await new Promise((done) => setTimeout(done, 3000));
  const desk = await page.evaluate(() => {
    const store = window.__mlLive.sink.store();
    const trades = store.trades;
    let lots = 0;
    let cash = 0;
    let bought = 0;
    let soldNotional = 0;
    for (let seq = trades.first; seq < trades.count; seq++) {
      const at = seq & trades.mask;
      const taker = trades.tg[at] === 253;
      const maker = trades.mg[at] === 253;
      if (!taker && !maker) continue;
      const side = taker ? (trades.a[at] > 0 ? 1 : -1) : trades.a[at] > 0 ? -1 : 1;
      const notional = (store.feed.price_base + trades.p[at]) * trades.q[at];
      lots += side * trades.q[at];
      cash -= side * notional;
      if (side > 0) bought += trades.q[at];
      else soldNotional += notional;
    }
    const seat = store.agents.desk.seat("0");
    return { lots, cash, bought, soldNotional, position: seat?.position, seatCash: seat?.cash, complete: trades.first === 0 };
  });
  // The model charges the desk's fees on the balances (at most 10 bp: in lots on what it bought, in tick·lot on
  // what it sold), so the seat's figures differ from the tape by that much and no more.
  const fee = 10 / 1e4;
  check(
    "seats.pos is in lots and follows the tape",
    desk.complete && desk.position <= desk.lots + 1e-9 && desk.position >= desk.lots - fee * desk.bought - 1e-9 && desk.lots === 2000,
    `tape ${desk.lots} lots, seat ${desk.position}`,
  );
  check(
    "seats.cash is in tick·lot and follows the tape",
    desk.seatCash <= desk.cash + 1e-6 && desk.seatCash >= desk.cash - fee * desk.soldNotional - 1e-6,
    `tape ${desk.cash.toFixed(0)}, seat ${desk.seatCash?.toFixed(0)} tick·lot`,
  );
  state = await pageState(page);
  // Levels a key frame drops without naming them are mostly the ones emptied during the key quantum itself
  // (see `Book.staleLevels`); the book checks above are what proves the book right.
  check("no message the page could not read", state.totals.errors === 0, `dropped frames ${state.droppedFrames}, key requests ${state.keyRequests}, errors ${state.totals.errors}, levels swept by key frames ${state.staleLevels}`);

  // ---- save -------------------------------------------------------------------------------------------------
  const saved = await api(origin, "POST", `/api/sessions/${id}/save`, { name: "integ-h1" });
  check("save: the recording is in the library", saved.status === 200 && saved.body.name === "integ-h1.mlrec", JSON.stringify(saved.body));
  const download = await fetch(`${origin}${saved.body.url}`);
  const bytes = new Uint8Array(await download.arrayBuffer());
  writeFileSync(join(staticDir, "rec", "integ-h1.mlrec"), bytes);
  console.log(`     integ-h1.mlrec: ${bytes.length} bytes`);
  check("no page errors (live session)", errors.length === 0, errors.slice(0, 3).join(" | "));
  await page.close();
  check("DELETE closes the session", (await api(origin, "DELETE", `/api/sessions/${id}`)).status === 204);

  // ---- 3. a pure synthetic session of 2 s and its verification ------------------------------------------
  const pure = await api(origin, "POST", "/api/sessions", { preset: "sintetico", seed: 1, duration_s: 2, warmup_s: 0, speed: 1 });
  check("a pure synthetic session of 2 s", pure.status === 201, String(pure.status));
  const second = await openPage(context, `${origin}/?source=live&session=${pure.body.id}&e2e=1&lang=es&labels=1`);
  const verify = await until(async () => (await pageState(second.page))?.verify, 30_000, "the verify event");
  check(
    "verify reaches the page and matches version 1.0",
    verify.match === true && String(verify.log_hash).startsWith(EXPECTED.log) && String(verify.econ_hash).startsWith(EXPECTED.econ),
    `${verify.reference} · ${String(verify.log_hash).slice(0, 8)}… / ${String(verify.econ_hash).slice(0, 8)}… · ${verify.events} events · match ${verify.match}`,
  );
  await until(async () => (await pageState(second.page)).status === "finished", 10_000, "finished");
  const shown = await second.page.evaluate(() => /idéntic[oa] a la v1\.0/i.test(document.body.innerText));
  if (args["require-badge"]) check("the page says «idéntico a la v1.0»", shown);
  else console.log(`${shown ? "ok  " : "note"} the page says «idéntico a la v1.0»: ${shown ? "yes" : "no readout of the verify event in the page yet (see the report)"}`);
  await shot(second.page, "06-verificacion");
  check("no page errors (pure session)", second.errors.length === 0, second.errors.slice(0, 3).join(" | "));
  await second.page.close();
  await api(origin, "DELETE", `/api/sessions/${pure.body.id}`);

  // ---- 4. the recording without the server ----------------------------------------------------------------
  await server.stop();
  server = null;
  files = await startStatic([dist, staticDir]);
  const offline = await openPage(context, `${files.origin}/?source=recording&rec=/rec/integ-h1.mlrec&lang=es&labels=1`);
  const clock = () => offline.page.locator('[data-testid="clock"]:visible').first().innerText();
  const c0 = await until(async () => {
    const text = (await clock()).trim();
    return text && !/^00:00:00([,.]0)?$/.test(text) ? text : null;
  }, 30_000, "the recording to play");
  await new Promise((done) => setTimeout(done, 2000));
  const c1 = (await clock()).trim();
  check("the saved recording plays without the server", c1 !== c0, `clock ${c0} → ${c1}`);
  const hash = (await offline.page.locator('[data-testid="hash"]:visible').first().innerText()).trim();
  check("the recording carries the hash of the session", /[0-9a-f]{4}/.test(hash), hash);
  await shot(offline.page, "07-grabacion-sin-servidor");
  check("no page errors (recording)", offline.errors.length === 0, offline.errors.slice(0, 3).join(" | "));
  await offline.page.close();
} catch (error) {
  check("the run completed", false, error instanceof Error ? error.message : String(error));
} finally {
  await shutdown();
  clearTimeout(watchdog);
  work.cleanup();
}

const took = Date.now() - started;
check(`the run took less than ${BUDGET_MS / 1000} s`, took < BUDGET_MS, `${(took / 1000).toFixed(1)} s`);
console.log(`\n${results.length - failures} of ${results.length} checks passed; ${overflowWarnings} overflow warning(s); shots in ${shots}`);
process.exitCode = failures === 0 ? 0 : 1;
