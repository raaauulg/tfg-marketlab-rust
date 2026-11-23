#!/usr/bin/env node
// End-to-end check of the results screens (Validación, Cruce R1/R2/R3, Filtrado) and the screenshots of their states.
//
//   node e2e/results/results.mjs --base http://127.0.0.1:8560/ [--shots <dir>] [--langs es,en]
//                                (the captures go by default to the shots/h5-resultados folder of the workspace)
//                                [--sizes 1440x900,1920x1080] [--full 1440] [--screens validacion,cruce,filtrado]
//
// For every screen, language and size it opens the screen, checks that the painted text carries the sentinels of
// the published results (ρ(R2, R3) = 0.941, 18 of 21 criteria, the passive fill by entry and environment…), takes
// the screenshots of its states (the screen as it opens, a fee table changed, a strategy highlighted on hover,
// the post hoc reading of the claims, the segments scrolled into view) and audits each one for text that does not fit (overflow.mjs). With --full
// it also captures each screen whole, at that width, with the viewport as tall as its content.
// The page must be served from a build (`vite build` then `vite preview`).
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { DASH_HOME } from "../live/lib.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "../overflow.mjs";

const args = parseArgs(process.argv.slice(2));
const base = String(args.base ?? "http://127.0.0.1:8560/");
const LOCALES = { es: "es-ES", en: "en-US" };

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

/** Sentinels of the painted text, per screen and language: figures as each language writes them. */
const SENTINELS = {
  validacion: {
    es: ["18 / 21", "18 de 21 criterios · 8 ventanas de diseño", "A1 y A4 fallan · 83 ventanas", "0,443 [0,428; 0,455]", "techo de la banda, citado en la ficha: 5,146", "0,447 / 0,728", "79 de 83"],
    en: ["18 / 21", "18 of 21 criteria · 8 design windows", "A1 and A4 fail · 83 windows", "0.443 [0.428; 0.455]", "band ceiling, cited in the card: 5.146", "0.447 / 0.728", "79 of 83"],
  },
  cruce: {
    es: ["ρ(R2, R3) = 0,941 [0,931; 0,963]", "regret de 29 pb sobre un rango de 8670 pb", "4,6 · 3,4 · 2,2"],
    en: ["ρ(R2, R3) = 0.941 [0.931; 0.963]", "regret of 29 bp over a range of 8,670 bp", "4.6 · 3.4 · 2.2"],
  },
  filtrado: {
    es: ["44,7 %", "1,00 %", "0,23 %", "78,0 %", "67,1 %", "27,2 %", "+6,04 [2,54; 10,24]"],
    en: ["44.7 %", "1.00 %", "0.23 %", "78.0 %", "67.1 %", "27.2 %", "+6.04 [2.54; 10.24]"],
  },
};

/** The states captured per screen: a name and what to do once the screen is open. */
const STATES = {
  validacion: [
    { name: "inicio", act: async () => {} },
    { name: "afirmaciones-v2", act: async (page) => page.click('[data-testid="val-claims-view"] button:nth-child(2)') },
    {
      name: "segmentos",
      act: async (page) =>
        page.evaluate(() => document.querySelector('[data-testid="res-validation-segment-detail"]')?.scrollIntoView({ block: "start" })),
    },
  ],
  cruce: [
    { name: "inicio", act: async () => {} },
    { name: "comision-cero", act: async (page) => page.click('[data-testid="xover-fee"] button:nth-child(4)') },
    { name: "resalte", act: async (page) => page.hover('[data-testid="xover-slope"] [data-label="M3a"]') },
  ],
  filtrado: [
    { name: "inicio", act: async () => {} },
    { name: "comision-cero", act: async (page) => page.click('[data-testid="filter-fee"] button:nth-child(4)') },
  ],
};

function urlOf(lang, screen) {
  const url = new URL(base);
  url.searchParams.set("lang", lang);
  url.hash = screen;
  return url.href;
}

async function openScreen(context, lang, screen) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(`[page error] ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`[console] ${message.text()}`);
  });
  await page.goto(urlOf(lang, screen), { waitUntil: "load", timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForSelector('[data-testid="res-scroll"]', { timeout: 30_000 });
  await page.waitForTimeout(600);
  return { page, errors };
}

const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));

async function capture(page, errors, file, label) {
  await settle(page);
  await page.screenshot({ path: file, timeout: 120_000 });
  const report = await auditOverflow(page, { allow: ALLOW });
  check(report.warnings.length === 0, `${label}: ${report.warnings.length} overflow warning(s)`);
  if (report.warnings.length > 0) console.error(formatOverflow(report, label));
  check(errors.length === 0, `${label}: no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
  console.log(file);
}

async function shots(dir, langs, sizes, fullWidth) {
  mkdirSync(dir, { recursive: true });
  for (const [width, height] of sizes) {
    for (const lang of langs) {
      const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] });
      try {
        for (const [screen, states] of Object.entries(STATES).filter(([id]) => screens.includes(id))) {
          for (const state of states) {
            const { page, errors } = await openScreen(context, lang, screen);
            if (state.name === "inicio") {
              const text = await page.locator(`[data-testid="screen-${screen}"]`).innerText();
              const flat = text.replace(/\s+/g, " ");
              for (const sentinel of SENTINELS[screen][lang]) check(flat.includes(sentinel), `${screen} ${lang} ${width}×${height}: painted «${sentinel}»`);
              check(!/45–78|0[,.]2–27/.test(flat), `${screen} ${lang}: no passive-fill range of an earlier summary`);
            }
            await state.act(page);
            await page.waitForTimeout(300);
            await capture(page, errors, join(dir, `${screen}-${state.name}-${lang}-${width}x${height}.png`), `${screen} ${state.name} ${lang} ${width}×${height}`);
            await page.close();
          }
        }
      } finally {
        await close();
      }
    }
  }
  if (!fullWidth) return;
  for (const lang of langs) {
    const { context, close } = await launchBrowser({ viewport: { width: fullWidth, height: 900 }, locale: LOCALES[lang] });
    try {
      for (const screen of screens) {
        const { page, errors } = await openScreen(context, lang, screen);
        // As tall as the content: the scroller shows everything and nothing straddles the bottom.
        const extra = await page.evaluate(() => {
          const scroller = document.querySelector('[data-testid="res-scroll"]');
          return scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
        });
        await page.setViewportSize({ width: fullWidth, height: 900 + extra });
        await page.waitForTimeout(400);
        await capture(page, errors, join(dir, `${screen}-completa-${lang}-${fullWidth}.png`), `${screen} whole ${lang} ${fullWidth}`);
        await page.close();
      }
    } finally {
      await close();
    }
  }
}

const dir = resolve(String(typeof args.shots === "string" ? args.shots : join(DASH_HOME, "shots", "h5-resultados")));
const langs = String(args.langs ?? "es,en").split(",");
const sizes = String(args.sizes ?? "1440x900,1920x1080")
  .split(",")
  .map((size) => size.split("x").map(Number));
const fullWidth = args.full ? Number(args.full) : 0;
const screens = String(args.screens ?? Object.keys(STATES).join(",")).split(",");
await shots(dir, langs, sizes, fullWidth);
console.log(failures === 0 ? "All checks passed." : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
