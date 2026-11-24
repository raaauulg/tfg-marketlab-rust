#!/usr/bin/env node
// End-to-end test of the Laboratorio against the real server (`marketlab-dash serve`), and the screenshots of
// its states with real sessions.
//
//   node e2e/lab/real.mjs [--flow] [--shots [<dir>]] [--bin <marketlab-dash>] [--dist <built front end>]
//                         [--port 8541] [--duration-s 1200] [--preset referencia-26sep]
//                         [--langs es,en] [--sizes 1440x900,1920x1080] [--log]
//
// --flow   a session with a desk seat and probes: a parameter applied with the twin (A rebuilt, B the world it
//          replaced, `since_q` of both at the swap), an own order now, another scheduled and withdrawn with its
//          ✕, a shock of the perpetual «as soon as possible» with the countdown of its rebuild, a withdrawal of
//          liquidity, A and B on screen with the impact; then the session runs to its horizon, is saved, and
//          `marketlab-dash verify --recording` replays the recording from its specification and action log:
//          a session with injections gives the same hashes (A and B) when it is run again. Then another
//          session, run to t ≥ 600 s, takes a rebuild that lasts longer than the 10 s an answer waits by default
//          (the change applied with the twin, and a shock): the page waits for it and says it was accepted, not
//          refused. Last, «New session with these parameters» opens a session of another window and horizon with
//          the changes of the list (closing the current one, as the server keeps one live session at a time).
// --shots  per language and size, a real session captured rebuilding, after the shock with its twin, and with
//          the ticket of the desk and a live order with the bound of its queue (`real-*`), each audited for
//          text that does not fit (overflow.mjs). Without either flag it does both.
//
// The front end must be built first (`npm run build`, which writes `web/dist`, or `--dist` with another build).
// The server runs with its sessions and library in a scratch directory that is removed at the end.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, DEFAULTS, openPage, scratch, SHOTS, startServer } from "../live/lib.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "../overflow.mjs";

