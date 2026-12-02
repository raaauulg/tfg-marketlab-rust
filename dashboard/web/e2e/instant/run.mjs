#!/usr/bin/env node
// End-to-end test of the window of the lanes and of the fixed instant, on the synthetic market of the page (and a
// recording, for the seek bar), against the front end served at `--url` (a `vite preview` of a build will do):
//
//   node e2e/instant/run.mjs --url http://127.0.0.1:8570/ --out <directory> [--rec <URL of a .mlrec>]
//                            [--sizes 1440x900,1920x1080] [--langs es,en] [--skip-shots]
//
//   1. paused, the visible window is dragged on the rewinder: the pixels of every lane and the clock labels of
//      the time axis must change (not only the book);
//   2. the instant is fixed with a click on the price lane, on the heat map, on the price and on the spread plots
//      and with Shift and a click on the rewinder; the ladder as painted (canvas text, `?labels=1`) must be the book
//      of the store at that instant, level by level, and not the book of now; the tape must end at the last trade
//      before the instant; the chip of the session bar and the headers must say «en hh:mm:ss,d»;
//   3. the keys: ← / → move it by 100 ms, with Shift by 1 s; Esc lets it go;
//   4. «Ir a»: a time in memory fixes the instant and brings the window to it; one outside is refused with the
//      range that is in memory; one that is not a time says so;
//   5. live: with the session playing, the instant does not move and the ladder still shows it;
//   6. with `--rec`, a recording: the seek bar marks the instant, and a seek lets it go;
//   7. screenshots of the three layouts with the instant fixed (and of «Ir a» refusing a time), in every language
//      and size, each audited for text that does not fit: every warning fails the run.
// The exit code is 0 only when every check passed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { compareLadder, paintedLadder, until } from "../live/lib.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "../overflow.mjs";

const args = parseArgs(process.argv.slice(2));
if (!args.url || !args.out) {
  console.error("usage: node e2e/instant/run.mjs --url <base url> --out <directory> [--rec <URL>] [--sizes 1440x900,1920x1080] [--langs es,en] [--skip-shots]");
  process.exit(2);
}
const out = resolve(String(args.out));
mkdirSync(out, { recursive: true });
const sizes = String(args.sizes ?? "1440x900,1920x1080")
  .split(",")
  .map((size) => size.split("x").map(Number));
const langs = String(args.langs ?? "es,en").split(",");
const LOCALES = { es: "es-ES", en: "en-US" };
const QUANTUM_NS = 100e6;

const results = [];
let failures = 0;
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  return ok;
}

const settle = (page, frames = 3) =>
  page.evaluate(
    (n) =>
      new Promise((done) => {
        let left = n;
        const next = () => (--left <= 0 ? done(undefined) : requestAnimationFrame(next));
        requestAnimationFrame(next);
      }),
    frames,
  );

function pageUrl(base, { layout, lang, extra = {} }) {
  const url = new URL(base);
  url.searchParams.set("layout", layout);
  url.searchParams.set("lang", lang);
  url.searchParams.set("labels", "1");
  url.searchParams.set("e2e", "1");
  url.searchParams.set("tour", "0");
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, String(value));
  return url.href;
}

const SYNTHETIC = { source: "synthetic", seed: 3, prefill: 300, paused: 1 };

/** Opens the page and waits for its store: with the synthetic market, for the whole prefill. */
async function openApp(context, url) {
  const page = context.pages()[0] ?? (await context.newPage());
  const problems = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  await page.goto(url, { waitUntil: "load", timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const prefill = Number(new URL(url).searchParams.get("prefill") ?? 0);
  await until(() => page.evaluate((ns) => { const span = window.__mlInstant?.state().span; return !!span && span.toNs >= ns; }, prefill * 1e9), 120_000, "the store to fill");
  await settle(page);
  return { page, problems };
}

const state = (page) => page.evaluate(() => window.__mlInstant.state());
const expected = (page, at) => page.evaluate((t) => window.__mlInstant.expected(40, t ?? undefined), at ?? null);

async function rectOf(page, selector) {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`nothing at ${selector}`);
  return box;
}

/** The plot of every lane (the canvas part, right of the labels), in CSS pixels of the viewport. */
async function laneRects(page) {
  const plots = await rectOf(page, '[data-testid="panel-timeline"] .ml-timeline__plots');
  const lanes = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="panel-timeline"] [data-testid^="lane-"]')].map((element) => {
      const box = element.getBoundingClientRect();
      return { id: element.dataset.testid, y: box.y, height: box.height };
    }),
  );
  return lanes.filter((lane) => lane.height >= 8).map((lane) => ({ id: lane.id, x: plots.x + 1, y: lane.y + 1, width: plots.width - 2, height: lane.height - 2 }));
}

