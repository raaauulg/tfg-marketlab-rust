#!/usr/bin/env node
// Screen test of the market phases and the trading calendar (protocol draft 7), on the synthetic recording of
// the seams: one feed with two instruments of their own book, open from 0 to 3 s with an opening auction until
// 1 s, and the phases auction → continuous → closed (`protocol/fixtures/seams/two-instruments-phases.mlrec`).
//
//   node e2e/seams/phases.mjs [--dist <built front end>] [--port 8594] [--shots <dir>] [--langs es,en]
//
// Per language, with the recording paused at 0.5 s, 2.5 s and 3.9 s: the session bar shows the phase while it is
// not continuous trading (the auction, with its indicative price and volume in the title, then «closed») and
// nothing at 2.5 s (a jump past the events: the calendar speaks);
// the rewinder shades the span the calendar keeps closed (3–4 s) and nothing before it, and its legend names the
// shade; the price chart of the dense layout, pinned to two candles of 1 s (`?candles=2`) so that the span of 1 s is
// wide on it, shades the span with its label at 3.9 s and not before it (the span is still ahead of its window at
// 2.5 s); the page throws nothing and logs no error, and every state passes the overflow audit (overflow.mjs). The front end must be built
// first (`npx vite build`, in `web/dist`, or `--dist <dir>`).
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { DEFAULTS, openPage, startStatic } from "../live/lib.mjs";
import { auditOverflow, formatOverflow } from "../overflow.mjs";

const args = parseArgs(process.argv.slice(2));
const dist = resolve(String(args.dist ?? DEFAULTS.dist));
const port = Number(args.port ?? 8594);
const langs = String(args.langs ?? "es,en").split(",");
const shotsDir = args.shots ? resolve(String(args.shots)) : null;
const FIXTURES = resolve(new URL("../../../protocol/fixtures/", import.meta.url).pathname);
const REC = "/seams/two-instruments-phases.mlrec";
const LOCALES = { es: "es-ES", en: "en-US" };
const WORDS = {
  es: { auction: "Subasta", closed: "Cerrado", indicative: "Precio indicativo 1000,01; volumen indicativo 0,260", key: "mercado cerrado", span: "Mercado cerrado" },
  en: { auction: "Auction", closed: "Closed", indicative: "Indicative price 1,000.01; indicative volume 0.260", key: "market closed", span: "Market closed" },
};

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

/** The phase badge of the session bar: whether it shows, and its text. */
async function badge(page) {
  const element = page.locator('[data-testid="market-phase"]');
  const visible = await element.isVisible();
  return {
    visible,
    text: visible ? ((await element.textContent()) ?? "").trim() : "",
    title: (await element.getAttribute("title")) ?? "",
    phase: await element.getAttribute("data-phase"),
  };
}

/**
 * Brightness of the background of the rewinder's track at two fractions of its width (`at` and `reference`): the
 * median of the upper half of a column of its canvas (the track; the clock labels are below it), so the line of
 * prices drawn over it does not count. A shaded span differs from the open track beside it (the closed span is
 * darker; the warm-up, which this recording has not, would be lighter).
 */
function trackShade(page, at, reference) {
  return page.evaluate(
    ([at, reference]) => {
      const canvas = document.querySelector('[data-testid="rewinder-track"] canvas');
      if (!(canvas instanceof HTMLCanvasElement)) return null;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      const rows = Math.max(1, Math.floor(canvas.height / 2));
      const median = (fraction) => {
        const data = ctx.getImageData(Math.floor(canvas.width * fraction), 0, 1, rows).data;
        const values = [];
        for (let i = 0; i < data.length; i += 4) values.push(data[i] + data[i + 1] + data[i + 2]);
        values.sort((a, b) => a - b);
        return values[Math.floor(values.length / 2)];
      };
      return { at: median(at), reference: median(reference) };
    },
    [at, reference],
  );
}

/** The label of the closed span painted on the price chart (the register of canvas text, `?labels=1`), or null. */
async function chartSpanLabel(page, text) {
  return page.evaluate(
    (text) => (window.__mlCanvasLabels?.() ?? []).find((label) => label.panel === "panel-price" && label.source === "marks" && label.text === text) ?? null,
    text,
  );
}

