#!/usr/bin/env node
// Visual audit of the market screen: the three layouts × es/en × 1440×900 and 1920×1080 × four states (running,
// paused, a panel's help open, the layout picker open). Every capture is saved and audited for text that does
// not fit (overflow.mjs); the run fails on any warning, on a page error or console error, on an empty root and
// on a panel that failed to render.
//
//   node e2e/visual-matrix.mjs --url http://127.0.0.1:8505/ --out <directory> [--wait 12000]
//                              [--layouts a,b,c] [--langs es,en] [--sizes 1440x900,1920x1080]
//
// One page load per layout, language and size; the states follow each other on that page.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "./browser.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "./overflow.mjs";

const LAYOUTS = ["terminal-denso", "libro-protagonista", "linea-de-tiempo"];
/** The help opened in each layout: the protagonist of the layout. */
const HELP = {
  "terminal-denso": '[data-testid="panel-heatmap"] [data-testid="help"]',
  "libro-protagonista": '[data-testid="panel-book-focus"] [data-testid="help"]',
  "linea-de-tiempo": '[data-testid="lane-book"] [data-testid="help"]',
};
const LOCALES = { es: "es-ES", en: "en-US" };

const args = parseArgs(process.argv.slice(2));
if (!args.url || !args.out) {
  console.error("usage: node e2e/visual-matrix.mjs --url <base url> --out <directory> [--wait ms] [--layouts …] [--langs …] [--sizes …]");
  process.exit(2);
}
const out = resolve(String(args.out));
mkdirSync(out, { recursive: true });
const wait = Number(args.wait ?? 12_000);
const layouts = typeof args.layouts === "string" ? args.layouts.split(",") : LAYOUTS;
const langs = typeof args.langs === "string" ? args.langs.split(",") : ["es", "en"];
const sizes = (typeof args.sizes === "string" ? args.sizes : "1440x900,1920x1080").split(",").map((size) => size.split("x").map(Number));

const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));

let failures = 0;
const summary = [];
for (const layout of layouts) {
  for (const lang of langs) {
    for (const [width, height] of sizes) {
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
        await page.goto(url.href, { waitUntil: "load", timeout: 60_000 });
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.waitForTimeout(wait);

        const capture = async (state) => {
          await settle(page);
          const name = `${layout}-${lang}-${width}x${height}-${state}`;
          await page.screenshot({ path: join(out, `${name}.png`), timeout: 180_000 });
          const health = await page.evaluate(() => {
            const root = document.getElementById("root");
            return {
              empty: !root || root.childElementCount === 0 || (root.textContent ?? "").trim() === "",
              failed: [...document.querySelectorAll(".ml-panel--failed")].map((panel) => panel.getAttribute("data-testid") ?? "?"),
            };
          });
          const report = await auditOverflow(page, { allow: ALLOW });
          const issues = [...problems.splice(0)];
          if (health.empty) issues.push("the root of the application is empty");
          if (health.failed.length > 0) issues.push(`panels that failed: ${health.failed.join(", ")}`);
          const ok = report.warnings.length === 0 && issues.length === 0;
          if (!ok) failures++;
          summary.push({ name, warnings: report.warnings.length, issues });
          console.error(formatOverflow(report, name));
          for (const issue of issues) console.error(`  ${issue}`);
        };

        await capture("running");
        // The layout picker open.
        await page.locator('[data-testid="layout"]').first().click({ timeout: 30_000 });
        await page.waitForSelector('[data-testid="layout-picker"]', { state: "visible", timeout: 30_000 });
        await page.waitForTimeout(300);
        await capture("selector");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        // The help of the layout's main panel.
        await page.locator(HELP[layout]).first().click({ timeout: 30_000 });
        await page.waitForSelector('[data-testid="help-popover"]', { state: "visible", timeout: 30_000 });
        await page.waitForTimeout(300);
        await capture("help");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        // Paused.
        await page.locator('[data-testid="transport-pause"]').first().click({ timeout: 30_000 });
        await page.waitForTimeout(800);
        await capture("paused");
      } catch (error) {
        failures++;
        summary.push({ name: `${layout}-${lang}-${width}x${height}`, warnings: 0, issues: [`run failed: ${error.message}`] });
        console.error(`FAILED ${layout}-${lang}-${width}x${height}: ${error.message}`);
      } finally {
        await close();
      }
    }
  }
}
writeFileSync(join(out, "matrix.json"), JSON.stringify(summary, null, 2));
console.log(`${summary.length} captures, ${failures} with problems; summary in ${join(out, "matrix.json")}`);
process.exit(failures > 0 ? 1 : 0);
