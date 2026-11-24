#!/usr/bin/env node
// End-to-end test of «Real frente a simulado» against the real server (`marketlab-dash serve`), and the
// screenshots of its states.
//
//   node e2e/compare/real.mjs [--shots [<dir>]] [--no-gap | --only-gap] [--bin <marketlab-dash>] [--dist <built front end>]
//                             [--port 8580] [--langs es,en] [--sizes 1440x900,1920x1080] [--keep] [--log]
//
// The flow: the guard refuses a sealed window (on `POST /api/real` and on a comparison session); the screen
// opens the comparison of the default window and span (warm-up with its progress, then both columns); with the
// session paused, both stores are at the same quantum (one clock) and the touch of each ladder is the `l1` of
// the last frame; a jump back and one forward keep both columns on the same quantum and the ladders on `l1`;
// the measures of the span have values for both columns; another seed opens another session; the reference
// seed again comes from the cache; an invented sealed window in the address ends in a clear refusal; and the
// span of `referencia-26sep` that holds the stretch without a valid book of the real tape (5982.5–6594.8 s) is
// shaded and left out of the measures of both columns (`--no-gap` skips it: its first warm-up simulates 6000 s).
//
// --shots  per language and size, the states: inicio, calentando, activa, tabla, otra-semilla, sin-libro,
//          rechazo; each audited for text that does not fit (overflow.mjs). Into `shots/h4-comparacion/` of the dashboard's home.
//
// The front end must be built first (`npx vite build --outDir <dist>`, `tmp/dist-compare` by default). The
// server runs with its sessions, library and cache of tracks in a scratch directory removed at the end
// (`--keep` leaves it, to run again from the cache). Run it through the CPU semaphore: the warm-ups are heavy.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { DASH_HOME, openPage } from "../live/lib.mjs";
import { ALLOW, auditOverflow, formatOverflow } from "../overflow.mjs";
import { api, DEFAULTS, scratch, snapshot, startCompareServer } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? DEFAULTS.port);
const bin = String(args.bin ?? DEFAULTS.bin);
const dist = resolve(String(args.dist ?? DEFAULTS.dist));
const shotsDir = args.shots ? resolve(typeof args.shots === "string" ? args.shots : join(DASH_HOME, "shots", "h4-comparacion")) : null;
const langs = String(args.langs ?? "es,en").split(",");
const sizes = String(args.sizes ?? "1440x900,1920x1080")
  .split(",")
  .map((size) => size.split("x").map(Number));
const WARM_MS = 900_000;
const SEALED = "20261110T12Z";
const GAP = {
  preset: "referencia-26sep",
  from: 6000,
  to: 6900,
  jumpTo: 6570,
  invalidS: 594.8,
};

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(page, predicate, arg, timeout = 30_000) {
  await page.waitForFunction(predicate, arg, { timeout, polling: 200 });
}

async function closeToasts(page) {
  for (let i = 0; i < 5 && (await page.locator('[data-testid="toast-close"]').count()) > 0; i++) {
    await page
      .locator('[data-testid="toast-close"]')
      .first()
      .click()
      .catch(() => undefined);
    await page.waitForTimeout(100);
  }
}

/**
 * The page under test. One page only: the screenshots of every language and size are taken from it, switching
 * the language with the buttons of the top bar and the size of the viewport (several live pages in one headless
 * browser share one renderer thread and starve each other).
 */
async function openScreen(context, origin, query) {
  const opened = await openPage(context, `${origin}/?e2e=1&labels=1&lang=es${query}#real-simulado`);
  lastPage = opened.page;
  await opened.page.evaluate(() => document.fonts.ready.then(() => undefined));
  return opened;
}

async function setLang(page, lang) {
  await page.locator('[data-testid="language"] button', { hasText: lang.toUpperCase() }).click();
  await page.waitForTimeout(300);
}

async function shoot(page, state) {
  if (!shotsDir) return;
  for (const lang of langs) {
    await setLang(page, lang);
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await closeToasts(page);
      await page.mouse.move(2, 2);
      await page.waitForTimeout(1200);
      const file = join(shotsDir, `${state}-${lang}-${width}x${height}.png`);
      await page.screenshot({ path: file, timeout: 90_000 });
      const report = await auditOverflow(page, { allow: ALLOW });
      console.log(formatOverflow(report, `${state} ${lang} ${width}x${height}`));
      check(report.warnings.length === 0, `${state} ${lang} ${width}x${height}: no text overflows`);
    }
  }
  await setLang(page, "es");
  await page.setViewportSize({ width: sizes[0][0], height: sizes[0][1] });
}