const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? 8541);
const bin = String(args.bin ?? DEFAULTS.bin);
const dist = resolve(String(args.dist ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist")));
const durationS = Number(args["duration-s"] ?? 1200);
const presetArg = typeof args.preset === "string" ? args.preset : "referencia-26sep";
const both = !args.flow && !args.shots;
const LOCALES = { es: "es-ES", en: "en-US" };
const REBUILD_MS = 240_000;

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

async function setValue(page, testId, text) {
  const input = page.locator(`[data-testid="${testId}"]`);
  await input.click();
  await input.press("Control+A");
  await input.type(text);
  await input.press("Enter");
}

async function textOf(page, testId, scope = "") {
  return (await page.locator(`${scope} [data-testid="${testId}"]`.trim()).first().textContent({ timeout: 10_000 })) ?? "";
}

async function until(page, predicate, arg, timeout = 30_000) {
  await page.waitForFunction(predicate, arg, { timeout, polling: 200 });
}

/** Types a passive buy price `below` USDT below the touch the field shows (the market may move before the boundary). */
async function restBelowTouch(page, scope, below = 2) {
  const price = page.locator(`${scope} [data-testid="order-price"]`);
  const raw = ((await price.inputValue()) ?? "").replace(/[\s\u202f]/g, "");
  const decimal = raw.lastIndexOf(",") > raw.lastIndexOf(".") ? "," : ".";
  const touch = Number(raw.split(decimal === "," ? "." : ",").join("").replace(decimal, "."));
  await price.click();
  await price.press("Control+A");
  await price.type((touch - below).toFixed(2).replace(".", decimal));
  await price.press("Enter");
}

async function closeToasts(page) {
  for (let i = 0; i < 5 && (await page.locator('[data-testid="toast-close"]').count()) > 0; i++) {
    await page.locator('[data-testid="toast-close"]').first().click().catch(() => undefined);
    await page.waitForTimeout(100);
  }
}

/** Seconds of session time shown by the timeline. */
async function nowSeconds(page) {
  const [h, m, s] = (await textOf(page, "timeline-now")).split(":").map(Number);
  return h * 3600 + m * 60 + s;
}

function clock(seconds) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(Math.floor(seconds % 60))}`;
}

/** `since_q` of the feeds of the session as the page holds it. */
function sinceQ(page) {
  return page.evaluate(() => window.__mlLive?.sink?.hello?.session.feeds.map((feed) => feed.since_q ?? null) ?? []);
}

/** The header of a saved recording (§4): magic, u32 length, JSON. */
function recordingHeader(file) {
  const bytes = readFileSync(file);
  const magic = "MLREC1\n";
  if (bytes.subarray(0, magic.length).toString("latin1") !== magic) throw new Error(`${file} is not a recording`);
  const length = bytes.readUInt32LE(magic.length);
  return JSON.parse(bytes.subarray(magic.length + 4, magic.length + 4 + length).toString("utf8"));
}

const OUTCOME = '[data-testid="lab-injections"] [data-testid="inject-outcome"]';

/** Waits for the outcome of the injection just sent and says whether it was accepted. */
async function outcome(page, timeout = 30_000) {
  await until(page, (selector) => !document.querySelector(selector)?.className.includes("sending") && (document.querySelector(selector)?.textContent ?? "").length > 0, OUTCOME, timeout);
  const element = page.locator(OUTCOME).first();
  // Accepted only: a refusal is an alert, and «no answer in time» is not an acceptance either.
  return { ok: ((await element.getAttribute("class")) ?? "").includes("ml-lab-outcome--sent"), text: (await element.textContent()) ?? "" };
}

async function newSession(server, name, extra = {}) {
  const created = await api(server.origin, "POST", "/api/sessions", { preset: presetArg, duration_s: durationS, probes: true, seats: 1, name, ...extra });
  if (created.status !== 200 && created.status !== 201) throw new Error(`the session was not created (${created.status}): ${JSON.stringify(created.body)}`);
  return created.body.id;
}

/** The ids of the server's sessions. */
async function liveIds(server) {
  const listed = await api(server.origin, "GET", "/api/sessions");
  return (Array.isArray(listed.body) ? listed.body : (listed.body?.sessions ?? [])).map((session) => session.id);
}

async function openLab(context, server, id, lang) {
  const opened = await openPage(context, `${server.origin}/?session=${encodeURIComponent(id)}&lang=${lang}&labels=1&e2e=1#laboratorio`);
  const warnings = [];
  opened.page.on("console", (message) => {
    if (message.type() === "warning") warnings.push(message.text());
  });
  await opened.page.evaluate(() => document.fonts.ready.then(() => undefined));
  await opened.page.waitForSelector('[data-testid="lab-section-population"]', { timeout: 60_000 });
  await until(opened.page, () => document.querySelector('[data-testid="lab-read-only"]') === null, undefined, 120_000);
  return { ...opened, warnings };
}

/** Applies one changed parameter with the twin and waits for the end of the rebuild. */
async function applyWithTwin(page, params, onRebuild) {
  const zi = params.find((spec) => spec.id === "population.zi");
  await setValue(page, "param-value-population.zi", String(zi.default + 10));
  await until(page, () => (document.querySelector('[data-testid="lab-changes"]')?.textContent ?? "").startsWith("1"));
  await page.locator('[data-testid="lab-apply"]').click();
  await page.waitForSelector('[data-testid="lab-rebuild"]', { timeout: 30_000 });
  if (onRebuild) await onRebuild();
  await page.waitForSelector('[data-testid="lab-rebuild"]', { state: "detached", timeout: REBUILD_MS });
  await until(page, () => document.querySelector('[data-testid="ab-notwin"]') === null, undefined, 60_000);
  // What «Apply» says once the rebuild is swapped in.
  return textOf(page, "lab-params-status");
}

/**
 * A shock of the perpetual «as soon as possible». The server answers it when the world rebuilt with it is swapped
 * in; meanwhile the list shows it with the countdown of the rebuild, which `whileBuilding` may look at.
 */
async function shockSoon(page, whileBuilding) {
  await page.locator('[data-testid="kind-perp_shock"]').click();
  await page.locator('[data-testid="inject-when"] button').nth(0).click();
  await setValue(page, "shock-bp", "-5");
  await setValue(page, "shock-duration", "30");
  await page.locator('[data-testid="inject-now"]').click();
  if (whileBuilding) await whileBuilding();
  return outcome(page, REBUILD_MS);
}

