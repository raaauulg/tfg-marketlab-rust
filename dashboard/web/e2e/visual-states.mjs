#!/usr/bin/env node
// The states of the design that the matrix does not reach (visual-matrix.mjs): the crosshair with its card over
// the main plot of each layout, a panel floating in its own window, the chooser of lanes and the tab «Spread y
// perp» (the fired alert needs a session where a rule fires; the live run captures it, see e2e/live). Every
// capture is audited for text that does not fit (overflow.mjs); the run fails on any warning, page error,
// console error, empty root or failed panel.
//
//   node e2e/visual-states.mjs --url http://127.0.0.1:8505/ --out <directory> [--lang es] [--size 1440x900]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "./browser.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "./overflow.mjs";

const LAYOUTS = ["terminal-denso", "libro-protagonista", "linea-de-tiempo"];
/** Where the pointer rests for the crosshair: inside the data of the protagonist plot of each layout. */
const PLOT = {
  "terminal-denso": { selector: '[data-testid="panel-heatmap"]', at: (box) => [box.x + box.width - 140, box.y + box.height * 0.45] },
  "libro-protagonista": { selector: '[data-testid="panel-book-focus"]', at: (box) => [box.x + box.width * 0.55, box.y + box.height * 0.45] },
  "linea-de-tiempo": { selector: '[data-testid="panel-timeline"]', at: (box) => [box.x + box.width - 110, box.y + box.height * 0.3] },
};
const LOCALES = { es: "es-ES", en: "en-US" };

const args = parseArgs(process.argv.slice(2));
if (!args.url || !args.out) {
  console.error("usage: node e2e/visual-states.mjs --url <base url> --out <directory> [--lang es] [--size 1440x900]");
  process.exit(2);
}
const out = resolve(String(args.out));
mkdirSync(out, { recursive: true });
const lang = String(args.lang ?? "es");
const [width, height] = String(args.size ?? "1440x900").split("x").map(Number);

const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));

let failures = 0;
const summary = [];

async function run(name, layout, extra, act) {
  const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
  const problems = [];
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
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
    await page.goto(url.href, { waitUntil: "load", timeout: 60_000 });
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await act(page);
    await settle(page);
    const file = `${name}-${layout}-${lang}-${width}x${height}`;
    await page.screenshot({ path: join(out, `${file}.png`), timeout: 180_000 });
    const health = await page.evaluate(() => {
      const root = document.getElementById("root");
      return {
        empty: !root || root.childElementCount === 0 || (root.textContent ?? "").trim() === "",
        failed: [...document.querySelectorAll(".ml-panel--failed")].map((panel) => panel.getAttribute("data-testid") ?? "?"),
      };
    });
    const report = await auditOverflow(page, { allow: ALLOW });
    const issues = [...problems];
    if (health.empty) issues.push("the root of the application is empty");
    if (health.failed.length > 0) issues.push(`panels that failed: ${health.failed.join(", ")}`);
    const ok = report.warnings.length === 0 && issues.length === 0;
    if (!ok) failures++;
    summary.push({ name: file, warnings: report.warnings.length, issues });
    console.error(formatOverflow(report, file));
    for (const issue of issues) console.error(`  ${issue}`);
  } catch (error) {
    failures++;
    summary.push({ name: `${name}-${layout}`, warnings: 0, issues: [`run failed: ${error.message}`] });
    console.error(`FAILED ${name}-${layout}: ${error.message}`);
  } finally {
    await close();
  }
}

for (const layout of LAYOUTS) {
  // The crosshair: the pointer over the protagonist plot, a little left of «now», where there is data.
  await run("cursor", layout, {}, async (page) => {
    await page.waitForTimeout(30_000);
    const box = await page.locator(PLOT[layout].selector).first().boundingBox();
    if (!box) throw new Error(`no ${PLOT[layout].selector}`);
    const [x, y] = PLOT[layout].at(box);
    await page.mouse.move(x, y);
    await page.waitForTimeout(600);
  });
  // A panel in its own floating window.
  await run("flotante", layout, { open: "study-vpin" }, async (page) => {
    await page.waitForTimeout(12_000);
    await page.waitForSelector(".dv-resize-container", { state: "visible", timeout: 30_000 });
  });
}
// The chooser of lanes of «Línea de tiempo», open.
await run("carriles", "linea-de-tiempo", {}, async (page) => {
  await page.waitForTimeout(12_000);
  await page.locator('[data-testid="lanes-add"]').first().click({ timeout: 30_000 });
  await page.waitForSelector('[data-testid="lanes-chooser"]', { state: "visible", timeout: 30_000 });
  await page.waitForTimeout(300);
});
// The tab «Spread y perp» of «Libro protagonista».
await run("spread-perp", "libro-protagonista", {}, async (page) => {
  await page.waitForTimeout(12_000);
  await page.locator(".dv-tab", { hasText: lang === "en" ? "Spread and perp" : "Spread y perp" }).first().click({ timeout: 30_000 });
  await page.waitForTimeout(1500);
});

writeFileSync(join(out, "states.json"), JSON.stringify(summary, null, 2));
console.log(`${summary.length} captures, ${failures} with problems; summary in ${join(out, "states.json")}`);
process.exit(failures > 0 ? 1 : 0);
