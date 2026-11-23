#!/usr/bin/env node
// End-to-end test of the Laboratorio against the real server (`marketlab-dash serve`): a parameter applied
// with the twin, the three injections, A and B on screen, and the session saved with its action log.
//
//   node e2e/lab/real.mjs [--bin <marketlab-dash>] [--dist <built front end>] [--port 8541] [--duration-s 1800]
//                         [--preset <id>] [--shots <dir>] [--log]
//
// The front end must be built first (`npx vite build --outDir <dist>`, `tmp/dist-lab` by default). The server
// runs with its sessions and library in a scratch directory that is removed at the end.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, DASH_HOME, DEFAULTS, openPage, scratch, startServer } from "../live/lib.mjs";

const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? 8541);
const dist = resolve(String(args.dist ?? join(DASH_HOME, "tmp", "dist-lab")));
const durationS = Number(args["duration-s"] ?? 1800);
const shots = typeof args.shots === "string" ? resolve(args.shots) : null;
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

async function textOf(page, testId) {
  return (await page.locator(`[data-testid="${testId}"]`).first().textContent({ timeout: 10_000 })) ?? "";
}

async function until(page, predicate, arg, timeout = 30_000) {
  await page.waitForFunction(predicate, arg, { timeout, polling: 200 });
}

/** The header of a saved recording (§4): magic, u32 length, JSON. */
function recordingHeader(file) {
  const bytes = readFileSync(file);
  const magic = "MLREC1\n";
  if (bytes.subarray(0, magic.length).toString("latin1") !== magic) throw new Error(`${file} is not a recording`);
  const length = bytes.readUInt32LE(magic.length);
  return JSON.parse(bytes.subarray(magic.length + 4, magic.length + 4 + length).toString("utf8"));
}

const work = scratch("lab-real");
const server = await startServer({ bin: String(args.bin ?? DEFAULTS.bin), dist, port, dir: work.dir, log: Boolean(args.log) });
const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
let sessionId = null;
try {
  const meta = await api(server.origin, "GET", "/api/meta");
  // The first preset with a catalog of parameters (the synthetic one has none).
  const catalogs = Array.isArray(meta.body.params) ? { [meta.body.presets?.[0]?.id]: meta.body.params } : (meta.body.params ?? {});
  const preset = String(args.preset ?? Object.keys(catalogs).find((id) => catalogs[id]?.length > 0) ?? meta.body.presets?.[0]?.id);
  const params = catalogs[preset] ?? [];
  check(params.length > 0, `the catalog of parameters of ${preset}: ${params.length}`);
  check(Boolean(meta.body.limits?.inject), "the ranges of the injections");

  const created = await api(server.origin, "POST", "/api/sessions", { preset, duration_s: durationS, probes: true });
  check(created.status === 200 || created.status === 201, `a session with probes (${created.status})`);
  sessionId = created.body.id;

  const { page, errors } = await openPage(context, `${server.origin}/?session=${encodeURIComponent(sessionId)}&lang=es#laboratorio`);
  await page.waitForSelector('[data-testid="lab-section-population"]', { timeout: 60_000 });
  await until(page, () => document.querySelector('[data-testid="lab-read-only"]') === null, undefined, 120_000);
  check(true, "the live session takes controls");

  // A parameter, applied with the twin.
  const zi = params.find((spec) => spec.id === "population.zi");
  await setValue(page, "param-value-population.zi", String(zi.default + 10));
  await until(page, () => !document.querySelector('[data-testid="lab-params-status"]')?.textContent?.includes("Validando"));
  check((await textOf(page, "lab-changes")).startsWith("1"), `one change: «${await textOf(page, "lab-changes")}»`);
  await page.locator('[data-testid="lab-apply"]').click();
  await page.waitForSelector('[data-testid="lab-rebuild"]', { timeout: 30_000 });
  check(true, `rebuild: «${await textOf(page, "lab-rebuild")}»`);
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, "real-reconstruyendo.png") });
  }
  await page.waitForSelector('[data-testid="lab-rebuild"]', { state: "detached", timeout: REBUILD_MS });
  await until(page, () => document.querySelector('[data-testid="ab-notwin"]') === null, undefined, 60_000);
  check(true, "A rebuilt with the change and B kept as the base");

  // A shock of the perpetual, as soon as possible.
  await page.locator('[data-testid="kind-perp_shock"]').click();
  await setValue(page, "shock-bp", "-5");
  await setValue(page, "shock-duration", "30");
  await page.locator('[data-testid="inject-now"]').click();
  await until(page, () => document.querySelector('[data-testid="inject-outcome"]')?.textContent?.length > 0, undefined, 30_000);
  check((await page.locator('[data-testid="inject-outcome"]').getAttribute("role")) !== "alert", `the shock is accepted: «${await textOf(page, "inject-outcome")}»`);
  await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 1, undefined, REBUILD_MS);

  // A withdrawal of liquidity, now.
  await page.locator('[data-testid="kind-liquidity_withdrawal"]').click();
  await page.locator('[data-testid="inject-when"] button', { hasText: "Ahora" }).click();
  await page.locator('[data-testid="inject-now"]').click();
  await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 2, undefined, 60_000);
  check(true, "the withdrawal is on the timeline");

  // An own order: the session without seats is rebuilt with one first.
  await page.locator('[data-testid="kind-large_order"]').click();
  await setValue(page, "order-qty", "0,5");
  await page.locator('[data-testid="inject-now"]').click();
  await page.waitForSelector('[data-testid="desk-seat"]', { timeout: REBUILD_MS });
  await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 3, undefined, 60_000);
  check(true, "three injections on the timeline");
  await page.waitForTimeout(3000);
  check(!/B\s*–/.test(await textOf(page, "ab-kpi-0")), `mid of A and of B: «${await textOf(page, "ab-kpi-0")}»`);
  check(!(await textOf(page, "impact-dmid")).includes("–"), `Δmid A − B: «${await textOf(page, "impact-dmid")}»`);
  if (shots) await page.screenshot({ path: join(shots, "real-tres-inyecciones.png") });

  // The session saved, with its action log.
  const name = `lab-e2e-${Date.now()}`;
  const saved = await api(server.origin, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/save`, { name });
  check(saved.status === 200 || saved.status === 201, `the session is saved (${saved.status})`);
  const file = join(work.dir, `${name}.mlrec`);
  try {
    const download = await fetch(`${server.origin}${saved.body.url}`);
    writeFileSync(file, new Uint8Array(await download.arrayBuffer()));
    const header = recordingHeader(file);
    const log = header.hello?.session?.spec?.actions ?? [];
    check(log.length >= 3, `the recording keeps the action log: ${log.length} actions`);
    check(header.hello?.session?.feeds?.length === 2, "the recording keeps both feeds");
  } catch (error) {
    check(false, `the saved recording: ${error.message}`);
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
} catch (error) {
  check(false, error.message);
} finally {
  if (sessionId) await api(server.origin, "DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`).catch(() => undefined);
  await close();
  await server.stop();
  work.cleanup();
}
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
