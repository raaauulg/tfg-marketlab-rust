#!/usr/bin/env node
// Takes a screenshot of a page with the bundled headless browser.
//
//   node e2e/shot.mjs --url <url> --out <png> [--width 1920] [--height 1080] [--lang es|en]
//                     [--wait <selector or ms>] [--click <selector>] [--scale 1] [--full]
//                     [--no-overflow] [--allow <json file>] [--keys <key,key,...>] [--clip x,y,w,h]
//
// --lang sets both the browser locale and the `lang` query parameter of the application.
// --wait takes a CSS selector to wait for, or a number of milliseconds. Without it the script waits for the
//        page to load, for its fonts and for two animation frames.
// --click clicks the first element that matches a CSS selector before the capture (to open a menu or a help).
// --clip captures only that rectangle of the viewport (CSS pixels; with --scale 2 it is magnified).
// --keys presses keys in order before the capture (a shortcut such as "Space" or "?").
// After the capture the page is audited for text that does not fit (see overflow.mjs); the report goes to
// stderr and the exit code is 1 when there are warnings. --no-overflow skips the audit; --allow replaces the
// allow list with the entries of a JSON file (`[{ selector, kind?, text?, reason }]`).
// The capture also fails (exit code 1) when the page threw, logged an error to the console, left the root of
// the application empty or shows a panel that failed to render; --allow-console keeps console errors as
// warnings only (a page that expects one, such as a source that cannot connect).
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { launchBrowser, parseArgs } from "./browser.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "./overflow.mjs";

const LOCALES = { es: "es-ES", en: "en-US" };

const args = parseArgs(process.argv.slice(2));
if (!args.url || !args.out || args.help) {
  console.error("usage: node e2e/shot.mjs --url <url> --out <png> [--width 1920 --height 1080] [--lang es|en] [--wait <selector or ms>] [--click <selector>] [--scale 1] [--full]");
  process.exit(args.help ? 0 : 2);
}
const width = Number(args.width ?? 1920);
const height = Number(args.height ?? 1080);
const lang = typeof args.lang === "string" ? args.lang : undefined;
const url = new URL(String(args.url));
if (lang) url.searchParams.set("lang", lang);
// The overflow audit also reads the text the panels paint on their canvases.
if (!args["no-overflow"] && !url.searchParams.has("labels")) url.searchParams.set("labels", "1");
const out = resolve(String(args.out));
mkdirSync(dirname(out), { recursive: true });

const { context, close } = await launchBrowser({
  viewport: { width, height },
  deviceScaleFactor: Number(args.scale ?? 1),
  locale: lang ? (LOCALES[lang] ?? lang) : undefined,
});
let failed = false;
try {
  const page = context.pages()[0] ?? (await context.newPage());
  page.on("pageerror", (error) => {
    failed = true;
    console.error(`[page error] ${error.stack ?? error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    if (!args["allow-console"]) failed = true;
    console.error(`[console] ${message.text()}`);
  });
  await page.goto(url.href, { waitUntil: "load", timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const wait = args.wait;
  if (typeof wait === "string" && /^\d+$/.test(wait)) await page.waitForTimeout(Number(wait));
  else if (typeof wait === "string") await page.waitForSelector(wait, { state: "visible", timeout: 60_000 });
  if (typeof args.click === "string") {
    await page.locator(args.click).first().click({ timeout: 30_000 });
    await page.waitForTimeout(300);
  }
  if (typeof args.keys === "string") {
    for (const key of args.keys.split(",")) await page.keyboard.press(key);
    await page.waitForTimeout(300);
  }
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
  // A page that animates on a busy machine can take long to settle on a frame.
  const clip = typeof args.clip === "string" ? args.clip.split(",").map(Number) : null;
  await page.screenshot({
    path: out,
    fullPage: Boolean(args.full),
    timeout: 180_000,
    ...(clip ? { clip: { x: clip[0], y: clip[1], width: clip[2], height: clip[3] } } : {}),
  });
  console.log(out);
  // A page that crashed renders nothing, or a panel's error message in place of the panel.
  const health = await page.evaluate(() => {
    const root = document.getElementById("root");
    return {
      empty: !root || root.childElementCount === 0 || (root.textContent ?? "").trim() === "",
      failed: [...document.querySelectorAll(".ml-panel--failed")].map((panel) => panel.getAttribute("data-testid") ?? "?"),
    };
  });
  if (health.empty) {
    failed = true;
    console.error("[page] the root of the application is empty");
  }
  if (health.failed.length > 0) {
    failed = true;
    console.error(`[page] panels that failed to render: ${health.failed.join(", ")}`);
  }
  if (!args["no-overflow"]) {
    const allow = typeof args.allow === "string" ? JSON.parse(readFileSync(resolve(args.allow), "utf8")) : ALLOW;
    const report = await auditOverflow(page, { allow });
    console.error(formatOverflow(report, `${url.pathname}${url.search} (${width}×${height})`));
    if (report.warnings.length > 0) failed = true;
  }
} finally {
  await close();
}
process.exit(failed ? 1 : 0);
