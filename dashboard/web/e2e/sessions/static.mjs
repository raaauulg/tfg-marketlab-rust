#!/usr/bin/env node
// End-to-end test of a static site written by `marketlab-dash export-static`, served by the plainest file server
// (every file whole with `200`, ranges ignored, no index fallback): the page knows it is static (`static.json`),
// lists the recordings of `recordings/index.json` and plays them in Mercado, exports them in the browser, shows
// Validación, Cruce and Filtrado, and says why the Laboratorio and «Real frente a simulado» are not there and how
// to start them. Routes are the hash of the address, which any file server serves. Then the captures, per language
// and size, audited for text that does not fit.
//
//   node e2e/sessions/static.mjs --bin <marketlab-dash> --dist <built front end> --tmp <scratch dir>
//                                [--port 8583] [--shots <dir>] [--langs es,en] [--sizes 1440x900,1920x1080]
//
// The only console error allowed is the 404 of `/api/meta`: that is how the page learns there is no server.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { byId, capture, check, csvLines, downloads, exportStatic, failed, LOCALES, openPage, recordSession, startDash, startPlain, until } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? 8583);
const bin = resolve(String(args.bin));
const dist = resolve(String(args.dist ?? join(here, "..", "..", "dist")));
const tmp = resolve(String(args.tmp));
const shots = resolve(String(args.shots ?? join(tmp, "shots")));
const langs = String(args.langs ?? "es,en").split(",");
const sizes = String(args.sizes ?? "1440x900,1920x1080").split(",").map((size) => size.split("x").map(Number));
const FIXTURES = resolve(here, "..", "..", "..", "protocol", "fixtures");
const NO_SERVER = [/404 \(Not Found\).*\/api\/meta/];

