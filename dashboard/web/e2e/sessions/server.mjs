#!/usr/bin/env node
// End-to-end test of Sesiones against the real server (`marketlab-dash serve`): the library listed with the live
// session on top, search and filters, import of a valid file, of the same file again (replaced) and of broken
// ones (each refusal in words), «Guardar la sesión actual», rename and description, removal with confirmation,
// verification to «reproducible», «Abrir en Laboratorio» and «Duplicar» (closing the open session, as the server
// keeps one), a new session from the foot, and the exports (recording, specification, tape and book, studies)
// checked against the recording. Then the captures of each state, per language and size, audited for text that
// does not fit.
//
//   node e2e/sessions/server.mjs --bin <marketlab-dash> --dist <built front end> --tmp <scratch dir>
//                                [--port 8581] [--shots <dir>] [--langs es,en] [--sizes 1440x900,1920x1080]
//                                [--no-flow] [--no-shots] [--log]
//
// The tour is left out of the captures with `?tour=0`. The server and its scratch directory are removed at the end.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser, parseArgs } from "../browser.mjs";
import { api, byId, capture, check, csvLines, downloads, failed, LOCALES, openPage, recordSession, settle, startDash, until } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const port = Number(args.port ?? 8581);
const bin = resolve(String(args.bin));
const dist = resolve(String(args.dist ?? join(here, "..", "..", "dist")));
const tmp = resolve(String(args.tmp));
const shots = resolve(String(args.shots ?? join(tmp, "shots")));
const langs = String(args.langs ?? "es,en").split(",");
const sizes = String(args.sizes ?? "1440x900,1920x1080").split(",").map((size) => size.split("x").map(Number));
const FIXTURE = resolve(here, "..", "..", "..", "protocol", "fixtures", "synthetic-2s-seed1.mlrec");
/** A description longer than the table shows: the row gives its first words, the detail all of it. */
const LONG_DESCRIPTION =
  "Referencia sin mesa ni inyecciones, para contrastar con la grabación del escalón del perpetuo: veinte segundos con la semilla 2 bastan para ver el libro, la cinta y los estudios sin esperar a la ventana entera.";

const dir = join(tmp, "server");
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const server = await startDash({ bin, dist, port, dir, log: Boolean(args.log) });
const { origin } = server;