async function flow(server, catalogs) {
  const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  let id = null;
  try {
    const params = catalogs[presetArg] ?? [];
    id = await newSession(server, "lab-e2e");
    check(true, `a session of ${presetArg} with a desk seat and probes`);
    const { page, errors, warnings } = await openLab(context, server, id, "es");
    check((await page.locator('[data-testid="desk-seat"]').count()) > 0, "the desk has its seat");
    await page.waitForTimeout(8000);

    // A parameter, applied with the twin: A is rebuilt, B is the world it replaced.
    const applied = await applyWithTwin(page, params, async () => check(true, `rebuild: «${await textOf(page, "lab-rebuild")}»`));
    check(applied.startsWith("Aceptado"), `«Apply» says it was accepted: «${applied}»`);
    const since = await sinceQ(page);
    check(since.length === 2 && since[0] > 0 && since[0] === since[1], `A and B start at the swap: since_q ${JSON.stringify(since)}`);
    check((await textOf(page, "lab-ab")).includes("zi"), "A is labelled with its change");

    // An own order, now.
    await page.locator('[data-testid="kind-large_order"]').click();
    await page.locator('[data-testid="inject-when"] button').nth(0).click();
    await setValue(page, "order-qty", "0,5");
    await page.locator('[data-testid="inject-now"]').click();
    const order = await outcome(page);
    check(order.ok, `the own order is accepted: «${order.text}»`);
    await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 1, undefined, 30_000);
    check(true, "the own order is on the timeline");
    await until(page, () => /\d,\d\d\s*pb/.test(document.querySelector('[data-testid="impact-cost"]')?.textContent ?? ""), undefined, 30_000).catch(() => undefined);
    check(/\d,\d\d\s*pb/.test(await textOf(page, "impact-cost")), `the cost of the order against B, once filled: «${await textOf(page, "impact-cost")}»`);

    // An own order scheduled a minute ahead (accepted at once: the server holds it), withdrawn with its ✕.
    await page.locator('[data-testid="inject-when"] button').nth(1).click();
    await setValue(page, "inject-at", clock((await nowSeconds(page)) + 60));
    await page.locator('[data-testid="inject-schedule"]').click();
    const held = await outcome(page, 10_000);
    check(held.ok, `the scheduled order is accepted at once: «${held.text}»`);
    await until(page, () => [...document.querySelectorAll('[data-testid="inject-scheduled"]')].some((row) => row.textContent?.includes("BTC")));
    check(true, `it waits in the list: «${await textOf(page, "inject-scheduled")}»`);
    await page.locator('[data-testid="inject-scheduled"]', { hasText: "BTC" }).locator('[data-testid="inject-unschedule"]').click();
    await until(page, () => ![...document.querySelectorAll('[data-testid="inject-scheduled"]')].some((row) => row.textContent?.includes("BTC")), undefined, 10_000);
    const withdrawn = await textOf(page, "inject-outcome", '[data-testid="lab-injections"]');
    check(withdrawn.startsWith("Quitada"), `withdrawn with its ✕: «${withdrawn}»`);

    // A shock «as soon as possible»: its rebuild and the countdown to its instant, then the swap.
    let countdown = null;
    const shock = await shockSoon(page, async () => {
      countdown = await page
        .waitForFunction(() => [...document.querySelectorAll('[data-testid="inject-countdown"]')].map((node) => node.textContent ?? "").find((text) => /% · faltan/.test(text)) ?? null, undefined, { timeout: 60_000, polling: 100 })
        .then((handle) => handle.jsonValue())
        .catch(() => null);
    });
    check(countdown !== null, `the shock waits for its swap, with its countdown: «${countdown}»`);
    check(shock.ok, `the shock is accepted when its world is swapped in: «${shock.text}»`);
    await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 2 && document.querySelector('[data-testid="lab-rebuild"]') === null, undefined, REBUILD_MS);
    check(true, "the shock is on the timeline after its swap");
    const afterShock = await sinceQ(page);
    check(afterShock[0] === since[0] && afterShock[1] === since[1], `a shock keeps the history of both worlds: since_q ${JSON.stringify(afterShock)}`);

    // A withdrawal of liquidity, now.
    await page.locator('[data-testid="kind-liquidity_withdrawal"]').click();
    await page.locator('[data-testid="inject-when"] button').nth(0).click();
    await page.locator('[data-testid="inject-now"]').click();
    const withdrawal = await outcome(page);
    check(withdrawal.ok, `the withdrawal is accepted: «${withdrawal.text}»`);
    await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 3, undefined, 60_000);
    check(true, "three injections on the timeline");

    // Two withdrawals of the same groups must not overlap: the second is refused (`overlap`), translated. The first
    // is held and applied at its instant (its record carries `held_ns`).
    const t1 = (await nowSeconds(page)) + 30;
    await page.locator('[data-testid="inject-when"] button').nth(1).click();
    await setValue(page, "inject-at", clock(t1));
    await page.locator('[data-testid="inject-schedule"]').click();
    const first = await outcome(page, 10_000);
    check(first.ok, `a withdrawal held for ${clock(t1)}: «${first.text}»`);
    await setValue(page, "inject-at", clock(t1 + 5));
    await page.locator('[data-testid="inject-schedule"]').click();
    const overlap = await outcome(page, 10_000);
    check(!overlap.ok && /Se solapa con otra retirada de mm, mmq/.test(overlap.text), `an overlapping withdrawal is refused, translated: «${overlap.text}»`);

    // A passive limit held for later that crosses the book when its instant comes: refused then (`would_cross`).
    await page.locator('[data-testid="kind-large_order"]').click();
    await page.locator('[data-testid="inject-when"] button').nth(1).click();
    const form = '[data-testid="lab-injections"]';
    await page.locator(`${form} [data-testid="order-type"] button`).nth(1).click();
    await restBelowTouch(page, form, -50);
    const t2 = (await nowSeconds(page)) + 15;
    await setValue(page, "inject-at", clock(t2));
    await page.locator('[data-testid="inject-schedule"]').click();
    const crossing = await outcome(page, 10_000);
    check(crossing.ok, `a passive buy 50 USDT above the touch, held for ${clock(t2)}, is accepted for later: «${crossing.text}»`);
    await until(page, (selector) => /Cruzaría/.test(document.querySelector(selector)?.textContent ?? ""), OUTCOME, 120_000).catch(() => undefined);
    const crossed = (await page.locator(OUTCOME).first().textContent()) ?? "";
    check(/Al llegar su instante .*Cruzaría el libro al aplicarse \(el mejor precio contrario estaba en [\d\u202f]+,\d\d\)/.test(crossed), `refused when its instant came, translated: «${crossed}»`);
    await page.locator(`${form} [data-testid="order-type"] button`).nth(0).click();
    await until(page, (n) => document.querySelectorAll('[data-testid="timeline-event"]').length >= n, 4, 60_000);
    check(true, "the held withdrawal is applied at its instant");

    // A and B, and the impact.
    await page.waitForTimeout(5000);
    check(!/B\s*–/.test(await textOf(page, "ab-kpi-0")), `mid of A and of B: «${await textOf(page, "ab-kpi-0")}»`);
    check(!(await textOf(page, "impact-dmid")).includes("–"), `Δmid A − B: «${await textOf(page, "impact-dmid")}»`);
    check(/\d,\d\d\s*pb/.test(await textOf(page, "impact-cost")), `the cost of the order against B: «${await textOf(page, "impact-cost")}»`);

    // To the horizon as fast as it goes, then saved.
    await page.evaluate(() => window.__mlLive.source.setSpeed(0));
    await page.evaluate(() => window.__mlLive.source.play());
    await until(page, () => window.__mlLive?.source?.verify !== null, undefined, 600_000);
    const finalEvent = await page.evaluate(() => window.__mlLive.source.verify);
    check(typeof finalEvent?.twin?.log_hash === "string", `the session reached its horizon with the hashes of A and B (${String(finalEvent?.log_hash).slice(0, 12)}…, ${String(finalEvent?.twin?.log_hash).slice(0, 12)}…)`);
    const name = `lab-e2e-${Date.now()}`;
    const saved = await api(server.origin, "POST", `/api/sessions/${encodeURIComponent(id)}/save`, { name });
    check(saved.status === 200 || saved.status === 201, `the session is saved (${saved.status})`);
    const file = join(server.dir, "library", String(saved.body?.name ?? `${name}.mlrec`));
    check(existsSync(file), `the recording is in the library: ${saved.body?.name}`);
    const header = recordingHeader(file);
    const log = header.hello?.session?.spec?.actions ?? [];
    const kinds = log.map((record) => record.action?.kind);
    check(
      ["large_order", "perp_shock", "liquidity_withdrawal"].every((kind) => kinds.includes(kind)) && kinds.filter((kind) => kind === "large_order").length === 1 && kinds.filter((kind) => kind === "liquidity_withdrawal").length === 2,
      `the recording keeps the action log, without the order withdrawn nor the refused ones: ${kinds.join(", ")}`,
    );
    const heldRecords = log.filter((record) => typeof record.held_ns === "number");
    check(heldRecords.length === 1 && heldRecords[0].action?.kind === "liquidity_withdrawal" && heldRecords[0].held_ns < heldRecords[0].boundary_ns, `the held withdrawal carries held_ns: ${JSON.stringify(heldRecords.map((record) => [record.held_ns, record.boundary_ns]))}`);
    check(header.hello?.session?.feeds?.length === 2 && typeof header.hello.session.feeds[1].spec === "object", "the recording keeps both feeds and the specification of B");

    // A session with injections gives the same hashes when it is run again.
    const verify = spawnSync(bin, ["verify", "--recording", file, "--data", join(server.dir, "dashboard.toml")], { encoding: "utf8", timeout: 900_000 });
    const out = `${verify.stdout ?? ""}${verify.stderr ?? ""}`.trim();
    console.log(out.split("\n").map((line) => `     ${line}`).join("\n"));
    const oks = (verify.stdout ?? "").match(/ OK/g)?.length ?? 0;
    check(verify.status === 0 && oks > 0, `a session with injections gives the same hash when it is run again: verify --recording exit ${verify.status}, ${oks} OK`);
    for (const hash of [finalEvent?.log_hash, finalEvent?.twin?.log_hash]) if (typeof hash === "string") check((verify.stdout ?? "").includes(hash.slice(0, 8)), `the replay reaches the hash ${hash.slice(0, 16)}…`);

    check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    check(warnings.length === 0, `no console warnings${warnings.length ? `: ${warnings.join(" | ")}` : ""}`);
    await page.close();
  } catch (error) {
    check(false, `flow: ${error.message}`);
  } finally {
    if (id) await api(server.origin, "DELETE", `/api/sessions/${encodeURIComponent(id)}`).catch(() => undefined);
    await close();
  }
}

