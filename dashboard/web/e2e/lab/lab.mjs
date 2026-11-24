#!/usr/bin/env node
// End-to-end test of the Laboratorio on its test double, and the screenshots of its states.
//
//   node e2e/lab/lab.mjs --base http://127.0.0.1:8540/ [--flow] [--shots <dir>] [--langs es,en]
//                        [--sizes 1440x900,1920x1080]
//
// --flow     drives the screen as a person would and checks what it shows: the catalog by section, a value out
//            of range refused next to its control, the summary of changes and of values outside the validated
//            domain, «Apply and restart» with its rebuild and the twin B, a shock of the perpetual, a scheduled
//            withdrawal of liquidity with its countdown, an own order in a session without seats (rebuilt with
//            one), an injection refused with its reason, the impact A − B and the ticket of the desk.
// --shots    captures the states of the screen in every language and size, and audits each capture for text
//            that does not fit (overflow.mjs, header-wrap included). Without either flag it does both.
// The page must be served from a build for the tests (`VITE_LAB_DOUBLE=1 vite build`, then `vite preview`): a
// production build leaves the double out. The double is `?labdouble=1`, and the session bar marks it.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "../overflow.mjs";

const args = parseArgs(process.argv.slice(2));
const base = String(args.base ?? "http://127.0.0.1:8540/");
const both = !args.flow && !args.shots;
const LOCALES = { es: "es-ES", en: "en-US" };

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

function urlOf(lang, query) {
  const url = new URL(base);
  url.searchParams.set("labdouble", "1");
  url.searchParams.set("lang", lang);
  url.searchParams.set("labels", "1");
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
  url.hash = "laboratorio";
  return url.href;
}

async function openLab(context, lang, query) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(`[page error] ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`[console] ${message.text()}`);
  });
  await page.goto(urlOf(lang, query), { waitUntil: "load", timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForSelector('[data-testid="lab-section-population"]', { timeout: 30_000 });
  return { page, errors };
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
  await page.waitForFunction(predicate, arg, { timeout, polling: 100 });
}

/** Seconds of session time shown by the timeline. */
async function nowSeconds(page) {
  const text = await textOf(page, "timeline-now");
  const [h, m, s] = text.split(":").map(Number);
  return h * 3600 + m * 60 + s;
}

function clock(seconds) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(Math.floor(seconds % 60))}`;
}

/**
 * Types a passive buy price 20 USDT below the touch the field shows: the double's market falls fast after its
 * shock, and a price nearer the touch would cross before the next boundary.
 */
async function restBelowTouch(page, scope) {
  const price = page.locator(`${scope} [data-testid="order-price"]`);
  const raw = ((await price.inputValue()) ?? "").replace(/[\s\u202f]/g, "");
  const decimal = raw.lastIndexOf(",") > raw.lastIndexOf(".") ? "," : ".";
  const touch = Number(raw.split(decimal === "," ? "." : ",").join("").replace(decimal, "."));
  await price.click();
  await price.press("Control+A");
  await price.type((touch - 20).toFixed(2).replace(".", decimal));
  await price.press("Enter");
}

async function closeToasts(page) {
  for (let i = 0; i < 5 && (await page.locator('[data-testid="toast-close"]').count()) > 0; i++) {
    await page.locator('[data-testid="toast-close"]').first().click().catch(() => undefined);
    await page.waitForTimeout(100);
  }
}