async function open(context, origin, lang, t, layout = null) {
  const extra = layout ? `&layout=${layout}&candles=2` : "";
  const url = `${origin}/?lang=${lang}&labels=1${extra}&source=recording&rec=${encodeURIComponent(REC)}&t=${t}&paused=1#mercado`;
  const opened = await openPage(context, url);
  await opened.page.evaluate(() => document.fonts.ready.then(() => undefined));
  await opened.page.waitForSelector(layout ? '[data-testid="panel-price"] canvas' : '[data-testid="rewinder-track"] canvas', { timeout: 30_000 });
  await opened.page.waitForTimeout(1500);
  return opened;
}

const server = await startStatic([dist, FIXTURES], port);
const browser = await launchBrowser({ viewport: { width: 1440, height: 900 } });
try {
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  for (const lang of langs) {
    const words = WORDS[lang] ?? WORDS.es;
    const states = [
      { t: 0.5, name: "subasta" },
      { t: 2.5, name: "continuo" },
      { t: 3.9, name: "cerrado" },
    ];
    for (const state of states) {
      const { page, errors } = await open(browser.context, server.origin, lang, state.t);
      const shown = await badge(page);
      if (state.name === "subasta") {
        check(shown.visible && shown.text.startsWith(words.auction), `${lang} ${state.t} s: the bar shows the auction («${shown.text}»)`);
        check(shown.title.includes(words.indicative), `${lang} ${state.t} s: with its indicative price and volume in the title («${shown.title}»)`);
      } else if (state.name === "continuo") {
        check(!shown.visible, `${lang} ${state.t} s: continuous trading shows no phase («${shown.text}»)`);
      } else {
        check(shown.visible && shown.text === words.closed && shown.phase === "closed", `${lang} ${state.t} s: the bar shows the market closed («${shown.text}»)`);
      }
      const shade = await trackShade(page, 0.88, 0.4);
      if (shade === null) check(false, `${lang} ${state.t} s: the rewinder has a canvas`);
      else if (state.name === "cerrado") check(Math.abs(shade.at - shade.reference) > 3, `${lang} ${state.t} s: the rewinder shades the closed span (${shade.at.toFixed(1)} against ${shade.reference.toFixed(1)})`);
      else check(Math.abs(shade.at - shade.reference) <= 3, `${lang} ${state.t} s: nothing shaded while open (${shade.at.toFixed(1)} against ${shade.reference.toFixed(1)})`);
      const key = page.locator('[data-testid="rewinder-legend-closed"]');
      const keyText = (await key.count()) > 0 && (await key.isVisible()) ? ((await key.textContent()) ?? "").trim() : "";
      check(keyText === words.key, `${lang} ${state.t} s: the legend of the rewinder names the closed span («${keyText}»)`);
      const dense = await open(browser.context, server.origin, lang, state.t, "terminal-denso");
      const label = await chartSpanLabel(dense.page, words.span);
      if (state.name === "cerrado") check(label !== null, `${lang} ${state.t} s: the price chart shades the closed span with its label`);
      else check(label === null, `${lang} ${state.t} s: the price chart shades nothing while the span is ahead of it`);
      check(dense.errors.length === 0, `${lang} ${state.t} s: no page errors in the dense layout${dense.errors.length ? `\n  ${dense.errors.join("\n  ")}` : ""}`);
      if (shotsDir) await dense.page.screenshot({ path: join(shotsDir, `fases-${state.name}-denso-${lang}.png`) });
      await dense.page.close();
      const audit = await auditOverflow(page);
      check(audit.warnings.length === 0, `${lang} ${state.t} s: overflow audit${audit.warnings.length ? `\n${formatOverflow(audit, state.name)}` : ""}`);
      check(errors.length === 0, `${lang} ${state.t} s: no page errors${errors.length ? `\n  ${errors.join("\n  ")}` : ""}`);
      if (shotsDir) await page.screenshot({ path: join(shotsDir, `fases-${state.name}-${lang}.png`) });
      await page.close();
    }
  }
} finally {
  await browser.close();
  await server.stop();
}
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