/**
 * Rebuilds that take longer than the 10 s an answer waits by default (B1 of the review of H3): a session at
 * t ≥ 600 s rebuilds 600 s of session at some 25× (more than 20 s). The change applied with the twin and a
 * shock «as soon as possible» are answered when their worlds are swapped in, and the page says they were
 * accepted. Then a new session of another window and horizon from the section «Seed, window and desk».
 */
async function longRebuilds(server, catalogs) {
  const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  let id = null;
  let next = null;
  let reopened = null;
  try {
    const params = catalogs[presetArg] ?? [];
    id = await newSession(server, "lab-long", { speed: 0 });
    const { page, errors, warnings } = await openLab(context, server, id, "es");
    await until(page, () => (window.__mlLive?.sink?.store?.(0)?.timeNs ?? 0) >= 600e9, undefined, 300_000);
    await page.evaluate(() => window.__mlLive.source.setSpeed(1));
    await page.waitForTimeout(1500);
    const t0 = await nowSeconds(page);
    let started = Date.now();
    const seen = [];
    const watch = setInterval(() => {
      void textOf(page, "lab-params-status")
        .then((text) => text && seen.push(text))
        .catch(() => undefined);
    }, 1000);
    const applied = await applyWithTwin(page, params);
    clearInterval(watch);
    const applySeconds = (Date.now() - started) / 1000;
    check(applySeconds > 12, `the rebuild of a change at t = ${clock(t0)} lasts ${applySeconds.toFixed(1)} s, longer than the 10 s an answer waits by default`);
    check(applied.startsWith("Aceptado") && !seen.some((text) => /Rechazad|timeout/i.test(text)), `«Apply» after a long rebuild says it was accepted, never refused: «${applied}»`);
    const since = await sinceQ(page);
    check(since.length === 2 && since[0] >= 6000 && since[0] === since[1], `A and B start at the swap: since_q ${JSON.stringify(since)}`);

    started = Date.now();
    const shock = await shockSoon(page);
    const shockSeconds = (Date.now() - started) / 1000;
    check(shock.ok && shockSeconds > 12, `a shock with a long rebuild (${shockSeconds.toFixed(1)} s) is accepted when its world is swapped in: «${shock.text}»`);
    await until(page, () => document.querySelector('[data-testid="lab-rebuild"]') === null, undefined, REBUILD_MS);

    // Another window and horizon: a new session with the changes of the list.
    await page.locator('[data-testid="lab-section-general"] .ml-lab-section__head').click();
    await page.waitForSelector('[data-testid="lab-new-session-block"]', { timeout: 10_000 });
    await page.locator('[data-testid="lab-new-window"]').click();
    const options = await page.locator('[role="option"]').allTextContents();
    check(options.length > 1 && !options.some((text) => /2026-11-(0[89]|[1-3]\d)|2026-12/.test(text)), `windows offered: ${options.join(" | ")}`);
    await page.locator('[role="option"]', { hasText: /Synthetic perpetual|Perpetuo sintético/ }).click();
    await setValue(page, "lab-new-horizon", "30");
    await page.locator('[data-testid="lab-new-create"]').click();
    await page.waitForSelector('[data-testid="lab-new-confirm"]', { timeout: 30_000 });
    check(true, `the server keeps one live session: «${await textOf(page, "lab-new-status")}»`);

    // A horizon the window does not admit, typed after the question: the question is withdrawn, nothing can be
    // confirmed and nothing is closed.
    await setValue(page, "lab-new-horizon", "120");
    const withdrawn = (await page.locator('[data-testid="lab-new-confirm"]').count()) === 0 && (await page.locator('[data-testid="lab-new-create"]').isDisabled());
    const stillThere = (await liveIds(server)).includes(id);
    check(withdrawn && stillThere, `a horizon of 120 min after the question withdraws it and closes nothing: create disabled ${withdrawn}, session kept ${stillThere}`);
    await setValue(page, "lab-new-horizon", "30");
    await page.locator('[data-testid="lab-new-create"]').click();
    await page.waitForSelector('[data-testid="lab-new-confirm"]', { timeout: 30_000 });

    // The current session is closed and the new one fails after it (the creation is made to fail on its way): the
    // page says so and opens the previous one again, with its configuration.
    const previous = await page.evaluate(() => window.__mlLive.sink.hello.session);
    await page.route("**/api/sessions", (route) =>
      route.request().method() === "POST" ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "fallo provocado" }) }) : route.continue(),
    );
    await page.locator('[data-testid="lab-new-confirm"]').click();
    await page.waitForSelector('[data-testid="lab-new-reopen"]', { timeout: 60_000 });
    const lostText = (await textOf(page, "lab-new-status")) ?? "";
    const gone = !(await liveIds(server)).includes(id);
    check(gone && /La sesión actual se cerró y la nueva no se pudo crear: fallo provocado/.test(lostText), `a creation that fails after the close says so: «${lostText}» (closed ${gone})`);
    // The failure was made on purpose: its line in the console is not an error of the page.
    for (let i = errors.length - 1; i >= 0; i--) if (/status of 500/.test(errors[i])) errors.splice(i, 1);
    await page.unroute("**/api/sessions");
    await page.locator('[data-testid="lab-new-reopen"]').click();
    await until(page, (old) => (window.__mlLive?.sink?.hello?.session?.id ?? old) !== old, id, 120_000);
    const again = await page.evaluate(() => window.__mlLive.sink.hello.session);
    reopened = again.id;
    check(
      again.spec.preset === previous.spec.preset && again.horizon_ns === previous.horizon_ns && again.spec.seed === previous.spec.seed && JSON.stringify(again.spec.overrides) === JSON.stringify(previous.spec.overrides),
      `the previous one opens again with its configuration: ${again.spec.preset}, ${again.horizon_ns / 60e9} min, seed ${again.spec.seed}, ${JSON.stringify(again.spec.overrides)}`,
    );
    id = reopened;
    await until(page, () => document.querySelector('[data-testid="lab-read-only"]') === null, undefined, 120_000);
    if ((await page.locator('[data-testid="lab-new-session-block"]').count()) === 0) await page.locator('[data-testid="lab-section-general"] .ml-lab-section__head').click();
    await page.waitForSelector('[data-testid="lab-new-session-block"]', { timeout: 60_000 });
    await page.locator('[data-testid="lab-new-window"]').click();
    await page.locator('[role="option"]', { hasText: /Synthetic perpetual|Perpetuo sintético/ }).click();
    await setValue(page, "lab-new-horizon", "30");
    await page.locator('[data-testid="lab-new-create"]').click();
    await page.waitForSelector('[data-testid="lab-new-confirm"]', { timeout: 30_000 });
    await page.locator('[data-testid="lab-new-confirm"]').click();
    await until(page, (old) => (window.__mlLive?.sink?.hello?.session?.id ?? old) !== old, id, 120_000);
    const hello = await page.evaluate(() => window.__mlLive.sink.hello.session);
    next = hello.id;
    const zi = params.find((spec) => spec.id === "population.zi");
    check(
      hello.spec.preset === "sintetico" && hello.horizon_ns === 1800e9 && hello.spec.overrides?.["population.zi"] === zi.default + 10,
      `a new session of the synthetic window, 30 min, with the change of the list: ${hello.spec.preset}, ${hello.horizon_ns / 60e9} min, ${JSON.stringify(hello.spec.overrides)}`,
    );
    const listed = await api(server.origin, "GET", "/api/sessions");
    const ids = (Array.isArray(listed.body) ? listed.body : (listed.body?.sessions ?? [])).map((session) => session.id);
    check(!ids.includes(id) && ids.includes(next), `the previous session was closed: ${JSON.stringify(ids)}`);
    check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    check(warnings.length === 0, `no console warnings${warnings.length ? `: ${warnings.join(" | ")}` : ""}`);
    await page.close();
  } catch (error) {
    check(false, `long rebuilds: ${error.message}`);
  } finally {
    for (const session of [id, next, reopened]) if (session) await api(server.origin, "DELETE", `/api/sessions/${encodeURIComponent(session)}`).catch(() => undefined);
    await close();
  }
}

