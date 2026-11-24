#!/usr/bin/env node
// End-to-end test of the guided tour of Mercado, on the built front end served by the plainest file server (the
// page runs its synthetic source; no simulator is needed). In each of the three layouts the six steps are walked:
// the step's title and counter, the highlight around the panel the step points at (or its equivalent, with the note
// that says so), the cards inside the window and beside the highlight. Then the keyboard (arrows, Tab kept inside the
// cards, Esc), the focus given back, the browser remembering the tour was seen, and «Ayuda» → «Recorrido guiado»
// opening it again, also from another screen. Every step is captured per language and size and audited for text that
// does not fit.
//
//   node e2e/sessions/tour.mjs --dist <built front end> [--port 8584] [--shots <dir>] [--langs es,en]
//                              [--sizes 1440x900,1920x1080] [--layouts a,b,c]
//
// Automated browsers do not get the tour by themselves (so the other visual audits see Mercado): `?tour=1` asks for
// it. The only console error allowed is the 404 of `/api/meta`: that is how the page learns there is no server.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { byId, capture, check, failed, LOCALES, openPage, settle, startPlain, until } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? 8584);
const dist = resolve(String(args.dist ?? join(here, "..", "..", "dist")));
const shots = resolve(String(args.shots ?? join(dist, "..", "tour-shots")));
const langs = String(args.langs ?? "es,en").split(",");
const sizes = String(args.sizes ?? "1440x900,1920x1080").split(",").map((size) => size.split("x").map(Number));
const LAYOUTS = String(args.layouts ?? "terminal-denso,libro-protagonista,linea-de-tiempo").split(",");
const NO_SERVER = [/404 \(Not Found\).*\/api\/meta/];
const STEPS = ["book", "depth", "transport", "studies", "alerts", "layout"];

const panel = (id) => `[data-testid="panel-${id}"]`;
/** What each step must highlight in each layout, and whether its note (an equivalent of the design's panel) shows. */
const EXPECTED = {
  "terminal-denso": {
    book: [panel("ladder"), false],
    depth: [panel("heatmap"), false],
    transport: [".ml-transport", false],
    studies: [panel("studies-strip"), false],
    alerts: [panel("alerts"), false],
    layout: ['[data-testid="layout"]', false],
  },
  "libro-protagonista": {
    book: [panel("book-focus"), true],
    depth: [panel("book-focus"), true],
    transport: [".ml-transport", false],
    studies: [panel("studies-strip"), false],
    alerts: ['[data-testid="tab-alerts"]', true],
    layout: ['[data-testid="layout"]', false],
  },
  "linea-de-tiempo": {
    book: [panel("ladder"), false],
    depth: ['[data-testid="lane-book"]', true],
    transport: [".ml-transport", false],
    studies: [`${panel("timeline")} .ml-timeline__labels`, true],
    alerts: ['[data-testid="drawer-tab-alerts"]', true],
    layout: ['[data-testid="layout"]', false],
  },
};

const plain = await startPlain(dist, port);
const { origin } = plain;
const url = (lang, layout, tour = "1") => `${origin}/?lang=${lang}&layout=${layout}${tour === null ? "" : `&tour=${tour}`}`;
const tourOn = (page) => byId(page, "tour").waitFor({ timeout: 30_000 });
const boxes = (page, selector) =>
  page.evaluate((selector) => {
    const box = (element) => {
      const r = element?.getBoundingClientRect();
      return r && r.width > 0 ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null;
    };
    return {
      spot: box(document.querySelector('[data-testid="tour-spot"]')),
      cards: box(document.querySelector('[data-testid="tour"] [role="dialog"]')),
      target: box([...document.querySelectorAll(selector)].find((element) => element.getBoundingClientRect().width > 0) ?? null),
      view: { width: window.innerWidth, height: window.innerHeight },
    };
  }, selector);
/** Opens the page with reduced motion: the highlight jumps to its panel instead of gliding, so it is measured where it ends. */
async function open(context, address) {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.emulateMedia({ reducedMotion: "reduce" });
  return openPage(context, address, NO_SERVER);
}
/** The boxes once the highlight has stopped moving (it glides from one panel to the next). */
async function steady(page, selector) {
  let last = null;
  return until(
    async () => {
      await page.waitForTimeout(200);
      const now = await boxes(page, selector);
      const same = last && JSON.stringify(last.spot) === JSON.stringify(now.spot) && JSON.stringify(last.cards) === JSON.stringify(now.cards);
      last = now;
      return same ? now : null;
    },
    10_000,
    "the highlight to settle",
  );
}
const inside = (inner, outer) => inner && outer && inner.left >= outer.left - 1 && inner.top >= outer.top - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1;
const apart = (a, b) => a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1;
const focusInCards = (page) => page.evaluate(() => Boolean(document.activeElement?.closest('[data-testid="tour"] [role="dialog"]')));