/** A screenshot of the viewport, as base64 PNG (a loaded machine paints slowly: generous timeout). */
async function viewportShot(page) {
  return (await page.screenshot({ timeout: 180_000 })).toString("base64");
}

/** Share of the pixels of each rectangle that differ between two screenshots (decoded in the page). */
const changedShare = (page, a, b, rects) =>
  page.evaluate(
    async ({ a, b, rects }) => {
      const decode = async (data) => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0);
        return ctx;
      };
      const [ca, cb] = [await decode(a), await decode(b)];
      return rects.map((rect) => {
        const box = [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)];
        const pa = ca.getImageData(...box).data;
        const pb = cb.getImageData(...box).data;
        let changed = 0;
        for (let i = 0; i < pa.length; i += 4) if (pa[i] !== pb[i] || pa[i + 1] !== pb[i + 1] || pa[i + 2] !== pb[i + 2]) changed++;
        return { id: rect.id, share: changed / (pa.length / 4) };
      });
    },
    { a, b, rects },
  );

/** The clock labels of the time axis of the lanes, as painted. */
const axisClocks = (page) =>
  page.evaluate(() =>
    (window.__mlCanvasLabels?.() ?? [])
      .filter((label) => label.panel === "panel-timeline" && label.source === "timeline" && /^\d{2}:\d{2}:\d{2}$/.test(label.text))
      .map((label) => label.text),
  );

/** Session time (ns) under the x coordinate `x` of the lanes, read from two clock labels of the time axis. */
async function nsUnderAxis(page, x) {
  const labels = await page.evaluate(() =>
    (window.__mlCanvasLabels?.() ?? [])
      .filter((label) => label.panel === "panel-timeline" && label.source === "timeline" && /^\d{2}:\d{2}:\d{2}$/.test(label.text))
      .map((label) => ({ centre: label.left + label.width / 2, text: label.text })),
  );
  if (labels.length < 2) return NaN;
  const [a, b] = [labels[0], labels[labels.length - 1]];
  const [sa, sb] = [clockSeconds(a.text), clockSeconds(b.text)];
  return (sa + ((x - a.centre) / (b.centre - a.centre)) * (sb - sa)) * 1e9;
}