async function flow(context) {
  const { page, errors } = await openLab(context, "es", { prefill: 120, rebuild: 60 });
  const sections = await page.locator('[data-testid^="lab-section-"]').count();
  check(sections === 6, `six sections of parameters (${sections})`);
  check((await page.locator('[data-testid="param-population.arb"] input').count()) === 0, "a fixed parameter has no field");
  check((await textOf(page, "param-population.arb")).includes("fijo"), "a fixed parameter says why");

  await setValue(page, "param-value-population.mm", "40");
  await page.waitForSelector('[data-testid="param-error-population.mm"]', { timeout: 5_000 });
  check(true, `a value out of range is refused next to its control: «${await textOf(page, "param-error-population.mm")}»`);
  await setValue(page, "param-value-population.mm", "10");
  await setValue(page, "param-value-population.zi", "200");
  await page.locator('[data-testid="lab-section-intensity"] button').first().click();
  await setValue(page, "param-value-zi.p_cancel", "0,30");
  await until(page, () => document.querySelector('[data-testid="lab-outside-count"]') !== null && !document.querySelector('[data-testid="lab-params-status"]')?.textContent?.includes("Validando"));
  check((await textOf(page, "lab-changes")).startsWith("3"), `summary of changes: «${await textOf(page, "lab-changes")}»`);
  check((await textOf(page, "lab-outside-count")).startsWith("2"), `outside the validated domain: «${await textOf(page, "lab-outside-count")}»`);
  check((await page.locator('[data-testid="param-error-population.mm"]').count()) === 0, "the error goes when the value is fixed");

  // Apply and restart, with B.
  check(await page.locator('[data-testid="lab-twin"]').isChecked(), "«compare with the base» is checked by default");
  await page.locator('[data-testid="lab-apply"]').click();
  await page.waitForSelector('[data-testid="lab-rebuild"]', { timeout: 5_000 });
  check(true, `rebuild progress: «${await textOf(page, "lab-rebuild")}»`);
  await page.waitForSelector('[data-testid="lab-rebuild"]', { state: "detached", timeout: 60_000 });
  await until(page, () => document.querySelector('[data-testid="ab-notwin"]') === null);
  check(true, "after the rebuild the session has a twin B");
  check((await textOf(page, "lab-ab")).includes("zi"), "A is labelled with its changes");

  // A shock of the perpetual, now.
  await page.locator('[data-testid="kind-perp_shock"]').click();
  await setValue(page, "shock-bp", "-5");
  await setValue(page, "shock-duration", "30");
  await page.locator('[data-testid="inject-now"]').click();
  await page.waitForSelector('[data-testid="inject-scheduled"]', { timeout: 10_000 });
  check(true, `a shock waits for its swap: «${await textOf(page, "inject-countdown")}»`);
  await page.locator('[data-testid="inject-unschedule"]').first().click();
  await until(page, () => document.querySelector('[data-testid="inject-outcome"]')?.getAttribute("role") === "alert");
  check((await textOf(page, "inject-outcome")).includes("no se retira"), `a shock being built is not withdrawn: «${await textOf(page, "inject-outcome")}»`);
  // The caveats of the session, translated: the shock in the log, and (since the respec) a stress test.
  await until(page, () => (document.querySelector('[data-testid="lab-caveats"]')?.textContent ?? "").includes("no reaccionan"), undefined, 60_000).catch(() => undefined);
  const caveats = await textOf(page, "lab-caveats");
  check(caveats.includes("no reaccionan") && caveats.includes("prueba de estrés"), `the caveats of the session are shown translated: «${caveats}»`);
  await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 1, undefined, 60_000);
  check(true, "the shock is on the timeline");

  // A withdrawal of liquidity, scheduled a few seconds ahead.
  await page.locator('[data-testid="kind-liquidity_withdrawal"]').click();
  await page.locator('[data-testid="inject-when"] button', { hasText: "Programar" }).click();
  const at = (await nowSeconds(page)) + 12;
  await setValue(page, "inject-at", clock(at));
  await page.locator('[data-testid="inject-schedule"]').click();
  await until(page, () => document.querySelectorAll('[data-testid="inject-scheduled"]').length >= 1);
  check(true, `the scheduled withdrawal waits for its instant: «${await textOf(page, "inject-countdown")}»`);
  // A second one, later, withdrawn before its instant.
  await setValue(page, "inject-at", clock(at + 60));
  await page.locator('[data-testid="inject-schedule"]').click();
  await until(page, () => document.querySelectorAll('[data-testid="inject-scheduled"]').length >= 2);
  await page.locator('[data-testid="inject-unschedule"]').last().click();
  await until(page, () => document.querySelectorAll('[data-testid="inject-scheduled"]').length === 1);
  check((await textOf(page, "inject-outcome")).startsWith("Quitada"), `what is held is withdrawn: «${await textOf(page, "inject-outcome")}»`);

  // An injection the session refuses: a shock at an instant it cannot reach.
  await page.locator('[data-testid="kind-perp_shock"]').click();
  await page.locator('[data-testid="inject-when"] button', { hasText: "Programar" }).click();
  await setValue(page, "inject-at", "00:00:10");
  await page.locator('[data-testid="inject-schedule"]').click();
  await until(page, () => document.querySelector('[data-testid="inject-outcome"]')?.getAttribute("role") === "alert" && document.querySelector('[data-testid="inject-outcome"]')?.textContent?.includes("tiempo"));
  check((await textOf(page, "inject-outcome")).includes("el primer instante posible es"), `the refusal says why, translated by its code: «${await textOf(page, "inject-outcome")}»`);

  // An own order in a session without seats: the session is rebuilt with one first.
  await page.locator('[data-testid="kind-large_order"]').click();
  await page.locator('[data-testid="inject-when"] button', { hasText: "Ahora" }).click();
  check((await page.locator('[data-testid="ticket-pure"]').count()) > 0, "the ticket says the first order rebuilds the session");
  await page.locator('[data-testid="inject-now"]').click();
  await page.waitForSelector('[data-testid="desk-seat"]', { timeout: 60_000 });
  await until(page, () => /\d,\d\dpb/.test(document.querySelector('[data-testid="impact-cost"]')?.textContent ?? ""), undefined, 30_000);
  check(true, `the cost of the order against B: «${await textOf(page, "impact-cost")}»`);
  await until(page, () => document.querySelectorAll('[data-testid="timeline-event"]').length >= 3, undefined, 20_000).catch(() => undefined);
  const shown = await page.locator('[data-testid="timeline-event"]').count();
  check(shown >= 3, `three injections on the timeline (${shown}; scheduled ${await page.locator('[data-testid="inject-scheduled"]').count()})`);
  check(!(await textOf(page, "impact-dmid")).includes("–"), `Δmid A − B: «${await textOf(page, "impact-dmid")}»`);
  check(!(await textOf(page, "ab-kpi-0")).match(/B\s*–/), `mid of A and of B: «${await textOf(page, "ab-kpi-0")}»`);

  // An own order held for a later instant: it waits, then it is applied.
  const events = await page.locator('[data-testid="timeline-event"]').count();
  await page.locator('[data-testid="inject-when"] button', { hasText: "Programar" }).click();
  await setValue(page, "inject-at", clock((await nowSeconds(page)) + 4));
  await page.locator('[data-testid="inject-schedule"]').click();
  await until(page, () => [...document.querySelectorAll('[data-testid="inject-scheduled"]')].some((row) => row.textContent?.includes("BTC")));
  check(true, "the scheduled order waits for its instant");
  await until(page, (n) => document.querySelectorAll('[data-testid="timeline-event"]').length > n && document.querySelectorAll('[data-testid="inject-scheduled"]').length === 0, events, 30_000);
  check(true, "the scheduled order is applied at its instant and leaves the list");

  // The ticket of the desk.
  await closeToasts(page);
  await page.locator('[data-testid="desk-ticket-toggle"]').click();
  await page.waitForSelector('[data-testid="order-ticket"]', { timeout: 5_000 });
  check(true, "the ticket opens in the desk");
  // A passive limit: at the touch of its side, refused here if typed across the book, resting once sent.
  const ticket = '[data-testid="order-ticket"]';
  await page.locator(`${ticket} [data-testid="order-type"] button`).nth(1).click();
  check((await page.locator(`${ticket} [data-testid="order-price-touch"]`).count()) === 1, "a passive limit starts at the touch of its side");
  const price = page.locator(`${ticket} [data-testid="order-price"]`);
  await price.click();
  await price.press("Control+A");
  await price.type("99999");
  await price.press("Enter");
  await page.locator(`${ticket} [data-testid="ticket-send"]`).click();
  const cross = await page.locator(`${ticket} .ml-lab-row__error`).first().textContent({ timeout: 5_000 }).catch(() => "");
  check(/Cruzaría el libro/.test(cross ?? ""), `a passive buy above the ask is refused before it is sent: «${cross}»`);
  await page.locator(`${ticket} [data-testid="order-price-reset"]`).click();
  // Below the bid, so that the market moving before the next boundary does not make it cross.
  await restBelowTouch(page, ticket);
  const before = await page.locator('[data-testid="desk-orders"] [role="row"]').count();
  await page.locator(`${ticket} [data-testid="ticket-send"]`).click();
  await until(page, (n) => document.querySelectorAll('[data-testid="desk-orders"] [role="row"]').length > n, before, 15_000).catch(() => undefined);
  const restingText = `${await page.locator(`${ticket} [data-testid="inject-outcome"]`).textContent().catch(() => "")} ${await page.locator(`${ticket} .ml-lab-row__error`).allTextContents()}`;
  check((await page.locator('[data-testid="desk-orders"] [role="row"]').count()) > before, `a little below the touch it rests in the book as a live order: «${restingText.trim()}»`);
  check((await textOf(page, "lab-double-badge")).includes("Doble de prueba"), `the session bar marks the double: «${await textOf(page, "lab-double-badge")}»`);

  // Another horizon: a new session with the values of the list (on the double, it starts over).
  await page.locator('[data-testid="lab-section-general"] .ml-lab-section__head').click();
  await page.waitForSelector('[data-testid="lab-new-session-block"]', { timeout: 5_000 });
  await setValue(page, "lab-new-horizon", "30");
  await page.locator('[data-testid="lab-new-create"]').click();
  await until(page, () => /30 min/.test(document.querySelector('[data-testid="lab-section-general"] .ml-lab-section__sub')?.textContent ?? ""), undefined, 15_000).catch(() => undefined);
  check(/30 min/.test(await page.locator('[data-testid="lab-section-general"] .ml-lab-section__sub').textContent()), `a new session with a horizon of 30 min: «${await page.locator('[data-testid="lab-section-general"] .ml-lab-section__sub').textContent()}»`);

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
  await page.close();
}

