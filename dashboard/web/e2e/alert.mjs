#!/usr/bin/env node
// An alert fires, marks and pauses: the criterion of the alerts, end to end, on the synthetic source.
//
// In each layout a rule is written in the alert editor of the interface (study «Ratio órdenes/operaciones»
// 60 s, output > a low threshold, held for a few seconds, actions notify + mark + pause) and the session plays
// at 5× with the history of the alerts on screen until it fires. Then the run checks that:
//   1. the bell counts the firing although the history is on screen, the notice of the alert is on screen, and
//      a click in the history marks the firing as seen;
//   2. a mark of the alert is on the time axes at the instant of the firing (the marks of the page and the
//      labels painted on the canvases of the price chart, the depth over time or the lanes);
//   3. the session is paused at that instant (state of the transport, clock of the bar and time of the store);
//   4. the history of the alerts has the row of the firing with its «values at firing»;
//   5. it did not fire during the warm-up of the study: while the study warmed up its value was already above
//      the threshold, and the rule waited (state «warming»); it started holding only after the warm-up.
// Every capture is audited for text that does not fit (overflow.mjs). The page is opened with `?e2e=1`, which
// puts what the alerts did on `window.__mlAlerts` (src/studies/live.ts). Exits with 1 on any failure.
//
//   node e2e/alert.mjs --url http://127.0.0.1:8505/ --out <directory> [--layouts a,b] [--lang es] [--size 1440x900]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "./browser.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "./overflow.mjs";

const LAYOUTS = ["terminal-denso", "libro-protagonista", "linea-de-tiempo"];
const LOCALES = { es: "es-ES", en: "en-US" };
/** The words of the interface the run looks for, in each language. */
const WORDS = {
  es: { alerts: "Alertas", rules: "Reglas", history: "Historial", study: "Estudio", studyName: "Ratio órdenes/operaciones", name: "Nombre", sustain: "Sostenida (s)", pause: "Pausar", notify: "Notificar", mark: "Marcar", values: "Valores al disparar", empty: "Ninguna alerta disparada en esta sesión." },
  en: { alerts: "Alerts", rules: "Rules", history: "History", study: "Study", studyName: "Order-to-trade ratio", name: "Name", sustain: "Sustained (s)", pause: "Pause", notify: "Notify", mark: "Mark", values: "Values at firing", empty: "No alert has fired in this session." },
};
const STUDY = "order-trade-ratio";
const WINDOW_S = 60; // the preset the editor proposes first: a window of 60 s, defined once it is full
const THRESHOLD = 1; // messages per trade: the synthetic source sits near 10, so the rule holds at once
const SUSTAIN_S = 2;
/** How far the pause may land after the firing, in simulated time: the quanta already on their way. */
const PAUSE_SLACK_S = 0.5;
const RULE_NAME = { es: "Prueba: órdenes por operación sobre 1", en: "Test: orders per trade above 1" };

const args = parseArgs(process.argv.slice(2));
if (!args.url || !args.out) {
  console.error("usage: node e2e/alert.mjs --url <base url> --out <directory> [--layouts a,b] [--lang es] [--size 1440x900]");
  process.exit(2);
}
const out = resolve(String(args.out));
mkdirSync(out, { recursive: true });
const lang = String(args.lang ?? "es");
const words = WORDS[lang] ?? WORDS.es;
const ruleName = RULE_NAME[lang] ?? RULE_NAME.es;
const [width, height] = String(args.size ?? "1440x900").split("x").map(Number);
const layouts = args.layouts ? String(args.layouts).split(",") : LAYOUTS;

const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
const probe = (page) => page.evaluate(() => window.__mlAlerts?.() ?? null);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** "00:01:02,3" or "00:01:02.3" → seconds. */
function clockSeconds(text) {
  const m = /(\d+):(\d+):(\d+)(?:[.,](\d+))?/.exec(text);
  if (!m) return Number.NaN;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(`0.${m[4]}`) : 0);
}

let failures = 0;
const summary = [];