const dir = join(tmp, "static");
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "library"), { recursive: true });
copyFileSync(join(FIXTURES, "synthetic-25s-seed1-per-quantum.mlrec"), join(dir, "library", "veinticinco.mlrec"));
const site = join(dir, "site");
let plain = null;
const rowNames = (page) => page.locator('[data-testid="library-row"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("data-name")));
const select = async (page, name) => {
  await page.locator(`[data-testid="library-row"][data-name="${name}"]`).click();
  await page.locator(`[data-testid="detail"][data-name="${name}"]`).waitFor({ timeout: 10_000 });
};

try {
  // A library with a session that has a desk and a shock, exported as a static site.
  const server = await startDash({ bin, dist, port, dir, log: Boolean(args.log) });
  try {
    await recordSession(server.origin, { preset: "sintetico", seed: 3, duration_s: 30, seats: 1, actions: [{ boundary_ns: 5e9, at_ns: 5e9, action: { kind: "perp_shock", bp: -20, duration_ns: 10e9 } }] }, "choque-perp.mlrec", "escalón de 10 s");
  } finally {
    await server.stop();
  }
  const exported = exportStatic({ bin, dist, settings: join(dir, "dashboard.toml"), out: site });
  const index = JSON.parse(readFileSync(join(site, "recordings", "index.json"), "utf8"));
  check(existsSync(join(site, "static.json")) && index.length === 2, `export-static wrote the site with ${index.length} recordings (${JSON.stringify(exported).slice(0, 120)}…)`);
  plain = await startPlain(site, port + 1);
  const { origin } = plain;

  {
    const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: LOCALES.es });
    try {
      const { page, errors } = await openPage(context, `${origin}/?lang=es&tour=0#sesiones`, NO_SERVER);
      await byId(page, "library-row").first().waitFor({ timeout: 30_000 });
      check((await page.locator('[data-testid="deploy-banner"][data-mode="static"]').count()) === 1, "Sesiones says it is a static site");
      check((await rowNames(page)).join() === "choque-perp.mlrec,veinticinco.mlrec", "the recordings of recordings/index.json are listed");
      check(/en este sitio/.test((await byId(page, "library-summary").textContent()) ?? ""), "the summary counts what the site carries");
      check((await byId(page, "import").count()) === 0 && (await byId(page, "save-current").count()) === 0, "no import and no saving on a static site");
      await select(page, "choque-perp.mlrec");
      for (const id of ["detail-verify", "detail-open-lab", "detail-duplicate", "detail-edit", "detail-delete"]) {
        const button = byId(page, id);
        check((await button.isDisabled()) && /sitio estático/.test((await button.getAttribute("title")) ?? ""), `${id} is disabled and says why`);
      }
      check(/sitio estático/.test((await byId(page, "new-disabled").textContent()) ?? ""), "the foot says a static site makes no sessions");

      // Exports in the browser, from a file server that answers every range with the whole file.
      for (const id of ["export-spec", "export-studies"]) await byId(page, id).locator("input").check();
      const files = await downloads(page, () => byId(page, "export-go").click(), 5, 120_000);
      const named = Object.fromEntries(files.map((file) => [file.name, file.bytes]));
      check(named["choque-perp.mlrec"]?.equals(readFileSync(join(site, "recordings", "choque-perp.mlrec"))), "the .mlrec downloads whole");
      const spec = JSON.parse(named["choque-perp.spec.json"]?.toString("utf8") ?? "{}");
      check(spec.seed === 3 && spec.spec?.actions?.length === 1, "the specification is read from the header");
      const book = csvLines(named["choque-perp.book.csv"] ?? Buffer.alloc(0));
      check(book.length > 200 && csvLines(named["choque-perp.tape.csv"] ?? Buffer.alloc(0)).length > 100 && csvLines(named["choque-perp.studies.csv"] ?? Buffer.alloc(0)).length > 200, `tape, book and studies decoded (${book.length - 1} rows of the book)`);
      const ranged = plain.requests.filter((request) => request.path.endsWith(".mlrec") && request.range);
      check(ranged.length > 0 && ranged.every((request) => request.status === 200), `ranges asked (${ranged.length}) and answered with 200 and the whole file`);

      // Playing in Mercado, and the address of the recording opened again.
      await byId(page, "detail-play").click();
      await until(async () => (await page.evaluate(() => location.hash)) === "", 20_000, "Mercado");
      const t0 = (await byId(page, "clock").textContent()) ?? "";
      await page.waitForTimeout(2_500);
      const t1 = (await byId(page, "clock").textContent()) ?? "";
      check(t0 !== t1 && new URL(page.url()).searchParams.get("rec") === "recordings/choque-perp.mlrec", `the recording plays in Mercado (${t0} → ${t1})`);
      await page.reload({ waitUntil: "load" });
      await page.waitForTimeout(2_500);
      check(((await byId(page, "clock").textContent()) ?? "") !== "", "its address opens it again on the static site");

      // The screens of the site, by the hash of the address.
      for (const screen of ["validacion", "cruce", "filtrado"]) {
        await page.goto(`${origin}/?lang=es&tour=0#${screen}`, { waitUntil: "load" });
        await page.locator(`[data-testid="screen-${screen}"] [data-testid="res-scroll"]`).waitFor({ timeout: 30_000 });
        check(true, `${screen} is on the static site`);
      }
      for (const screen of ["laboratorio", "real-simulado"]) {
        await page.goto(`${origin}/?lang=es&tour=0#${screen}`, { waitUntil: "load" });
        const gate = page.locator(`[data-testid="screen-${screen}"][data-needs-simulator="static"]`);
        await gate.waitFor({ timeout: 20_000 });
        check(/sitio estático/.test((await gate.textContent()) ?? "") && /marketlab-dash serve/.test((await gate.textContent()) ?? ""), `${screen} says why it is not here and how to start it`);
      }
      const notFound = plain.requests.filter((request) => request.status === 404).map((request) => request.path);
      check(notFound.every((path) => path === "/api/meta"), `the only file the site lacks is /api/meta (${[...new Set(notFound)].join(", ")})`);
      check(errors.length === 0, `no page or console errors besides the 404 of /api/meta${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    } finally {
      await close();
    }
  }

  if (!args["no-shots"]) {
    for (const lang of langs) {
      for (const [width, height] of sizes) {
        const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
        try {
          const tag = `${lang}-${width}x${height}`;
          const { page, errors } = await openPage(context, `${origin}/?lang=${lang}&tour=0#sesiones`, NO_SERVER);
          await byId(page, "library-row").first().waitFor({ timeout: 30_000 });
          await select(page, "choque-perp.mlrec");
          await capture(page, shots, `static-sessions-${tag}`);
          await page.goto(`${origin}/?lang=${lang}&tour=0#real-simulado`, { waitUntil: "load" });
          await page.locator('[data-needs-simulator="static"]').waitFor({ timeout: 20_000 });
          await capture(page, shots, `static-real-simulado-${tag}`);
          await page.goto(`${origin}/?lang=${lang}&tour=0&source=recording&rec=recordings/choque-perp.mlrec`, { waitUntil: "load" });
          await page.waitForTimeout(3_000);
          await capture(page, shots, `static-mercado-${tag}`);
          check(errors.length === 0, `${tag}: no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
        } finally {
          await close();
        }
      }
    }
  }
} catch (error) {
  check(false, `run failed: ${error.stack ?? error.message}`);
} finally {
  await plain?.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed() === 0 ? "sessions (static): all checks passed" : `sessions (static): ${failed()} checks failed`);
process.exit(failed() === 0 ? 0 : 1);