/** The states of the screen to capture: the address and what to do before the capture. */
const STATES = [
  { name: "sin-cambios", query: { twin: 1, seats: 1, prefill: 240 }, act: async () => undefined },
  {
    name: "cambios-fuera-del-dominio",
    query: { twin: 1, seats: 1, prefill: 240 },
    act: async (page) => {
      await setValue(page, "param-value-population.zi", "200");
      await page.locator('[data-testid="lab-section-intensity"] button').first().click();
      await setValue(page, "param-value-zi.p_cancel", "0,30");
      await page.locator('[data-testid="lab-section-mm"] button').first().click();
      await setValue(page, "param-value-mm.d_ticks", "400");
      await page.waitForSelector('[data-testid="lab-outside-count"]', { timeout: 10_000 });
      // As the design shows it: the population open with the value outside the domain, the other sections closed.
      await page.locator('[data-testid="lab-section-intensity"] button').first().click();
      await page.locator('[data-testid="lab-section-mm"] button').first().click();
      await page.locator(".ml-lab-params__list").evaluate((list) => (list.scrollTop = 0));
      await page.mouse.move(700, 450);
      await page.waitForTimeout(800);
    },
  },
  {
    name: "reconstruyendo",
    query: { twin: 1, seats: 1, prefill: 240, rebuild: 5 },
    act: async (page) => {
      await setValue(page, "param-value-population.zi", "200");
      await page.waitForTimeout(800);
      await page.locator('[data-testid="lab-apply"]').click();
      await page.waitForSelector('[data-testid="lab-rebuild"]', { timeout: 5_000 });
      await page.waitForTimeout(2500);
    },
  },
  {
    name: "gemelo-tras-choque",
    query: { scenario: "shock", seats: 1, prefill: 240 },
    act: async (page) => {
      // As the design shows it: a withdrawal scheduled ahead, and the own order ready to be scheduled.
      await page.locator('[data-testid="kind-liquidity_withdrawal"]').click();
      await page.locator('[data-testid="inject-when"] button').nth(1).click();
      await setValue(page, "inject-at", clock((await nowSeconds(page)) + 120));
      await page.locator('[data-testid="inject-schedule"]').click();
      await page.waitForSelector('[data-testid="inject-scheduled"]', { timeout: 10_000 });
      await page.locator('[data-testid="kind-large_order"]').click();
      await page.mouse.move(700, 450);
      await page.waitForTimeout(1500);
    },
  },
  {
    name: "boleta",
    query: { scenario: "shock", seats: 1, prefill: 240 },
    act: async (page) => {
      await page.locator('[data-testid="desk-ticket-toggle"]').click();
      await page.waitForSelector('[data-testid="order-ticket"]', { timeout: 5_000 });
      // A passive limit resting in the book, with its bound of the queue ahead.
      await page.locator('[data-testid="order-ticket"] [data-testid="order-type"] button').nth(1).click();
      await restBelowTouch(page, '[data-testid="order-ticket"]');
      await page.locator('[data-testid="ticket-send"]').click();
      await page.waitForSelector('[data-testid="desk-orders"] [role="row"]', { timeout: 10_000 });
      await closeToasts(page);
      await page.mouse.move(700, 450);
      await page.waitForTimeout(800);
    },
  },
];

