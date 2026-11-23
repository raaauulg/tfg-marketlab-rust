// Shared launcher for the headless browser used by the screenshot and benchmark tools.
//
// The browser is the headless Chromium build shipped by the `@sparticuz/chromium` npm package (binary, NSS and
// friends, SwiftShader and a fallback font), so nothing has to be installed system-wide. The package unpacks into
// `os.tmpdir()`; this module points TMPDIR at a directory of our own before loading it, so that the unpacked
// browser (about 210 MB) lives next to the other tools and survives between runs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Directory that holds the unpacked browser. Override with MARKETLAB_BROWSER_DIR. */
export function browserDir() {
  if (process.env.MARKETLAB_BROWSER_DIR) return resolve(process.env.MARKETLAB_BROWSER_DIR);
  if (process.env.DASH_HOME) return join(process.env.DASH_HOME, "tools", "chromium-headless");
  return resolve(here, "..", "node_modules", ".cache", "chromium-headless");
}

/**
 * Unpacks the browser on first use and returns what is needed to launch it.
 * @returns {Promise<{ executablePath: string, args: string[], env: Record<string, string>, dir: string }>}
 */
export async function prepareBrowser() {
  const dir = browserDir();
  mkdirSync(dir, { recursive: true });
  process.env.TMPDIR = dir;
  const { default: chromium, inflate } = await import("@sparticuz/chromium");
  const binDir = resolve(here, "..", "node_modules", "@sparticuz", "chromium", "bin");
  const executablePath = await chromium.executablePath(binDir);
  // Outside its usual serverless runtime the package skips its bundle of shared libraries; unpack it by hand.
  await inflate(join(binDir, "al2023.tar.br"));
  const libDir = join(dir, "al2023", "lib");
  // The bundled fontconfig file points at fixed system paths; write one that points at the unpacked fallback font.
  const fontConfDir = join(dir, "fontconfig");
  mkdirSync(fontConfDir, { recursive: true });
  writeFileSync(
    join(fontConfDir, "fonts.conf"),
    `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n` +
      `  <dir>${join(dir, "fonts", "fonts")}</dir>\n  <cachedir>${join(dir, "fonts-cache")}</cachedir>\n` +
      `  <config></config>\n</fontconfig>\n`,
  );
  const env = {
    ...process.env,
    TMPDIR: dir,
    HOME: process.env.HOME ?? dir,
    FONTCONFIG_PATH: fontConfDir,
    FONTCONFIG_FILE: join(fontConfDir, "fonts.conf"),
    LD_LIBRARY_PATH: [libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":"),
  };
  return { executablePath, args: chromium.args, env, dir };
}

/**
 * Launches the headless browser and returns a persistent context.
 *
 * @param {object} [options]
 * @param {string[]} [options.extraArgs] extra Chromium switches
 * @param {{ width: number, height: number }} [options.viewport]
 * @param {number} [options.deviceScaleFactor]
 * @param {string} [options.locale] BCP 47 tag reported by the browser (`es-ES` by default). It must always be
 *   set: left to itself, this build derives an invalid tag from the POSIX locale of the machine.
 * @param {boolean} [options.multiProcess] drop the single-process switches of the serverless defaults, so the
 *   renderer, the GPU work and the browser run in separate processes as they do on a desktop
 * @param {boolean} [options.isolated] keep site isolation on, so a page served with the cross-origin isolation
 *   headers gets a 5 µs `performance.now()` instead of a 100 µs one (the benchmark needs it)
 * The caller must `await close()`: it closes the browser and removes its temporary profile.
 */
export async function launchBrowser({ extraArgs = [], viewport, deviceScaleFactor = 1, locale = "es-ES", multiProcess = false, isolated = false } = {}) {
  const { chromium: playwright } = await import("playwright-core");
  const prepared = await prepareBrowser();
  const profile = mkdtempSync(join(prepared.dir, "profile-"));
  const dropped = new Set(multiProcess ? ["--single-process", "--no-zygote", "--in-process-gpu"] : []);
  if (isolated) for (const arg of ["--disable-web-security", "--disable-site-isolation-trials"]) dropped.add(arg);
  const keep = (arg) => !dropped.has(arg) && !(isolated && arg.startsWith("--disable-features="));
  const context = await playwright.launchPersistentContext(profile, {
    executablePath: prepared.executablePath,
    args: [...prepared.args.filter(keep), ...extraArgs],
    env: prepared.env,
    headless: true,
    viewport: viewport ?? null,
    deviceScaleFactor,
    locale,
  });
  const close = async () => {
    try {
      await context.close();
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  };
  return { context, close, prepared, profile };
}

/** Parses `--name value` and `--flag` command-line arguments. */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[name] = true;
    else {
      out[name] = next;
      i++;
    }
  }
  return out;
}