/** The rows of the library on screen, by file name. */
const rowNames = (page) => page.locator('[data-testid="library-row"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("data-name")));
const noticeText = async (page) => ((await byId(page, "sessions-notice").textContent({ timeout: 30_000 })) ?? "").trim();
const select = async (page, name) => {
  await page.locator(`[data-testid="library-row"][data-name="${name}"]`).click();
  await page.locator(`[data-testid="detail"][data-name="${name}"]`).waitFor({ timeout: 10_000 });
};
const liveSession = async (seed) => {
  const created = await api(origin, "POST", "/api/sessions", { preset: "sintetico", seed, duration_s: 3600, warmup_s: 0, speed: 1, name: `Synthetic perpetual · seed ${seed}` });
  return created.body.id;
};

try {
  // The library: a session with a desk and a shock of the perpetual, and a pure one.
  const shock = await recordSession(origin, { preset: "sintetico", seed: 3, duration_s: 30, seats: 1, actions: [{ boundary_ns: 5e9, at_ns: 5e9, action: { kind: "perp_shock", bp: -20, duration_ns: 10e9 } }] }, "choque-perp.mlrec", "escalón de 10 s, una vez");
  check(shock.injections?.length === 1 && shock.desk?.seats === 1, "the session with a shock is in the library with its injection and its desk");
  await recordSession(origin, { preset: "sintetico", seed: 2, duration_s: 20 }, "pura.mlrec", LONG_DESCRIPTION);

  if (!args["no-flow"]) {
    const live = await liveSession(1);
    const { context, close } = await launchBrowser({ viewport: { width: 1440, height: 900 }, locale: LOCALES.es });
    try {
      // The refusals this test provokes on purpose: the browser reports each failed request in the console.
      const expected = [/409 \(Conflict\) .*\/api\/recordings\?name=importada\.mlrec/, /422 \(Unprocessable Entity\) .*\/api\/recordings\?name=rota\.mlrec/, /400 \(Bad Request\) .*\/api\/recordings\?name=mal\+nombre\.mlrec/];
      const { page, errors } = await openPage(context, `${origin}/?session=${encodeURIComponent(live)}&lang=es&tour=0#sesiones`, expected);
      await byId(page, "library-row").first().waitFor({ timeout: 30_000 });
      check((await rowNames(page)).join() === "choque-perp.mlrec,pura.mlrec", "the library lists the two recordings");
      const pureSub = page.locator('[data-testid="library-row"][data-name="pura.mlrec"] .ml-sess-sub');
      const pureText = ((await pureSub.textContent()) ?? "").trim();
      check(pureText.endsWith("…") && LONG_DESCRIPTION.startsWith(pureText.slice(0, -1)) && (await pureSub.getAttribute("title")) === LONG_DESCRIPTION, `a long description is shortened in the table, whole in its title: ${pureText}`);
      await select(page, "pura.mlrec");
      check(((await byId(page, "detail").textContent()) ?? "").includes(LONG_DESCRIPTION), "and whole in the detail");
      const liveRow = page.locator(`[data-testid="live-row"][data-id="${live}"]`);
      await liveRow.waitFor({ timeout: 20_000 });
      check(/Sesión actual/.test(await liveRow.textContent()) && /grabando/.test(await liveRow.textContent()), "«Sesión actual · grabando» heads the table");
      check(/2 grabaciones/.test(await byId(page, "library-summary").textContent()), "the summary counts the recordings");

      // Search and filters.
      await byId(page, "library-search").fill("choque");
      check((await rowNames(page)).join() === "choque-perp.mlrec", "search by name");
      await byId(page, "library-search").fill(shock.hashes.log_hash.slice(0, 6));
      check((await rowNames(page)).join() === "choque-perp.mlrec", "search by hash");
      await byId(page, "library-search").fill("sintética");
      check((await rowNames(page)).length === 2, "search by window");
      await byId(page, "library-search").fill("");
      await page.locator('[data-testid="library-filter"] button', { hasText: "Reales" }).click();
      check((await rowNames(page)).length === 0 && (await byId(page, "library-empty").isVisible()), "the filter «Reales» leaves no row");
      await page.locator('[data-testid="library-filter"] button', { hasText: "Todas" }).click();

      // The detail and the verification.
      await select(page, "choque-perp.mlrec");
      const detail = (await byId(page, "detail").textContent()) ?? "";
      check(/Inyecciones · 1/.test(detail) && /Choque en el perp/i.test(detail) && /latencia 2 ms/.test(detail), "the detail shows the injection and the desk");
      await byId(page, "detail-verify").click();
      await page.locator('[data-testid="detail-verdict"][data-state="reproducible"]').waitFor({ timeout: 120_000 });
      const verdict = (await byId(page, "detail-verdict").textContent()) ?? "";
      check(/Reproducible/.test(verdict) && /lleva mesa e inyecciones/.test(verdict) && !/Idéntica a la v1\.0\. /.test(verdict), `verified to «reproducible», not identical: ${verdict}`);
      check((await api(origin, "GET", "/api/recordings/choque-perp.mlrec/info")).body.verification.state === "reproducible", "the server agrees");

      // Import: valid, the same again (replaced), truncated, a bad name.
      const valid = readFileSync(FIXTURE);
      await byId(page, "import-input").setInputFiles({ name: "importada.mlrec", mimeType: "application/octet-stream", buffer: valid });
      await page.locator('[data-testid="sessions-notice"][data-kind="info"]').waitFor({ timeout: 30_000 });
      check((await rowNames(page)).includes("importada.mlrec"), `a valid file is imported: ${await noticeText(page)}`);
      await byId(page, "import-input").setInputFiles({ name: "importada.mlrec", mimeType: "application/octet-stream", buffer: valid });
      await page.locator('[data-testid="sessions-notice"][data-kind="exists"]').waitFor({ timeout: 30_000 });
      check(/Ya hay una grabación «importada\.mlrec»/.test(await noticeText(page)), "the same name again asks to replace it");
      await byId(page, "import-replace").click();
      await page.locator('[data-testid="sessions-notice"][data-kind="info"]').waitFor({ timeout: 30_000 });
      check(true, "replaced");
      await byId(page, "import-input").setInputFiles({ name: "rota.mlrec", mimeType: "application/octet-stream", buffer: valid.subarray(0, 3000) });
      await page.locator('[data-testid="sessions-notice"][data-kind="refused"]').waitFor({ timeout: 30_000 });
      check(/no es una grabación completa/.test(await noticeText(page)), `a truncated file is refused in words: ${await noticeText(page)}`);
      await byId(page, "import-input").setInputFiles({ name: "mal nombre.mlrec", mimeType: "application/octet-stream", buffer: valid });
      await until(async () => /Ese nombre no vale/.test(await noticeText(page)), 30_000, "the refusal of a bad name");
      check(true, `a bad name is refused in words: ${await noticeText(page)}`);
      check(!(await rowNames(page)).includes("rota.mlrec"), "the broken file is not in the library");

      // «Guardar la sesión actual».
      await byId(page, "save-current").click();
      await byId(page, "save-name").fill("actual.mlrec");
      await byId(page, "save-description").fill("guardada desde Sesiones");
      await byId(page, "save-go").click();
      await page.locator('[data-testid="sessions-notice"][data-kind="info"]').waitFor({ timeout: 60_000 });
      const savedRow = (await api(origin, "GET", "/api/recordings/actual.mlrec/info")).body;
      check(savedRow.description === "guardada desde Sesiones" && (await rowNames(page)).includes("actual.mlrec"), "the current session is saved with its description");

      // Rename and describe.
      await select(page, "importada.mlrec");
      await byId(page, "detail-edit").click();
      await byId(page, "edit-name").fill("renombrada.mlrec");
      await byId(page, "edit-description").fill("dos segundos del sintético");
      await byId(page, "edit-save").click();
      await page.locator('[data-testid="detail"][data-name="renombrada.mlrec"]').waitFor({ timeout: 20_000 });
      const renamed = (await api(origin, "GET", "/api/recordings/renombrada.mlrec/info")).body;
      check(renamed.description === "dos segundos del sintético" && (await api(origin, "GET", "/api/recordings/importada.mlrec/info")).status === 404, "renamed and described");

      // Remove, with confirmation.
      await byId(page, "detail-delete").click();
      await byId(page, "delete-no").click();
      check((await rowNames(page)).includes("renombrada.mlrec"), "«Cancelar» keeps the recording");
      await byId(page, "detail-delete").click();
      await byId(page, "delete-yes").click();
      await until(async () => !(await rowNames(page)).includes("renombrada.mlrec"), 20_000, "the row to go");
      check((await api(origin, "GET", "/api/recordings/renombrada.mlrec/info")).status === 404, "removed from the library");

      // Exports of the recording with the shock: the four kinds, five files.
      await select(page, "choque-perp.mlrec");
      for (const id of ["export-spec", "export-studies"]) await byId(page, id).locator("input").check();
      const label = (await byId(page, "export-go").textContent()) ?? "";
      check(/Exportar 5 ficheros/.test(label), `the export button counts the files: ${label}`);
      const files = await downloads(page, () => byId(page, "export-go").click(), 5, 120_000);
      const named = Object.fromEntries(files.map((file) => [file.name, file.bytes]));
      check(Object.keys(named).sort().join() === "choque-perp.book.csv,choque-perp.mlrec,choque-perp.spec.json,choque-perp.studies.csv,choque-perp.tape.csv", `five files: ${Object.keys(named).join(", ")}`);
      const original = Buffer.from(await (await fetch(`${origin}/api/recordings/choque-perp.mlrec`)).arrayBuffer());
      check(named["choque-perp.mlrec"]?.equals(original), "the .mlrec is the recording, byte for byte");
      const spec = JSON.parse(named["choque-perp.spec.json"]?.toString("utf8") ?? "{}");
      check(spec.format === "marketlab-session-spec/1" && spec.seed === 3 && spec.spec?.actions?.length === 1 && spec.description === "escalón de 10 s, una vez", "the specification carries the seed, the action log and the description");
      const tape = csvLines(named["choque-perp.tape.csv"]);
      const book = csvLines(named["choque-perp.book.csv"]);
      const studies = csvLines(named["choque-perp.studies.csv"]);
      check(tape[0] === "t_ns,price,qty,aggressor,taker_group,maker_group,own" && tape.length > 100, `the tape: ${tape.length - 1} trades`);
      const quanta = Math.round(shock.recorded_ns / 1e8);
      check(book[0].split(",").length === 1 + 4 * 10 && Math.abs(book.length - 1 - quanta) <= 2, `the book: ${book.length - 1} rows of 10 levels every 100 ms (${quanta} quanta)`);
      check(studies[0].startsWith("t_ns,") && Math.abs(studies.length - 1 - quanta) <= 2, `the studies: ${studies[0].split(",").length - 1} columns, ${studies.length - 1} rows`);
      check(/Exportado/.test((await byId(page, "export-done").textContent()) ?? ""), "the detail says what was exported");

      // «Abrir en Laboratorio»: the server keeps one live session, so it asks before closing the open one.
      await byId(page, "detail-open-lab").click();
      await page.locator('[data-testid="sessions-notice"][data-kind="confirmReopen"]').waitFor({ timeout: 60_000 });
      check(true, "a full server asks before closing the open session");
      await byId(page, "reopen-confirm").click();
      await byId(page, "screen-laboratorio").waitFor({ timeout: 120_000 });
      const sessions = (await api(origin, "GET", "/api/sessions")).body.filter((s) => s.state !== "finished" && s.state !== "failed");
      // `GET /api/sessions` lists the action log it replayed, and its injections as the rows do (protocol §5).
      check(sessions.length === 1 && sessions[0].spec?.actions?.length === 1 && sessions[0].injections?.[0]?.kind === "perp_shock", "the live session lists the action log it replayed");
      const reopened = sessions.length === 1 ? await api(origin, "POST", `/api/sessions/${sessions[0].id}/save`, { name: "reabierta.mlrec" }) : null;
      const reopenedRow = reopened ? (await api(origin, "GET", "/api/recordings/reabierta.mlrec/info")).body : null;
      check(sessions.length === 1 && sessions[0].id !== live && sessions[0].seed === 3 && reopenedRow?.injections?.length === 1, "the recording is open again in the Laboratorio with its injection");
      check(new URL(page.url()).searchParams.get("session") === sessions[0].id, "and it is the session on view");

      // «Duplicar» a recording without injections: straight to Mercado (closing the open one).
      await page.goto(`${origin}/?session=${encodeURIComponent(sessions[0].id)}&lang=es&tour=0#sesiones`, { waitUntil: "load" });
      await byId(page, "library-row").first().waitFor({ timeout: 30_000 });
      // «Sesión actual» shows what was done to it: its injections, in the row and in its detail.
      const current = page.locator(`[data-testid="live-row"][data-id="${sessions[0].id}"]`);
      await current.waitFor({ timeout: 20_000 });
      const count = ((await current.locator("td").nth(6).textContent()) ?? "").trim();
      check(count === "1", `the row of «Sesión actual» counts its injection: ${count}`);
      await current.click();
      const liveDetail = page.locator(`[data-testid="detail-live"][data-id="${sessions[0].id}"] [data-testid="detail-injections"]`);
      await liveDetail.waitFor({ timeout: 10_000 });
      const liveText = (await liveDetail.textContent()) ?? "";
      check(/Inyecciones · 1/.test(liveText) && /Choque en el perp/i.test(liveText), `«Sesión actual» lists its injection: ${liveText}`);
      await select(page, "pura.mlrec");
      await byId(page, "detail-duplicate").click();
      // The session open again from «choque-perp» lasts 30 s: once it has ended there is nothing to close, and no question.
      const confirm = byId(page, "reopen-confirm");
      await until(async () => (await confirm.isVisible()) || (await page.evaluate(() => location.hash)) === "", 60_000, "the question or Mercado");
      if (await confirm.isVisible()) await confirm.click();
      await until(async () => (await page.evaluate(() => location.hash)) === "", 120_000, "Mercado");
      const dup = (await api(origin, "GET", "/api/sessions")).body.filter((s) => s.state !== "finished" && s.state !== "failed");
      check(dup.length === 1 && dup[0].seed === 2 && dup[0].seats === 0, "duplicated: the pure recording is a live session again");

      // A new session from the foot of Sesiones.
      await page.goto(`${origin}/?session=${encodeURIComponent(dup[0].id)}&lang=es&tour=0#sesiones`, { waitUntil: "load" });
      await byId(page, "new-create").waitFor({ timeout: 30_000 });
      await byId(page, "new-window").click();
      await page.locator('[role="option"]', { hasText: "sintético" }).first().click();
      await byId(page, "new-seed").fill("41");
      await byId(page, "new-seed").press("Enter");
      await byId(page, "new-desk").click();
      check(/Con mesa/.test((await byId(page, "new-status").textContent()) ?? ""), "the note follows the desk switch");
      await byId(page, "new-create").click();
      await byId(page, "new-confirm").click({ timeout: 60_000 });
      await until(async () => (await page.evaluate(() => location.hash)) === "", 120_000, "Mercado after the new session");
      const made = (await api(origin, "GET", "/api/sessions")).body.filter((s) => s.state !== "finished" && s.state !== "failed");
      check(made.length === 1 && made[0].seed === 41 && made[0].seats === 1 && made[0].preset === "sintetico", "the new session has the seed, the window and the desk of the form");

      check(errors.length === 0, `no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    } finally {
      await close();
    }
  }

  if (!args["no-shots"]) {
    // The captures: a live session recording on top, the shock verified, each state of the design.
    for (const s of (await api(origin, "GET", "/api/sessions")).body) await api(origin, "DELETE", `/api/sessions/${s.id}`);
    const verified = (await api(origin, "GET", "/api/recordings/choque-perp.mlrec/info")).body.verification.state;
    if (verified !== "reproducible") {
      await api(origin, "POST", "/api/recordings/choque-perp.mlrec/verify", {});
      await until(async () => (await api(origin, "GET", "/api/recordings/choque-perp.mlrec/info")).body.verification.state === "reproducible", 120_000, "verification");
    }
    const live = await liveSession(1);
    for (const lang of langs) {
      for (const [width, height] of sizes) {
        const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
        try {
          const expected = [/409 \(Conflict\) .*\/api\/recordings\?name=pura\.mlrec/, /422 \(Unprocessable Entity\) .*\/api\/recordings\?name=rota\.mlrec/];
          const { page, errors } = await openPage(context, `${origin}/?session=${encodeURIComponent(live)}&lang=${lang}&tour=0#sesiones`, expected);
          await byId(page, "live-row").first().waitFor({ timeout: 30_000 });
          // The live session is paused (it still records): no alert of it fires over the captures.
          await page.waitForTimeout(2_000);
          if ((await byId(page, "transport-pause").getAttribute("aria-pressed")) !== "true") await byId(page, "transport-pause").click();
          const tag = `${lang}-${width}x${height}`;
          await select(page, "choque-perp.mlrec");
          await capture(page, shots, `server-library-${tag}`);
          await byId(page, "detail-duplicate").click();
          await byId(page, "duplicate-menu").waitFor();
          await capture(page, shots, `server-duplicate-${tag}`);
          await page.keyboard.press("Escape");
          await byId(page, "detail-edit").click();
          await capture(page, shots, `server-edit-${tag}`);
          await byId(page, "edit-cancel").click();
          await byId(page, "detail-delete").click();
          await capture(page, shots, `server-delete-${tag}`);
          await byId(page, "delete-no").click();
          await byId(page, "save-current").click();
          await byId(page, "save-popover").waitFor();
          await capture(page, shots, `server-save-${tag}`);
          await page.keyboard.press("Escape");
          await byId(page, "import-input").setInputFiles({ name: "pura.mlrec", mimeType: "application/octet-stream", buffer: readFileSync(FIXTURE) });
          await page.locator('[data-testid="sessions-notice"][data-kind="exists"]').waitFor({ timeout: 30_000 });
          await capture(page, shots, `server-import-exists-${tag}`);
          await byId(page, "import-cancel").click();
          await byId(page, "import-input").setInputFiles({ name: "rota.mlrec", mimeType: "application/octet-stream", buffer: readFileSync(FIXTURE).subarray(0, 3000) });
          await page.locator('[data-testid="sessions-notice"][data-kind="refused"]').waitFor({ timeout: 30_000 });
          await capture(page, shots, `server-import-refused-${tag}`);
          await byId(page, "notice-close").click();
          await page.locator(`[data-testid="live-row"][data-id="${live}"]`).click();
          await byId(page, "detail-live").waitFor();
          await capture(page, shots, `server-live-${tag}`);
          await select(page, "pura.mlrec");
          await byId(page, "detail-verify").click();
          await page.locator('[data-testid="detail-verdict"][data-state="running"], [data-testid="detail-verdict"][data-state="reproducible"]').first().waitFor({ timeout: 30_000 });
          await capture(page, shots, `server-verifying-${tag}`);
          await page.locator('[data-testid="detail-verdict"][data-state="reproducible"]').waitFor({ timeout: 120_000 });
          await byId(page, "new-desk").click();
          await capture(page, shots, `server-new-desk-${tag}`);
          await page.goto(`${origin}/?session=${encodeURIComponent(live)}&lang=${lang}&tour=0#mercado`, { waitUntil: "load" });
          await byId(page, "topbar-help").click();
          await byId(page, "help-menu").waitFor();
          await capture(page, shots, `server-help-menu-${tag}`);
          // A session of the server that is not on view («Sesión abierta en el servidor»), named in the language of the page.
          await page.goto(`${origin}/?source=synthetic&lang=${lang}&tour=0#sesiones`, { waitUntil: "load" });
          const other = page.locator(`[data-testid="live-row"][data-id="${live}"]`);
          await other.waitFor({ timeout: 30_000 });
          const otherText = ((await other.locator(".ml-sess-sub").textContent()) ?? "").trim();
          check(otherText.startsWith(lang === "es" ? "Perpetuo sintético · semilla 1 · " : "Synthetic perpetual · seed 1 · "), `${tag}: the session not on view is named in the language of the page: ${otherText}`);
          await select(page, "pura.mlrec");
          await capture(page, shots, `server-other-${tag}`);
          check(errors.length === 0, `${tag}: no page or console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
        } finally {
          await close();
        }
      }
    }
    // A comparison session of the server, not on view: the subtitle of its row wraps rather than being cut.
    for (const s of (await api(origin, "GET", "/api/sessions")).body) await api(origin, "DELETE", `/api/sessions/${s.id}`);
    const compare = await api(origin, "POST", "/api/sessions", { preset: "referencia-26sep", compare: true, from_s: 0, to_s: 20, paused: true });
    check(compare.status === 201, `a comparison session for the captures (${compare.status} ${compare.body?.error ?? ""})`);
    if (compare.status === 201) {
      for (const lang of langs) {
        for (const [width, height] of sizes) {
          const { context, close } = await launchBrowser({ viewport: { width, height }, locale: LOCALES[lang] ?? lang });
          try {
            const { page, errors } = await openPage(context, `${origin}/?source=synthetic&lang=${lang}&tour=0#sesiones`);
            const tag = `${lang}-${width}x${height}`;
            const row = page.locator(`[data-testid="live-row"][data-id="${compare.body.id}"]`);
            await row.waitFor({ timeout: 30_000 });
            await row.click();
            await page.locator(`[data-testid="detail-live"][data-id="${compare.body.id}"]`).waitFor({ timeout: 10_000 });
            await capture(page, shots, `server-compare-${tag}`);
            check(errors.length === 0, `${tag}: no page or console errors with a comparison session${errors.length ? `: ${errors.join(" | ")}` : ""}`);
          } finally {
            await close();
          }
        }
      }
      await api(origin, "DELETE", `/api/sessions/${compare.body.id}`);
    }
  }
} catch (error) {
  check(false, `run failed: ${error.stack ?? error.message}`);
} finally {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed() === 0 ? "sessions (server): all checks passed" : `sessions (server): ${failed()} checks failed`);
process.exit(failed() === 0 ? 0 : 1);
