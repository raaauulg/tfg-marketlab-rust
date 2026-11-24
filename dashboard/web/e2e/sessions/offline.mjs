#!/usr/bin/env node
// End-to-end test of the page against `marketlab-dash serve --offline`: the page knows the server does not simulate
// (`/api/meta` `offline: true`) and says so; Sesiones lists, imports, renames, describes and removes recordings and
// plays them in Mercado; verifying, saving, duplicating, opening in the Laboratorio and creating sessions are
// disabled with the reason; the Laboratorio and «Real frente a simulado» explain why they are not there and how to
// start them; the results screens work. Then the captures, per language and size, audited for text that does not fit.
//
//   node e2e/sessions/offline.mjs --bin <marketlab-dash> --dist <built front end> --tmp <scratch dir>
//                                 [--port 8582] [--shots <dir>] [--langs es,en] [--sizes 1440x900,1920x1080]
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, byId, capture, check, failed, LOCALES, openPage, startDash, until } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? 8582);
const bin = resolve(String(args.bin));
const dist = resolve(String(args.dist ?? join(here, "..", "..", "dist")));
const tmp = resolve(String(args.tmp));
const shots = resolve(String(args.shots ?? join(tmp, "shots")));
const langs = String(args.langs ?? "es,en").split(",");
const sizes = String(args.sizes ?? "1440x900,1920x1080").split(",").map((size) => size.split("x").map(Number));
const FIXTURES = resolve(here, "..", "..", "..", "protocol", "fixtures");

const dir = join(tmp, "offline");
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "library"), { recursive: true });
copyFileSync(join(FIXTURES, "synthetic-25s-seed1-per-quantum.mlrec"), join(dir, "library", "veinticinco.mlrec"));
copyFileSync(join(FIXTURES, "synthetic-2s-seed1.mlrec"), join(dir, "library", "dos-segundos.mlrec"));
const server = await startDash({ bin, dist, port, dir, offline: true, log: Boolean(args.log) });
const { origin } = server;
const rowNames = (page) => page.locator('[data-testid="library-row"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("data-name")));
const select = async (page, name) => {
  await page.locator(`[data-testid="library-row"][data-name="${name}"]`).click();
  await page.locator(`[data-testid="detail"][data-name="${name}"]`).waitFor({ timeout: 10_000 });
};

try {
  check((await api(origin, "GET", "/api/meta")).body.offline === true, "the server says it is offline");
  {
    const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: LOCALES.es });
    try {
      const { page, errors } = await openPage(context, `${origin}/?lang=es&tour=0#sesiones`);
      await byId(page, "library-row").first().waitFor({ timeout: 30_000 });
      check((await page.locator('[data-testid="deploy-banner"][data-mode="offline"]').count()) === 1, "Sesiones says the server runs offline");
      check((await rowNames(page)).join() === "dos-segundos.mlrec,veinticinco.mlrec", "the library is listed");

      // What needs the simulator is disabled, with its reason.
      await select(page, "veinticinco.mlrec");
      for (const id of ["detail-verify", "detail-open-lab", "detail-duplicate", "save-current"]) {
        const button = byId(page, id);
        check((await button.isDisabled()) && /sin conexión/.test((await button.getAttribute("title")) ?? ""), `${id} is disabled and says why`);
      }
      check((await byId(page, "new-create").count()) === 0 && /sin conexión/.test((await byId(page, "new-disabled").textContent()) ?? ""), "no new session, and the foot says why");

      // What the library does offline: import, rename and describe, remove.
      await byId(page, "import-input").setInputFiles({ name: "importada.mlrec", mimeType: "application/octet-stream", buffer: readFileSync(join(FIXTURES, "synthetic-2s-seed1.mlrec")) });
      await page.locator('[data-testid="sessions-notice"][data-kind="info"]').waitFor({ timeout: 30_000 });
      check((await rowNames(page)).includes("importada.mlrec"), "imported offline");
      await select(page, "importada.mlrec");
      await byId(page, "detail-edit").click();
      await byId(page, "edit-name").fill("sin-conexion.mlrec");
      await byId(page, "edit-description").fill("importada sin conexión");
      await byId(page, "edit-save").click();
      await page.locator('[data-testid="detail"][data-name="sin-conexion.mlrec"]').waitFor({ timeout: 20_000 });
      check((await api(origin, "GET", "/api/recordings/sin-conexion.mlrec/info")).body.description === "importada sin conexión", "renamed and described offline");
      await byId(page, "detail-delete").click();
      await byId(page, "delete-yes").click();
      await until(async () => !(await rowNames(page)).includes("sin-conexion.mlrec"), 20_000, "the row to go");
      check((await api(origin, "GET", "/api/recordings/sin-conexion.mlrec/info")).status === 404, "removed offline");

      // Playing a recording in Mercado.
      await select(page, "veinticinco.mlrec");
      await byId(page, "detail-play").click();
      await until(async () => (await page.evaluate(() => location.hash)) === "", 20_000, "Mercado");
      const t0 = (await byId(page, "clock").textContent()) ?? "";
      await page.waitForTimeout(2_500);
      const t1 = (await byId(page, "clock").textContent()) ?? "";
      check(t0 !== t1 && /veinticinco\.mlrec/.test(new URL(page.url()).searchParams.get("rec") ?? page.url()), `the recording plays in Mercado (${t0} → ${t1})`);

      // The source picker makes no sessions offline.
      await byId(page, "source-picker").click();
      check(/sin conexión/.test((await byId(page, "picker-offline").textContent({ timeout: 10_000 })) ?? ""), "the source picker says new sessions are not offered offline");
      await page.keyboard.press("Escape");

      // The screens that need the simulator, and the results.
      for (const screen of ["laboratorio", "real-simulado"]) {
        await page.goto(`${origin}/?lang=es&tour=0#${screen}`, { waitUntil: "load" });
        const gate = page.locator(`[data-testid="screen-${screen}"][data-needs-simulator="offline"]`);
        await gate.waitFor({ timeout: 20_000 });
        check(/serve --offline/.test((await gate.textContent()) ?? "") && /marketlab-dash serve/.test((await gate.textContent()) ?? ""), `${screen} says why it is not here and how to start it`);
      }
      await byId(page, "needs-sim-sessions").click();
      await byId(page, "screen-sesiones").waitFor({ timeout: 10_000 });
      check(true, "and leads to Sesiones");
      for (const screen of ["validacion", "cruce", "filtrado"]) {
        await page.goto(`${origin}/?lang=es&tour=0#${screen}`, { waitUntil: "load" });
        await page.locator(`[data-testid="screen-${screen}"] [data-testid="res-scroll"]`).waitFor({ timeout: 30_000 });
        check(true, `${screen} works offline`);
      }
      check(errors.length === 0, `no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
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
          const { page, errors } = await openPage(context, `${origin}/?lang=${lang}&tour=0#sesiones`);
          await byId(page, "library-row").first().waitFor({ timeout: 30_000 });
          await select(page, "veinticinco.mlrec");
          await capture(page, shots, `offline-sessions-${tag}`);
          await page.goto(`${origin}/?lang=${lang}&tour=0#laboratorio`, { waitUntil: "load" });
          await page.locator('[data-needs-simulator="offline"]').waitFor({ timeout: 20_000 });
          await capture(page, shots, `offline-laboratorio-${tag}`);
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
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed() === 0 ? "sessions (offline): all checks passed" : `sessions (offline): ${failed()} checks failed`);
process.exit(failed() === 0 ? 0 : 1);