async function compareSessionId(origin) {
  const listed = await api(origin, "GET", "/api/sessions");
  const sessions = Array.isArray(listed.body) ? listed.body : (listed.body?.sessions ?? []);
  return sessions.filter((session) => session.compare).map((session) => session.id);
}

/** Opens the comparison chosen on the page and waits for both columns; returns the wall seconds it took. */
async function openComparison(page, { onWarming } = {}) {
  const started = Date.now();
  await page.bringToFront();
  await page.locator('[data-testid="compare-open"]').click();
  let warmed = false;
  let closed = false;
  for (;;) {
    if ((await page.locator('[data-testid="compare-main"]').count()) > 0) break;
    const failure = page.locator('[data-testid="compare-failure"]');
    if ((await failure.count()) > 0) {
      // The server takes one live session: the screen offers to close the one that is there.
      if ((await failure.getAttribute("data-kind")) === "busy" && !closed) {
        closed = true;
        check(true, `the server is busy and the screen says so («${((await failure.textContent()) ?? "").slice(0, 90)}…»)`);
        await page.locator('[data-testid="compare-close-others"]').click();
        await page.waitForTimeout(500);
        continue;
      }
      throw new Error(`the comparison failed: ${await failure.textContent()}`);
    }
    if (!warmed && (await page.locator('[data-testid="compare-warming"]').count()) > 0) {
      warmed = true;
      if (onWarming) await onWarming();
    }
    if (Date.now() - started > WARM_MS) throw new Error("the comparison did not start in time");
    await page.waitForTimeout(250);
  }
  return { seconds: (Date.now() - started) / 1000, warmed, closed };
}

async function pause(page) {
  await page.bringToFront();
  await page.locator('[data-testid="transport-pause"]').click();
  await waitFor(page, () => window.__mlLive?.source?.status === "paused", undefined, 10_000);
  await page.waitForTimeout(1200);
}

/** The ladders of both columns against the `l1` of the last frame, and the two stores on the same quantum. */
async function checkClockAndLadders(page, label) {
  const shot = await snapshot(page);
  check(
    shot.real && shot.sim && shot.real.nextQ === shot.sim.nextQ && shot.real.nextQ > 0,
    `${label}: one clock for both columns (real ${shot.real?.nextQ}, simulated ${shot.sim?.nextQ})`,
  );
  for (const kind of ["real", "sim"]) {
    const ladder = shot.ladder[kind];
    const store = shot[kind];
    const same =
      ladder?.bid &&
      ladder?.ask &&
      ladder.bid.ticks === store.bid &&
      ladder.ask.ticks === store.ask &&
      ladder.bid.lots === store.bidQty &&
      ladder.ask.lots === store.askQty;
    check(
      Boolean(same),
      `${label}: the touch of the ${kind} ladder is the l1 of the frame (${JSON.stringify(ladder)} against ${store.bid}/${store.ask} ${store.bidQty}/${store.askQty})`,
    );
  }
  return shot;
}

async function jump(page, testId, label) {
  await page.bringToFront();
  const before = await snapshot(page);
  await page.locator(`[data-testid="${testId}"]`).click();
  await waitFor(
    page,
    (jumps) => (window.__mlLive?.source?.jumps ?? 0) > jumps && window.__mlCompare?.real?.nextQ > 0 && window.__mlCompare?.sim?.nextQ > 0,
    before.jumps,
    30_000,
  );
  await page.waitForTimeout(1500);
  const after = await checkClockAndLadders(page, label);
  return { before, after };
}

async function chooseOption(page, testId, text) {
  await page.bringToFront();
  await page.locator(`[data-testid="${testId}"]`).click();
  await page.locator('[role="option"]', { hasText: text }).first().click();
}