/** Brings the alerts panel of the layout into view. */
async function showAlerts(page, layout) {
  if (layout === "libro-protagonista") {
    await page.locator(".dv-tab", { hasText: words.alerts }).first().click({ timeout: 30_000 });
  } else if (layout === "linea-de-tiempo") {
    await page.locator('[data-testid="drawer-tab-alerts"]').click({ timeout: 30_000 });
    if ((await page.locator('[data-testid="drawer-toggle"]').getAttribute("aria-expanded")) !== "true") {
      await page.locator('[data-testid="drawer-toggle"]').click();
    }
  }
  await page.waitForSelector('[data-testid="panel-alerts"]', { state: "visible", timeout: 30_000 });
}

async function chooseTab(page, label) {
  await page.locator('[data-testid="alerts-tab"]').getByRole("radio", { name: label }).click({ timeout: 30_000 });
}

async function capture(page, name, layout, problems, checks) {
  await settle(page);
  const file = `${name}-${layout}-${lang}-${width}x${height}`;
  await page.screenshot({ path: join(out, `${file}.png`), timeout: 180_000 });
  const report = await auditOverflow(page, { allow: ALLOW });
  console.error(formatOverflow(report, file));
  if (report.warnings.length > 0) checks.push({ ok: false, what: `${file}: ${report.warnings.length} overflow warning(s)` });
  for (const problem of problems.splice(0)) checks.push({ ok: false, what: `${file}: ${problem}` });
}