async function capture(page, dir, name, lang, [width, height], errors, warnings) {
  const file = join(dir, `real-${name}-${lang}-${width}x${height}.png`);
  let report = null;
  // A live session raises alerts of its own (the shock slows the replenishment): a notice that comes up while the
  // capture is taken is closed and the capture taken again.
  for (let attempt = 0; attempt < 3; attempt++) {
    await closeToasts(page);
    await page.mouse.move(700, 450);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
    await page.screenshot({ path: file, timeout: 120_000 });
    report = await auditOverflow(page, { allow: ALLOW });
    if ((await page.locator('[data-testid="toast-close"]').count()) === 0) break;
  }
  const label = `real-${name} ${lang} ${width}×${height}`;
  check(report.warnings.length === 0, `${label}: ${report.warnings.length} overflow warning(s)`);
  if (report.warnings.length > 0) console.error(formatOverflow(report, label));
  check(errors.length === 0 && warnings.length === 0, `${label}: no page errors or console warnings${errors.length + warnings.length ? `: ${[...errors, ...warnings].join(" | ")}` : ""}`);
  console.log(file);
}

async function shots(server, catalogs, dir, langs, sizes) {
  mkdirSync(dir, { recursive: true });
  const params = catalogs[presetArg] ?? [];
  for (const size of sizes) {
    for (const lang of langs) {
      const { context, close } = await launchBrowser({ viewport: { width: size[0], height: size[1] }, locale: LOCALES[lang] });
      let id = null;
      try {
        // Two simulated minutes first, so the rebuild lasts long enough to be seen.
        id = await newSession(server, `lab-${lang}`, { speed: 10 });
        const { page, errors, warnings } = await openLab(context, server, id, lang);
        await until(page, () => (window.__mlLive?.sink?.store?.(0)?.timeNs ?? 0) >= 120e9, undefined, 60_000);
        await page.evaluate(() => window.__mlLive.source.setSpeed(1));
        await page.waitForTimeout(1500);
        await applyWithTwin(page, params, async () => {
          await page.waitForTimeout(1200);
          await capture(page, dir, "reconstruyendo", lang, size, errors, warnings);
        });
        // After the shock with its twin, as the design shows it: a withdrawal scheduled ahead and the own order
        // ready to be sent.
        await shockSoon(page);
        await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 1 && document.querySelector('[data-testid="lab-rebuild"]') === null, undefined, REBUILD_MS);
        await page.waitForTimeout(8000);
        await page.locator('[data-testid="kind-liquidity_withdrawal"]').click();
        await page.locator('[data-testid="inject-when"] button').nth(1).click();
        await setValue(page, "inject-at", clock((await nowSeconds(page)) + 120));
        await page.locator('[data-testid="inject-schedule"]').click();
        await page.waitForSelector('[data-testid="inject-scheduled"]', { timeout: 10_000 });
        await page.locator('[data-testid="kind-large_order"]').click();
        await page.waitForTimeout(1500);
        await capture(page, dir, "gemelo-tras-choque", lang, size, errors, warnings);
        // The ticket of the desk with a passive limit resting in the book, and the bound of its queue.
        await page.locator('[data-testid="desk-ticket-toggle"]').click();
        await page.waitForSelector('[data-testid="order-ticket"]', { timeout: 5_000 });
        await page.locator('[data-testid="order-ticket"] [data-testid="order-type"] button').nth(1).click();
        await restBelowTouch(page, '[data-testid="order-ticket"]');
        await page.locator('[data-testid="ticket-send"]').click();
        await page.waitForSelector('[data-testid="desk-orders"] [role="row"]', { timeout: 30_000 });
        await page.waitForTimeout(1500);
        const row = (await page.locator('[data-testid="desk-orders"] [role="row"]').first().textContent()) ?? "";
        check(/\d/.test(row) && !row.includes("–"), `${lang} ${size.join("×")}: a live order with the bound of its queue: «${row}»`);
        await capture(page, dir, "boleta", lang, size, errors, warnings);
        await page.close();
      } catch (error) {
        check(false, `shots ${lang} ${size.join("×")}: ${error.message}`);
      } finally {
        if (id) await api(server.origin, "DELETE", `/api/sessions/${encodeURIComponent(id)}`).catch(() => undefined);
        await close();
      }
    }
  }
}