const workspace = scratch("compare-e2e");
/** The page last opened, for the report of a failure. */
let lastPage = null;
let server = null;
let browser = null;
try {
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  server = await startCompareServer({
    bin,
    dist,
    port,
    dir: workspace.dir,
    log: Boolean(args.log),
  });
  console.log(`server ${server.origin}, scratch ${workspace.dir}`);

  // --- the guard, through the API ---------------------------------------------------------------------------
  const meta = await api(server.origin, "GET", "/api/meta");
  const windows = (meta.body?.presets ?? []).filter((preset) => preset.compare?.available);
  check(windows.length >= 8, `the server offers ${windows.length} windows with a real tape`);
  const sealedTape = await api(server.origin, "POST", "/api/real", {
    window: SEALED,
    from_s: 0,
    to_s: 60,
  });
  check(
    sealedTape.status === 400 && sealedTape.body?.code === "sealed" && sealedTape.body?.data?.window === SEALED,
    `POST /api/real of a sealed window is refused as sealed (${sealedTape.status} ${sealedTape.body?.code}: ${sealedTape.body?.error})`,
  );
  const sealedSession = await api(server.origin, "POST", "/api/sessions", {
    preset: `ventana-${SEALED}`,
    compare: true,
  });
  check(
    sealedSession.status === 400 && sealedSession.body?.code === "sealed",
    `the server refuses a comparison of a sealed window as sealed (${sealedSession.status} ${sealedSession.body?.code}: ${sealedSession.body?.error})`,
  );
  for (const [what, request] of [
    ["a token that is not a window of the study", { preset: "ventana-20260921T13Z", compare: true }],
    ["a window of the study that no preset offers", { preset: "ventana-20261001T00Z", compare: true }],
  ]) {
    const refused = await api(server.origin, "POST", "/api/sessions", request);
    check(refused.status === 400 && refused.body?.code === "unknown_window", `${what} is refused as unknown (${refused.status} ${refused.body?.code}: ${refused.body?.error})`);
  }

  browser = await launchBrowser({
    viewport: { width: sizes[0][0], height: sizes[0][1] },
  });
  const { context } = browser;
  const errors = [];
  let opened = await openScreen(context, server.origin, "");
  let page = opened.page;
  errors.push(opened.errors);

  // --- start, warm-up and the two columns ---------------------------------------------------------------------
  if (!args["only-gap"]) {
    await page.waitForSelector('[data-testid="compare-start"]', {
      timeout: 30_000,
    });
    const startText = (await page.locator('[data-testid="compare-start"]').textContent()) ?? "";
    check(!/synthetic|live|recording/.test(startText), `the start card names the source in Spanish («${startText.slice(-70)}»)`);
    await shoot(page, "inicio");
    const first = await openComparison(page, {
      onWarming: async () => {
        await sleep(6000);
        // The bar and the card tell the same progress of the warm-up.
        const [card, bar] = await page.evaluate(() => [
          document.querySelector('[data-testid="compare-warming"]')?.getAttribute("data-progress"),
          document.querySelector('[data-testid="progress"]')?.textContent ?? "",
        ]);
        const progress = Number(card);
        check(progress > 0 && progress < 1, `the warm-up shows its progress (${(progress * 100).toFixed(0)} %)`);
        const barPct = Number((/(\d+)\s*%/.exec(bar) ?? [])[1]);
        check(Math.abs(barPct - Math.floor(progress * 100)) <= 2, `the bar tells the progress of the card («${bar}» against ${(progress * 100).toFixed(0)} %)`);
        await shoot(page, "calentando");
      },
    });
    check(first.warmed, `the first comparison warms up (${first.seconds.toFixed(1)} s until both columns show)`);
    for (const kind of ["real", "sim"]) check((await page.locator(`[data-testid="compare-column-${kind}"]`).count()) === 1, `the ${kind} column is on screen`);
    await sleep(20_000);
    await pause(page);
    const paused = await checkClockAndLadders(page, "paused");
    for (const id of ["spread1", "touchQueue", "depth1", "depth5", "depth10", "imb1", "tradeSize", "signAcf", "beta1", "otr"]) {
      const m = paused.measures[id];
      check(m && Number.isFinite(m.real) && Number.isFinite(m.sim), `measure ${id}: real ${m?.real}, simulated ${m?.sim}`);
    }
    // The session is labelled in the language of the page, from its window, span and seed.
    for (const [lang, want, never] of [
      ["es", /real frente a simulado.*semilla \d+/, /real vs sim|seed/],
      ["en", /real vs simulated.*seed \d+/, /semilla|frente/],
    ]) {
      await setLang(page, lang);
      const label = (await page.locator('[data-testid="source-picker"]').textContent()) ?? "";
      check(want.test(label) && !never.test(label), `the session bar labels the comparison in ${lang} («${label}»)`);
    }
    await setLang(page, "es");
    await shoot(page, "activa");

    const back = await jump(page, "compare-jump-back", "after a jump back");
    check(back.after.real.nextQ < back.before.real.nextQ, `the jump back goes back (${back.before.real.nextQ} → ${back.after.real.nextQ})`);
    check(back.after.status === "paused", "a paused session stays paused after a jump");
    const forward = await jump(page, "compare-jump-forward", "after a jump forward");
    check(forward.after.real.nextQ > forward.before.real.nextQ, `the jump forward goes forward (${forward.before.real.nextQ} → ${forward.after.real.nextQ})`);

    await page.bringToFront();
    await page.locator('[data-testid="transport-play"]').click();
    await sleep(10_000);
    await pause(page);
    await page.locator('[data-testid="compare-table-toggle"]').click();
    await sleep(1000);
    check((await page.locator('[data-testid="compare-table"] tbody tr').count()) === 12, "the table of the measures has its 12 rows");
    await shoot(page, "tabla");
    await page.locator('[data-testid="compare-table-toggle"]').click();

    // --- another seed, and the reference one again from the cache ----------------------------------------------
    const seeds = windows.find((w) => w.default)?.seeds ?? [];
    const other = seeds.find((s) => s.role !== "reference")?.seed;
    const reference = seeds.find((s) => s.role === "reference")?.seed;
    if (other !== undefined) {
      const started = Date.now();
      await chooseOption(page, "compare-seed-select", String(other));
      await waitFor(page, (seed) => window.__mlCompare?.hello?.session?.spec?.seed === seed, other, 60_000);
      await page.waitForSelector('[data-testid="compare-main"]', {
        timeout: WARM_MS,
      });
      console.log(`     another seed: ${((Date.now() - started) / 1000).toFixed(1)} s until both columns show`);
      await sleep(20_000);
      const shot = await snapshot(page);
      check(shot.seed === other, `the session runs the other seed (${shot.seed})`);
      const sub = (await page.locator('[data-testid="compare-column-sim"] .ml-compare-col__sub').textContent()) ?? "";
      check(sub.includes(String(other)), `the simulated column names its seed («${sub}»)`);
      await pause(page);
      await shoot(page, "otra-semilla");
      const again = Date.now();
      await chooseOption(page, "compare-seed-select", String(reference));
      await waitFor(page, (seed) => window.__mlCompare?.hello?.session?.spec?.seed === seed, reference, 60_000);
      await page.waitForSelector('[data-testid="compare-main"]', {
        timeout: 60_000,
      });
      const cachedS = (Date.now() - again) / 1000;
      check(cachedS < 15, `the reference seed again comes from the cache (${cachedS.toFixed(1)} s)`);
      const state = (await page.locator('[data-testid="compare-window"]').textContent()) ?? "";
      check(/caché|cache/.test(state), `the bar says it came from the cache («${state}»)`);
    }

    // --- an invented sealed window in the address --------------------------------------------------------------
    await page.close();
    opened = await openScreen(context, server.origin, `&cmpwin=ventana-${SEALED}`);
    page = opened.page;
    errors.push(opened.errors);
    await page.waitForSelector('[data-testid="compare-start"]', {
      timeout: 30_000,
    });
    await page.locator('[data-testid="compare-open"]').click();
    await page.waitForSelector('[data-testid="compare-failure"]', { timeout: 30_000 });
    const refusal = page.locator('[data-testid="compare-failure"]');
    // The comparison of the previous page is still open on the server, which takes one live session: it says so
    // before it looks at the window, and the screen offers to close it.
    const busy = (await refusal.getAttribute("data-kind")) === "busy";
    check(busy, "a full server is told as such, not as a refusal of the window");
    if (busy) {
      await page.locator('[data-testid="compare-close-others"]').click();
      await waitFor(page, () => document.querySelector('[data-testid="compare-failure"]')?.getAttribute("data-kind") === "sealed", undefined, 30_000);
    }
    check((await refusal.getAttribute("data-kind")) === "sealed", "the refusal of a sealed window is told as such");
    const refusalText = (await refusal.textContent()) ?? "";
    check(/sellada/.test(refusalText) && /10-nov 12Z/.test(refusalText), `the refusal names the window and the seal («${refusalText.slice(0, 140)}…»)`);
    await shoot(page, "rechazo");
  }

  // --- the stretch without a valid book ------------------------------------------------------------------------
  if (!args["no-gap"]) {
    await page.close();
    opened = await openScreen(context, server.origin, `&cmpwin=${GAP.preset}&cmpfrom=${GAP.from}&cmpto=${GAP.to}`);
    page = opened.page;
    errors.push(opened.errors);
    await page.waitForSelector('[data-testid="compare-start"]', {
      timeout: 30_000,
    });
    const warm = await openComparison(page);
    check(!warm.closed, "the refusal of the sealed window left no session open");
    console.log(`     ${GAP.preset} ${GAP.from}–${GAP.to} s: ${warm.seconds.toFixed(1)} s until both columns show`);
    const notice = page.locator('[data-testid="compare-invalid-notice"]');
    const invalidS = Number(await notice.getAttribute("data-invalid-s"));
    check(Math.abs(invalidS - GAP.invalidS) < 0.2, `the bar tells the stretch without a valid book inside the span (${invalidS} s)`);
    await sleep(10_000);
    await pause(page);
    const before = await page.evaluate(() => {
      const t = window.__mlCompare.trackers;
      return {
        real: [t.real.measures.validQuanta, t.real.measures.invalidQuanta],
        sim: [t.sim.measures.validQuanta, t.sim.measures.invalidQuanta],
      };
    });
    check(
      before.real[1] > 0 && before.real[0] === 0 && before.sim[1] === before.real[1] && before.sim[0] === 0,
      `the quanta without a valid book are left out of both columns (real ${before.real}, simulated ${before.sim})`,
    );
    const statusBefore = await page.evaluate(() => window.__mlLive.source.status);
    check(statusBefore === "paused", "the session is paused before the jump past the simulation");
    await page.evaluate((t) => window.__mlLive.source.seek(t * 1e9), GAP.jumpTo);
    // The jump lands past what the model has simulated: the session warms up to it first and the server then
    // sends the key frames of the target, still paused, without a step from the page (protocol §6.2).
    await waitFor(page, (q) => (window.__mlCompare?.real?.nextQ ?? 0) >= q, GAP.jumpTo * 10, 300_000);
    const landed = await page.evaluate(() => ({ status: window.__mlLive.source.status, real: window.__mlCompare.real.nextQ, sim: window.__mlCompare.sim.nextQ }));
    check(
      landed.status === "paused" && landed.real === landed.sim && landed.real === GAP.jumpTo * 10 + 1,
      `after the warm-up the key frames of the target came, paused (${JSON.stringify(landed)})`,
    );
    await page.locator('[data-testid="transport-play"]').click();
    await sleep(45_000);
    await pause(page);
    const after = await page.evaluate(() => {
      const t = window.__mlCompare.trackers;
      return {
        real: [t.real.measures.validQuanta, t.real.measures.invalidQuanta],
        sim: [t.sim.measures.validQuanta, t.sim.measures.invalidQuanta],
      };
    });
    check(
      after.real[0] > 0 && after.real[1] > 0 && after.real.join() === after.sim.join(),
      `after the end of the stretch, valid and left-out quanta are the same in both columns (real ${after.real}, simulated ${after.sim})`,
    );
    await shoot(page, "sin-libro");
  }

  // The refusals of the server the screen tells (a full server, a window it does not open) also show in the
  // console of the page as failed requests; anything else is an error.
  const all = errors.flat().filter((message) => !/Failed to load resource: the server responded with a status of (400|409)/.test(message));
  check(all.length === 0, `no errors in the pages${all.length ? `: ${all.slice(0, 3).join(" | ")}` : ""}`);
} catch (error) {
  failures++;
  console.error(error);
  if (lastPage && shotsDir) {
    await lastPage.screenshot({ path: join(shotsDir, "fallo.png") }).catch(() => undefined);
    console.error(JSON.stringify(await snapshot(lastPage).catch(() => null)));
    console.error(
      await lastPage
        .evaluate(() => {
          const l = window.__mlLive;
          return JSON.stringify({
            warming: l.source.warming,
            dropped: l.source.droppedFrames,
            awaiting: [...l.source.awaitingKey],
            ends: [...l.source.ends],
            messages: l.sink.totals.messages,
            queue: l.sink.queue.length - l.sink.head,
            errors: l.sink.totals.errors,
            lastError: l.sink.lastError,
          });
        })
        .catch((e) => String(e)),
    );
  }
} finally {
  if (browser) await browser.close();
  if (server) await server.stop();
  if (args.keep) console.log(`kept ${workspace.dir}`);
  else workspace.cleanup();
}
console.log(failures === 0 ? "PASS" : `FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