async function run(layout) {
  const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
  const problems = [];
  const checks = [];
  const check = (ok, what) => checks.push({ ok: Boolean(ok), what });
  const facts = {};
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`console: ${message.text()}`);
    });
    const url = new URL(String(args.url));
    url.searchParams.set("layout", layout);
    url.searchParams.set("lang", lang);
    url.searchParams.set("labels", "1");
    url.searchParams.set("e2e", "1");
    await page.goto(url.href, { waitUntil: "load", timeout: 60_000 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.waitForFunction(() => window.__mlAlerts?.().timeNs > 1e9, null, { timeout: 60_000 });

    // Paused while the rule is written, so the warm-up is still ahead when it starts to count.
    await page.locator('[data-testid="transport-pause"]').click();
    await page.waitForFunction(() => window.__mlAlerts?.().status === "paused", null, { timeout: 30_000 });
    await showAlerts(page, layout);
    await chooseTab(page, words.rules);
    await page.locator('[data-testid="rule-new"]').click();
    const editor = page.locator('[data-testid="rule-editor"]');
    await editor.waitFor({ state: "visible", timeout: 30_000 });
    await editor.getByLabel(words.name, { exact: true }).fill(ruleName);
    await editor.getByRole("combobox", { name: words.study, exact: true }).click();
    await page.getByRole("option", { name: words.studyName, exact: true }).click();
    await editor.locator('[data-testid="rule-threshold"]').fill(String(THRESHOLD));
    await editor.getByLabel(words.sustain, { exact: true }).fill(String(SUSTAIN_S));
    for (const action of [words.notify, words.mark, words.pause]) {
      const box = editor.locator("label.ml-check", { hasText: action }).locator("input");
      if (!(await box.isChecked())) await box.check();
    }
    await capture(page, "editor", layout, problems, checks);
    await page.locator('[data-testid="rule-save"]').click();
    await editor.waitFor({ state: "detached", timeout: 30_000 });
    const created = (await probe(page)).rules.find((rule) => rule.name === ruleName);
    check(created, "the rule written in the editor is in the rules");
    if (!created) throw new Error("the rule was not saved");

    // The history open while it plays: the firing must reach the bell all the same (it counts as seen only when
    // the bell is opened or the history is used).
    await chooseTab(page, words.history);
    await page.locator('[data-testid="panel-alerts"]').getByText(words.empty, { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
    // Play at 5× and follow the study and the rule until the rule fires.
    await page.locator('[data-testid="transport-play"]').click();
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.keyboard.press("+");
    const samples = [];
    const deadline = Date.now() + 240_000;
    let state = await probe(page);
    while (Date.now() < deadline) {
      state = await probe(page);
      const run = state.runs.find((candidate) => candidate.study === STUDY && candidate.params.windowS === WINDOW_S);
      const rule = state.rules.find((candidate) => candidate.id === created.id);
      samples.push({ timeNs: state.timeNs, progress: run?.progress[0] ?? null, value: run?.values[0] ?? null, state: rule?.state ?? null });
      if (state.firings.some((firing) => firing.ruleId === created.id) && state.status === "paused") break;
      await sleep(250);
    }
    const firing = state.firings.find((candidate) => candidate.ruleId === created.id);
    check(firing, "the rule fired");
    if (!firing) throw new Error("the rule did not fire in time");
    await sleep(600);
    state = await probe(page);
    facts.firingS = firing.tsNs / 1e9;
    facts.sinceS = firing.sinceNs / 1e9;

    // 5. Not during the warm-up.
    const warming = samples.filter((sample) => sample.progress !== null && sample.progress < 1);
    const lastWarmS = warming.length ? Math.max(...warming.map((sample) => sample.timeNs / 1e9)) : Number.NaN;
    const firstDefined = samples.find((sample) => sample.progress !== null && sample.progress >= 1);
    facts.warmupSamples = warming.length;
    facts.lastWarmingS = lastWarmS;
    facts.definedFromS = firstDefined ? firstDefined.timeNs / 1e9 : null;
    check(warming.length > 0, `the study was seen warming up after the rule was saved (${warming.length} samples)`);
    check(
      warming.some((sample) => sample.value !== null && sample.value > THRESHOLD),
      "while it warmed up, its value was already above the threshold (the rule would have held)",
    );
    check(warming.every((sample) => sample.state !== "firing" && sample.state !== "pending"), "the rule neither held nor fired during the warm-up");
    check(samples.some((sample) => sample.state === "warming"), "the rule showed the state «warming»");
    check(firing.sinceNs / 1e9 >= lastWarmS, `it started holding after the warm-up (${facts.sinceS.toFixed(1)} s ≥ ${lastWarmS.toFixed(1)} s)`);
    check(firing.sinceNs / 1e9 >= WINDOW_S - 0.01, `it started holding once the ${WINDOW_S} s window was full (${facts.sinceS.toFixed(1)} s)`);
    check(Math.abs((firing.tsNs - firing.sinceNs) / 1e9 - SUSTAIN_S) < 0.3, `it fired after holding ${SUSTAIN_S} s`);

    // 3. Paused at the instant of the firing.
    check(state.status === "paused", "the session is paused");
    check(firing.paused, "the firing says it paused the session");
    const lagS = (state.timeNs - firing.tsNs) / 1e9;
    facts.pauseAfterFiringS = lagS;
    check(lagS >= 0 && lagS <= PAUSE_SLACK_S, `the session stopped at the firing (${lagS.toFixed(3)} s after it)`);
    const clockText = (await page.locator('[data-testid="clock"]').textContent()) ?? "";
    facts.clock = clockText;
    check(Math.abs(clockSeconds(clockText) - state.timeNs / 1e9) < 0.11, `the clock of the bar shows the paused instant (${clockText})`);
    check(await page.locator('[data-testid="clock-box"].ml-clock--paused').isVisible(), "the transport shows «paused»");

    // 1. The bell and the notice, with the history on screen.
    const bell = page.locator('[data-testid="alert-bell"]');
    const count = ((await bell.locator(".ml-bell__count").textContent().catch(() => "")) ?? "").trim();
    facts.bell = count;
    check(state.unread >= 1 && count === String(state.unread), `the bell counts the firing (${count || "nothing"})`);
    const toast = page.locator('[data-testid="alert-toast"]');
    check(await toast.isVisible(), "the notice of the alert is on screen");
    check(((await toast.textContent()) ?? "").includes(ruleName), "the notice names the rule");

    // 2. The mark on the time axes, at the instant of the firing.
    const mark = state.marks.find((candidate) => candidate.label === ruleName);
    check(mark && mark.tsNs === firing.tsNs, "a mark of the alert is on the time axes at the instant of the firing");
    // The labels are registered when the charts paint; a loaded machine may paint a few frames late.
    let painted = [];
    for (let attempt = 0; attempt < 15 && painted.length === 0; attempt++) {
      if (attempt > 0) await sleep(200);
      painted = await page.evaluate((name) => (window.__mlCanvasLabels?.() ?? []).filter((label) => label.text.includes(name)).map((label) => label.panel), ruleName);
    }
    facts.paintedIn = [...new Set(painted)];
    const axes = { "terminal-denso": ["panel-price", "panel-heatmap"], "libro-protagonista": ["panel-price", "panel-book-focus"], "linea-de-tiempo": ["panel-timeline"] }[layout];
    check(painted.some((panel) => axes.includes(panel)), `the label of the mark is painted on ${axes.join(" or ")} (${facts.paintedIn.join(", ") || "nowhere"})`);
    await capture(page, "disparada", layout, problems, checks);

    // 4. The row of the history with the values at firing.
    const history = page.locator('[data-testid="alert-history"]');
    await history.waitFor({ state: "visible", timeout: 30_000 });
    const headers = await history.locator("thead th").allTextContents();
    const valuesAt = headers.findIndex((text) => text.trim() === words.values);
    check(valuesAt >= 0, "the history has the column «values at firing»");
    const row = history.locator("tbody tr", { hasText: ruleName }).first();
    check((await row.count()) === 1, "the history has the row of the firing");
    // The row of the firing is on screen whole, inside what the history shows (not under its header, not cut).
    const fits = await row.evaluate((tr) => {
      const box = tr.getBoundingClientRect();
      let scroller = tr.parentElement;
      while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      if (!scroller) return { ok: false, why: "no scrolling container" };
      const area = scroller.getBoundingClientRect();
      const head = tr.closest("table")?.querySelector("thead");
      const headBox = head && getComputedStyle(head).display !== "none" ? head.getBoundingClientRect() : null;
      const top = Math.max(area.top, headBox ? headBox.bottom : area.top);
      return { ok: box.top >= top - 1 && box.bottom <= area.bottom + 1 && box.height > 0, why: `row ${Math.round(box.top)}–${Math.round(box.bottom)}, shown ${Math.round(top)}–${Math.round(area.bottom)}` };
    });
    check(fits.ok, `the row of the firing is on screen whole (${fits.why})`);
    const cells = await row.locator("td").allTextContents();
    facts.historyRow = cells.map((text) => text.trim());
    check(valuesAt >= 0 && /\d/.test(cells[valuesAt] ?? "") && /[<>]/.test(cells[valuesAt] ?? ""), `the row gives the values compared at the firing («${(cells[valuesAt] ?? "").trim()}»)`);
    check(Math.abs(clockSeconds(cells[0] ?? "") - firing.tsNs / 1e9) < 1, `the row gives the time of the firing (${(cells[0] ?? "").trim()})`);
    // Using the history (a click in it) marks the firing as seen, and the bell goes quiet.
    await row.click();
    await page.waitForFunction(() => window.__mlAlerts?.().unread === 0, null, { timeout: 10_000 }).catch(() => undefined);
    const after = await probe(page);
    check(after.unread === 0 && (await bell.locator(".ml-bell__count").count()) === 0, "a click in the history marks the firing as seen");
    await capture(page, "historial", layout, problems, checks);
  } catch (error) {
    checks.push({ ok: false, what: `run failed: ${error.message}` });
  } finally {
    await close();
  }
  const failed = checks.filter((item) => !item.ok);
  if (failed.length > 0) failures++;
  for (const item of checks) console.error(`  ${item.ok ? "ok  " : "FAIL"} ${layout}: ${item.what}`);
  summary.push({ layout, ok: failed.length === 0, facts, failed: failed.map((item) => item.what) });
}

for (const layout of layouts) await run(layout);
writeFileSync(join(out, "alert.json"), `${JSON.stringify({ lang, width, height, summary }, null, 2)}\n`);
console.error(`${layouts.length} layouts, ${failures} with failures; summary in ${join(out, "alert.json")}`);
process.exit(failures === 0 ? 0 : 1);
