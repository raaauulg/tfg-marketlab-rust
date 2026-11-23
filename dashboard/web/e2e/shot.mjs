#!/usr/bin/env node
// Takes a screenshot of a page with the bundled headless browser.
//
//   node e2e/shot.mjs --url <url> --out <png> [--width 1920] [--height 1080] [--lang es|en]
//                     [--wait <selector or ms>] [--click <selector>] [--scale 1] [--full]
//
// --lang sets both the browser locale and the `lang` query parameter of the application.
// --wait takes a CSS selector to wait for, or a number of milliseconds. Without it the script waits for the
//        page to load, for its fonts and for two animation frames.
// --click clicks the first element that matches a CSS selector before the capture (to open a menu or a help).
// Messages the page logs as errors are echoed to stderr; the exit code is 1 if the page threw.
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { launchBrowser, parseArgs } from "./browser.mjs";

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
    console.error(`[page error] ${error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`[console] ${message.text()}`);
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
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
  await page.screenshot({ path: out, fullPage: Boolean(args.full) });
  console.log(out);
} finally {
  await close();
}
process.exit(failed ? 1 : 0);