const work = scratch("lab-real");
let server = null;
try {
  server = await startServer({ bin, dist, port, dir: work.dir, log: Boolean(args.log) });
  server.dir = work.dir;
  const meta = await api(server.origin, "GET", "/api/meta");
  const catalogs = meta.body.params ?? {};
  check((catalogs[presetArg] ?? []).length > 0, `the catalog of parameters of ${presetArg}: ${(catalogs[presetArg] ?? []).length}`);
  check(Array.isArray(meta.body.limits?.inject?.large_order?.qty_base), `the ranges of the injections (own order in units of the base: ${JSON.stringify(meta.body.limits?.inject?.large_order?.qty_base)})`);
  if (args.flow || both) {
    await flow(server, catalogs);
    await longRebuilds(server, catalogs);
  }
  if (args.shots || both) {
    const dir = resolve(String(typeof args.shots === "string" ? args.shots : join(SHOTS, "h3-laboratorio")));
    const langs = String(args.langs ?? "es,en").split(",");
    const sizes = String(args.sizes ?? "1440x900,1920x1080")
      .split(",")
      .map((size) => size.split("x").map(Number));
    await shots(server, catalogs, dir, langs, sizes);
  }
} catch (error) {
  check(false, error.message);
} finally {
  if (server) await server.stop();
  work.cleanup();
}
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