/** Seconds of a clock as the tape writes it: hh:mm:ss,cc or mm:ss,cc (either decimal mark). */
function clockSeconds(text) {
  const parts = String(text).replace(",", ".").split(":").map(Number);
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function parseNumber(text, lang) {
  let t = String(text).replace(/[\s  ]/g, "").replace(/−/g, "-");
  t = lang.startsWith("es") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

/** The rows of the tape as painted, top first: time and price. */
async function paintedTape(page, lang) {
  const labels = await page.evaluate(() => (window.__mlCanvasLabels?.() ?? []).filter((label) => label.panel === "panel-tape" && label.source === "tape"));
  const rows = new Map();
  for (const label of labels) {
    const key = Math.round(label.top);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(label);
  }
  const out = [];
  for (const [top, items] of [...rows].sort((a, b) => a[0] - b[0])) {
    const sorted = items.sort((a, b) => a.left - b.left);
    const time = sorted.find((label) => /^(\d{2}:)?\d{2}:\d{2}[.,]\d{2}$/.test(label.text));
    if (!time) continue;
    const price = sorted.find((label) => label.left > time.left + time.width && Number.isFinite(parseNumber(label.text, lang)));
    out.push({ top, seconds: clockSeconds(time.text), text: time.text, price: price ? parseNumber(price.text, lang) : NaN });
  }
  return out;
}

/** The ladder and the tape as painted against the store at the instant; also that they are not the present. */
async function checkPanelsAt(page, lang, what) {
  await settle(page, 4);
  const st = await state(page);
  const want = await expected(page);
  if (!check(`${what}: the store has the instant`, want?.kind === "at", JSON.stringify({ tNs: st.tNs, kind: want?.kind }))) return;
  const painted = await paintedLadder(page);
  painted.feed = want.feed;
  painted.q = want.q;
  const ladderDiff = compareLadder(painted, { q: want.q, bids: want.bids, asks: want.asks });
  check(`${what}: the ladder is the book at ${st.tNs / 1e9} s`, ladderDiff === null, ladderDiff ?? `${painted.rows.length} rows`);
  const now = await expected(page, st.timeNs);
  const differs = JSON.stringify(now.bids.slice(0, 10)) !== JSON.stringify(want.bids.slice(0, 10)) || JSON.stringify(now.asks.slice(0, 10)) !== JSON.stringify(want.asks.slice(0, 10));
  if (differs) {
    const nowDiff = compareLadder({ ...painted, q: now.q }, { q: now.q, bids: now.bids, asks: now.asks });
    check(`${what}: the ladder is not the book of now`, nowDiff !== null, nowDiff ?? "it matches the present");
  }
  const tape = await paintedTape(page, lang);
  const newest = want.trades[0];
  const top = tape[0];
  const tick = want.feed.tick;
  check(
    `${what}: the tape ends at the last trade before the instant`,
    !!top && !!newest && Math.abs(top.seconds - newest.ts / 1e9) <= 0.011 && Math.abs(top.price - (want.feed.base + newest.price) * tick) < tick / 2,
    top && newest ? `painted ${top.text} ${top.price}, store ${(newest.ts / 1e9).toFixed(3)} s ${((want.feed.base + newest.price) * tick).toFixed(2)}` : `${tape.length} rows painted`,
  );
  check(`${what}: no trade at or after the instant on the tape`, tape.every((row) => row.seconds < st.tNs / 1e9 + 1e-9), tape.length ? `latest ${tape[0].text}` : "");
  const chip = await page.locator('[data-testid="instant-chip-text"]').textContent().catch(() => null);
  const header = await page.locator('[data-testid="panel-ladder"] [data-testid="panel-instant"]').first().textContent().catch(() => null);
  const clock = (ns) => {
    const s = ns / 1e9;
    const hh = String(Math.floor(s / 3600)).padStart(2, "0");
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
    const ss = String(Math.floor(s % 60)).padStart(2, "0");
    const tenth = Math.round((s * 10) % 10) % 10;
    return `${hh}:${mm}:${ss}${lang === "es" ? "," : "."}${tenth}`;
  };
  check(`${what}: the chip and the ladder say ${clock(st.tNs)}`, !!chip?.includes(clock(st.tNs)) && !!header?.includes(clock(st.tNs)), `chip «${chip}», ladder «${header}»`);
}

async function closeToast(page) {
  const close = page.locator('[data-testid="toast-close"]');
  if (await close.count()) await close.first().click();
}

/** 1–5 on the layout «Línea de tiempo». */
async function flows(base) {
  const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  try {
    const { page, problems } = await openApp(context, pageUrl(base, { layout: "linea-de-tiempo", lang: "es", extra: SYNTHETIC }));
    await closeToast(page);
    await settle(page);

    // 1. Drag the window.
    const rects = await laneRects(page);
    const before = await viewportShot(page);
    const clocksBefore = await axisClocks(page);
    const rewinder = await rectOf(page, '[data-testid="panel-rewinder"] canvas');
    const y = rewinder.y + rewinder.height * 0.6;
    const x0 = rewinder.x + rewinder.width - 40;
    await page.mouse.move(x0, y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step++) await page.mouse.move(x0 - step * 40, y);
    await page.mouse.up();
    await settle(page, 4);
    const dragged = await state(page);
    check("drag: the window left the present", dragged.headNs !== null && dragged.headNs < dragged.timeNs - 30e9, `head ${dragged.headNs === null ? "live" : (dragged.headNs / 1e9).toFixed(1)} s of ${(dragged.timeNs / 1e9).toFixed(1)} s`);
    const after = await viewportShot(page);
    const shares = await changedShare(page, before, after, rects);
    // Every lane repainted for the new window: some lanes (a study that stays flat, the events) change in a small
    // share of their pixels, but none stays as it was (before the fix, all but the book kept every pixel).
    const still = shares.filter((lane) => lane.share < 0.001);
    check(
      `drag: the pixels of every lane changed (${shares.length} lanes)`,
      shares.length >= 5 && still.length === 0,
      shares.map((lane) => `${lane.id.replace("lane-", "")} ${(100 * lane.share).toFixed(1)} %`).join(", "),
    );
    const clocksAfter = await axisClocks(page);
    check("drag: the clock labels of the time axis changed", clocksBefore.length > 0 && clocksAfter.length > 0 && clocksBefore.join() !== clocksAfter.join(), `${clocksBefore.join(" ")} → ${clocksAfter.join(" ")}`);

    // 2. Click on the price lane: the instant is fixed under the pointer.
    const plots = await rectOf(page, '[data-testid="panel-timeline"] .ml-timeline__plots');
    const priceLane = await rectOf(page, '[data-testid="lane-price"]');
    const view = await state(page);
    const clickX = plots.x + plots.width * 0.5;
    const guess = await nsUnderAxis(page, clickX);
    await page.mouse.click(clickX, priceLane.y + priceLane.height / 2);
    await settle(page);
    let st = await state(page);
    check("click on a lane fixes the instant under the pointer", st.tNs !== null && Math.abs(st.tNs - guess) <= 0.005 * view.windowS * 1e9, `${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s, the axis says ${(guess / 1e9).toFixed(1)} s`);
    await checkPanelsAt(page, "es", "click on the price lane");
    const lanesHead = await page.locator('[data-testid="lanes-value-head"]').textContent();
    check("the column of values of the lanes says the instant", /^en \d{2}:\d{2},\d$/.test(lanesHead ?? ""), `«${lanesHead}»`);

    // 3. The keys.
    const t0 = st.tNs;
    await page.keyboard.press("ArrowLeft");
    st = await state(page);
    check("← moves the instant back 100 ms", st.tNs === t0 - QUANTUM_NS, `${(st.tNs / 1e9).toFixed(1)} s`);
    await page.keyboard.press("Shift+ArrowRight");
    st = await state(page);
    check("Shift+→ moves it forward 1 s", st.tNs === t0 - QUANTUM_NS + 1e9, `${(st.tNs / 1e9).toFixed(1)} s`);
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("ArrowRight");
    st = await state(page);
    check("Shift+← and → bring it back", st.tNs === t0, `${(st.tNs / 1e9).toFixed(1)} s`);
    await checkPanelsAt(page, "es", "after the keys");
    await page.keyboard.press("Escape");
    st = await state(page);
    check("Esc lets the instant go", st.tNs === null && (await page.locator('[data-testid="instant-chip"]').count()) === 0);
    const liveHead = await page.locator('[data-testid="panel-ladder"] [data-testid="panel-instant"]').count();
    check("without an instant the panels show no «en …» chip", liveHead === 0);

    // Shift and a click on the rewinder.
    await page.keyboard.down("Shift");
    await page.mouse.click(rewinder.x + rewinder.width * 0.45, y);
    await page.keyboard.up("Shift");
    st = await state(page);
    const inWindow = st.tNs !== null && st.headNs !== null && st.tNs <= st.headNs && st.tNs >= st.headNs - st.windowS * 1e9;
    check("Shift+click on the rewinder fixes the instant and keeps it in the window", inWindow, `${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s`);
    await checkPanelsAt(page, "es", "Shift+click on the rewinder");

    // 4. «Ir a».
    const input = page.locator('[data-testid="rewinder-goto-input"]');
    await input.fill("00:01:30,4");
    await input.press("Enter");
    st = await state(page);
    check("«Ir a» 00:01:30,4 fixes the instant", st.tNs === 90.4e9, `${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s`);
    check("«Ir a» brings the window to it", st.headNs !== null && st.tNs <= st.headNs && st.tNs >= st.headNs - st.windowS * 1e9, `window ${((st.headNs - st.windowS * 1e9) / 1e9).toFixed(1)}–${(st.headNs / 1e9).toFixed(1)} s`);
    await page.evaluate(() => document.activeElement?.blur?.());
    await checkPanelsAt(page, "es", "«Ir a»");
    await input.fill("00:09:00");
    await input.press("Enter");
    const shownMessage = async () => {
      const locator = page.locator('[data-testid="rewinder-goto-message"]');
      return (await locator.count()) && (await locator.isVisible()) ? await locator.textContent() : null;
    };
    let message = await shownMessage();
    st = await state(page);
    check("«Ir a» outside memory is refused, in view, with the range there is", st.tNs === 90.4e9 && /00:00:00,1/.test(message ?? "") && /00:05:00,0/.test(message ?? ""), `«${message}»`);
    await input.fill("ayer");
    await input.press("Enter");
    message = await shownMessage();
    check("«Ir a» says when it is not a time", st.tNs === 90.4e9 && /ayer/.test(message ?? ""), `«${message}»`);
    await input.fill("");
    await page.evaluate(() => document.activeElement?.blur?.());

    // 5. Live: the instant does not move, and the panels keep showing it.
    await page.keyboard.press("Space");
    await page.waitForTimeout(2500);
    st = await state(page);
    check("live: the session runs on and the instant stays", st.status === "playing" && st.timeNs > 302e9 && st.tNs === 90.4e9, `${st.status}, now ${(st.timeNs / 1e9).toFixed(1)} s, instant ${(st.tNs / 1e9).toFixed(1)} s`);
    await checkPanelsAt(page, "es", "live");
    await page.keyboard.press("Space");

    // Click on the heat lane too.
    const heat = await rectOf(page, '[data-testid="lane-book"]');
    await page.mouse.click(plots.x + plots.width * 0.3, heat.y + heat.height * 0.8);
    const afterHeat = await state(page);
    check("click on the heat lane fixes the instant", afterHeat.tNs !== null && afterHeat.tNs !== 90.4e9, `${(afterHeat.tNs / 1e9).toFixed(1)} s`);
    check("no page errors on «Línea de tiempo»", problems.length === 0, problems.join(" | "));
  } finally {
    await close();
  }
}

/** A click on the heat map, the price and the spread of «Terminal denso» fixes the instant. */
async function denseClicks(base) {
  const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  try {
    const { page, problems } = await openApp(context, pageUrl(base, { layout: "terminal-denso", lang: "es", extra: SYNTHETIC }));
    await closeToast(page);
    let last = null;
    for (const [panel, selector] of [
      ["heat map", '[data-testid="panel-heatmap"] canvas'],
      ["price", '[data-testid="panel-price"] .u-over'],
      ["spread", '[data-testid="panel-spread"] .u-over'],
    ]) {
      const box = await rectOf(page, selector);
      await page.mouse.click(box.x + box.width * (panel === "price" ? 0.4 : 0.6), box.y + box.height * 0.5);
      await settle(page);
      const st = await state(page);
      check(`click on the ${panel} fixes the instant`, st.tNs !== null && st.tNs !== last && st.tNs < st.timeNs, `${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s`);
      last = st.tNs;
      await checkPanelsAt(page, "es", `click on the ${panel}`);
    }
    // Every panel that follows the instant says so in view: in its header, or in a corner of its body when the
    // header is too narrow to keep the chip.
    const unsaid = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid^="panel-"]')]
        .filter((panel) => panel.querySelector('[data-testid="panel-instant"], [data-testid="panel-instant-corner"]'))
        .filter((panel) => ![...panel.querySelectorAll('[data-testid="panel-instant"], [data-testid="panel-instant-corner"]')].some((chip) => chip.getBoundingClientRect().width > 0))
        .map((panel) => panel.dataset.testid),
    );
    const said = await page.evaluate(() => document.querySelectorAll('[data-testid="panel-instant"]').length);
    // Ladder, depth curve and tape; the studies strip says it in its note.
    const note = await page.locator('[data-testid="strip-note"]').first().textContent().catch(() => null);
    check("every panel at the instant says so in view (header or corner)", said >= 3 && unsaid.length === 0 && /^en \d/.test(note ?? ""), `${said} panels; silent: ${unsaid.join(", ") || "none"}; strip «${note}»`);
    check("no page errors on «Terminal denso»", problems.length === 0, problems.join(" | "));
  } finally {
    await close();
  }
}