try {
  // The six steps in each layout.
  for (const layout of LAYOUTS) {
    const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: LOCALES.es });
    try {
      const { page, errors } = await open(context, url("es", layout));
      await tourOn(page);
      const titles = [];
      for (const [i, id] of STEPS.entries()) {
        await until(async () => (await byId(page, "tour").getAttribute("data-step")) === id, 10_000, `step ${id}`);
        const [selector, withNote] = EXPECTED[layout][id];
        const { spot, cards, target, view } = await steady(page, selector);
        const counter = (await byId(page, "tour-step").textContent()) ?? "";
        const title = ((await byId(page, "tour-title").textContent()) ?? "").trim();
        titles.push(title);
        const note = (await byId(page, "tour-note").count()) > 0;
        const inView = cards && cards.left >= 0 && cards.top >= 0 && cards.right <= view.width && cards.bottom <= view.height;
        check(
          counter.includes(`${i + 1} de 6`) && title.length > 0 && inside(target, spot) && inView && note === withNote,
          `${layout} · ${i + 1} ${id}: «${title}», the highlight holds ${selector}${withNote ? ", with its note" : ""}, the cards inside the window` +
            (inside(target, spot) && inView ? "" : ` (${JSON.stringify({ counter, note, spot, target, cards })})`),
        );
        if (id !== "transport" && id !== "layout") {
          // Beside the highlight; a panel with no room around it is covered as little as possible.
          const area = (box) => (box.right - box.left) * (box.bottom - box.top);
          const shared = Math.max(0, Math.min(cards.right, spot.right) - Math.max(cards.left, spot.left)) * Math.max(0, Math.min(cards.bottom, spot.bottom) - Math.max(cards.top, spot.top));
          const share = shared / area(spot);
          check(apart(cards, spot) || share < 0.1, `${layout} · ${id}: the cards sit beside the highlight (they cover ${(100 * share).toFixed(1)} % of it)`);
        }
        check(await focusInCards(page), `${layout} · ${id}: the focus is in the cards`);
        if (i < STEPS.length - 1) await byId(page, "tour-next").click();
      }
      check(new Set(titles).size === 6, `${layout}: six different titles`);
      check(((await byId(page, "tour-next").textContent()) ?? "").includes("Terminar"), `${layout}: the last step ends the tour`);
      await byId(page, "tour-next").click();
      await byId(page, "tour").waitFor({ state: "detached", timeout: 10_000 });
      check(true, `${layout}: finished`);
      check(errors.length === 0, `${layout}: no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    } finally {
      await close();
    }
  }

  // The keyboard, the focus, what the browser remembers, and «Ayuda».
  {
    const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: LOCALES.es });
    try {
      const { page, errors } = await open(context, url("es", "terminal-denso"));
      await tourOn(page);
      check((await page.evaluate(() => localStorage.getItem("marketlab.tour.seen"))) === null, "not remembered as seen while it is open");
      const stepOf = () => byId(page, "tour").getAttribute("data-step");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");
      check((await stepOf()) === "transport", "→ moves forward");
      await page.keyboard.press("ArrowLeft");
      check((await stepOf()) === "depth", "← moves back");
      await byId(page, "tour-goto-alerts").click();
      check((await stepOf()) === "alerts", "a step of «Lo que queda» is reached directly");
      let kept = true;
      for (let i = 0; i < 14; i++) {
        await page.keyboard.press("Tab");
        kept &&= await focusInCards(page);
      }
      await page.keyboard.press("Shift+Tab");
      kept &&= await focusInCards(page);
      check(kept, "Tab and Shift+Tab stay inside the cards");
      const before = (await byId(page, "clock").textContent()) ?? "";
      await page.keyboard.press("Escape");
      await byId(page, "tour").waitFor({ state: "detached", timeout: 10_000 });
      check(true, "Esc leaves the tour");
      check((await page.evaluate(() => localStorage.getItem("marketlab.tour.seen"))) === "1", "the browser remembers it was seen");
      await page.waitForTimeout(600);
      check(((await byId(page, "clock").textContent()) ?? "") !== before, "the market keeps running (Esc and the arrows went to the tour, not to the transport)");

      // A visit without `?tour`: not opened again.
      await page.goto(url("es", "terminal-denso", null), { waitUntil: "load" });
      await page.waitForTimeout(3_000);
      check((await byId(page, "tour").count()) === 0, "it does not open again by itself");
      await byId(page, "topbar-help").click();
      await byId(page, "help-menu").waitFor({ timeout: 10_000 });
      await byId(page, "help-menu-tour").click();
      await tourOn(page);
      check((await stepOf()) === "book", "«Ayuda» → «Recorrido guiado» opens it at its first step");
      await byId(page, "tour-skip").click();
      await byId(page, "tour").waitFor({ state: "detached", timeout: 10_000 });
      check(await page.evaluate(() => document.activeElement?.closest('[data-testid="topbar-help"]') !== null || document.activeElement === document.body), "the focus goes back to the page");

      // From another screen: it goes to Mercado first.
      await page.goto(`${url("es", "terminal-denso", null)}#validacion`, { waitUntil: "load" });
      await byId(page, "topbar-help").click();
      await byId(page, "help-menu-tour").click();
      await tourOn(page);
      check((await page.evaluate(() => location.hash)) === "", "from Validación it goes to Mercado and opens there");
      await page.keyboard.press("Escape");
      check(errors.length === 0, `no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    } finally {
      await close();
    }
  }

  // Captures: every step, per layout, language and size.
  if (!args["no-shots"]) {
    for (const layout of LAYOUTS) {
      for (const lang of langs) {
        for (const [width, height] of sizes) {
          const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
          try {
            const tag = `${layout}-${lang}-${width}x${height}`;
            const { page, errors } = await open(context, url(lang, layout));
            await tourOn(page);
            await page.waitForTimeout(2_000);
            for (const [i, id] of STEPS.entries()) {
              await byId(page, `tour-goto-${id}`).click();
              await until(async () => (await byId(page, "tour").getAttribute("data-step")) === id, 10_000, `step ${id}`);
              await steady(page, "body");
              await settle(page);
              await capture(page, shots, `tour-${tag}-${i + 1}-${id}`);
            }
            check(errors.length === 0, `${tag}: no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
          } finally {
            await close();
          }
        }
      }
    }
  }
} catch (error) {
  check(false, `run failed: ${error.stack ?? error.message}`);
} finally {
  await plain.stop();
}
console.log(failed() === 0 ? "sessions (tour): all checks passed" : `sessions (tour): ${failed()} checks failed`);
process.exit(failed() === 0 ? 0 : 1);