async function shots(dir, langs, sizes) {
  mkdirSync(dir, { recursive: true });
  for (const [width, height] of sizes) {
    for (const lang of langs) {
      const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] });
      try {
        for (const state of STATES) {
          const { page, errors } = await openLab(context, lang, state.query);
          await page.waitForTimeout(2500);
          await state.act(page);
          await closeToasts(page);
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
          const file = join(dir, `${state.name}-${lang}-${width}x${height}.png`);
          await page.screenshot({ path: file, timeout: 120_000 });
          const report = await auditOverflow(page, { allow: ALLOW });
          const label = `${state.name} ${lang} ${width}×${height}`;
          check(report.warnings.length === 0, `${label}: ${report.warnings.length} overflow warning(s)`);
          if (report.warnings.length > 0) console.error(formatOverflow(report, label));
          check(errors.length === 0, `${label}: no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
          console.log(file);
          await page.close();
        }
      } finally {
        await close();
      }
    }
  }
}

if (args.flow || both) {
  const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  try {
    await flow(context);
  } catch (error) {
    check(false, `flow: ${error.message}`);
  } finally {
    await close();
  }
}
if (args.shots || both) {
  const dir = resolve(String(typeof args.shots === "string" ? args.shots : "shots/h3-laboratorio"));
  const langs = String(args.langs ?? "es,en").split(",");
  const sizes = String(args.sizes ?? "1440x900,1920x1080")
    .split(",")
    .map((size) => size.split("x").map(Number));
  await shots(dir, langs, sizes);
}
console.log(failures === 0 ? "all checks passed" : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