/** 6. A recording: the seek bar marks the instant, and a seek lets it go. */
async function recording(base, rec) {
  const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: "es-ES" });
  try {
    // A recording opened paused waits at its start: it plays at 2x up to 12 s, and is paused there.
    const { page, problems } = await openApp(context, pageUrl(base, { layout: "linea-de-tiempo", lang: "es", extra: { source: "recording", rec, speed: 2 } }));
    await until(async () => (await state(page)).timeNs >= 12e9, 60_000, "the recording to reach 12 s");
    await page.keyboard.press("Space");
    await until(async () => (await state(page)).status === "paused", 10_000, "the pause");
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("Shift+ArrowLeft");
    let st = await state(page);
    check("recording: the keys fix an instant 2 s back", st.tNs !== null && Math.abs(st.tNs - (st.timeNs - 2e9)) < 1, `${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s of ${(st.timeNs / 1e9).toFixed(1)} s`);
    await checkPanelsAt(page, "es", "recording");
    await page.waitForTimeout(400);
    const mark = await page.evaluate(() => {
      const seek = document.querySelector('[data-testid="transport-seek"]');
      return seek ? { marked: seek.hasAttribute("data-instant"), at: seek.style.getPropertyValue("--instant-at"), min: Number(seek.min), max: Number(seek.max), value: Number(seek.value) } : null;
    });
    const share = mark ? (st.tNs / 1e9 - mark.min) / (mark.max - mark.min) : NaN;
    check("recording: the seek bar marks the instant", !!mark?.marked && Math.abs(parseFloat(mark.at) - share * 100) < 0.5, JSON.stringify(mark));
    await page.evaluate(() => {
      const seek = document.querySelector('[data-testid="transport-seek"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(seek, String(Number(seek.min) + 5));
      seek.dispatchEvent(new Event("input", { bubbles: true }));
      seek.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(async () => (await state(page)).tNs === null, 10_000, "the seek to let the instant go").catch(() => null);
    st = await state(page);
    check("recording: a seek lets the instant go", st.tNs === null, `${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s`);
    check("no page errors with a recording", problems.length === 0, problems.join(" | "));
  } finally {
    await close();
  }
}

/** 7. Screenshots with the instant fixed, audited for text that does not fit. */
async function shots(base) {
  for (const lang of langs) {
    for (const [width, height] of sizes) {
      for (const layout of ["terminal-denso", "libro-protagonista", "linea-de-tiempo"]) {
        for (const variant of layout === "linea-de-tiempo" ? ["instante", "ir-a-fuera"] : ["instante"]) {
          const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
          try {
            const { page, problems } = await openApp(context, pageUrl(base, { layout, lang, extra: SYNTHETIC }));
            // The instant 40,1 s back, with the keys.
            for (let i = 0; i < 40; i++) await page.keyboard.press("Shift+ArrowLeft");
            await page.keyboard.press("ArrowLeft");
            if (variant === "ir-a-fuera") {
              const input = page.locator('[data-testid="rewinder-goto-input"]');
              await input.fill("01:00:00");
              await input.press("Enter");
            }
            await settle(page, 6);
            const st = await state(page);
            const file = `${variant}-${layout}-${lang}-${width}x${height}`;
            await page.screenshot({ path: join(out, `${file}.png`), timeout: 180_000 });
            const report = await auditOverflow(page, { allow: ALLOW });
            const warnings = report.warnings;
            if (warnings.length) writeFileSync(join(out, `${file}.overflow.txt`), formatOverflow(report, file));
            check(`shot ${file}: instant fixed, 0 overflow warnings, no errors`, st.tNs !== null && Math.abs(st.tNs - (st.timeNs - 40.1e9)) < 1 && warnings.length === 0 && problems.length === 0, [`instant ${st.tNs === null ? "none" : (st.tNs / 1e9).toFixed(1)} s of ${(st.timeNs / 1e9).toFixed(1)} s`, warnings.length ? formatOverflow(report, file).split("\n").slice(0, 6).join(" | ") : "", problems.join(" | ")].filter(Boolean).join(" ; "));
          } finally {
            await close();
          }
        }
      }
    }
  }
}

const started = Date.now();
try {
  await flows(String(args.url));
  await denseClicks(String(args.url));
  if (args.rec) await recording(String(args.url), String(args.rec));
  if (!args["skip-shots"]) await shots(String(args.url));
} catch (error) {
  check("the run completed", false, error.stack ?? String(error));
}
writeFileSync(join(out, "report.json"), JSON.stringify({ seconds: (Date.now() - started) / 1000, failures, results }, null, 2));
console.log(`\n${results.length - failures}/${results.length} checks passed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failures === 0 ? 0 : 1);
