// Helpers of the end-to-end tests of «Real frente a simulado»: the server with its cache of comparison tracks
// inside a scratch directory, and what the page exposes under `?e2e=1` (`window.__mlCompare`, the runtime of
// the screen, and `window.__mlLive`, the live source).
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DASH_HOME, DEFAULTS as LIVE_DEFAULTS } from "../live/lib.mjs";

export { api, scratch, until } from "../live/lib.mjs";

export const DEFAULTS = {
  bin: LIVE_DEFAULTS.bin,
  dist: join(DASH_HOME, "tmp", "dist-compare"),
  port: Number(process.env.DASH_E2E_PORT ?? 8580),
};

/**
 * Starts `marketlab-dash serve` with its live sessions, library and cache of comparison tracks inside `dir`.
 * Resolves once it listens; `stop()` ends it (SIGTERM, then SIGKILL after 5 s).
 */
export async function startCompareServer({ bin = DEFAULTS.bin, dist = DEFAULTS.dist, port = DEFAULTS.port, dir, log = false }) {
  if (!existsSync(bin)) throw new Error(`no server binary at ${bin} (heavy cargo build --release --offline -p marketlab-dash)`);
  if (!existsSync(join(dist, "index.html"))) throw new Error(`no front end at ${dist} (npx vite build --outDir ${dist})`);
  const settings = join(dir, "dashboard.toml");
  writeFileSync(settings, [`state_dir = "${join(dir, "live")}"`, `library_dir = "${join(dir, "library")}"`, `cache_dir = "${join(dir, "cache")}"`, ""].join("\n"));
  const args = ["serve", "--addr", `127.0.0.1:${port}`, "--web", dist, "--data", settings];
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MARKETLAB_EXT: "", MARKETLAB_REPLAY_DIR: "" } });
  const stderr = [];
  child.stderr.on("data", (chunk) => {
    stderr.push(String(chunk));
    if (log) process.stderr.write(`[server] ${chunk}`);
  });
  const origin = await new Promise((done, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error(`the server did not start in 30 s: ${stderr.join("")}`)), 30_000);
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      const match = out.match(/listening on (http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        done(match[1]);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`the server exited with ${code}: ${stderr.join("")}`));
    });
  });
  const stop = () =>
    new Promise((done) => {
      if (child.exitCode !== null) return done(child.exitCode);
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      child.once("exit", (code) => {
        clearTimeout(kill);
        done(code);
      });
      child.kill("SIGTERM");
    });
  return { origin, child, stop, stderr };
}

/** What the page says of the comparison now: both stores, the touch of the ladders and of the tape's `l1`. */
export function snapshot(page) {
  return page.evaluate(() => {
    const runtime = window.__mlCompare;
    const live = window.__mlLive;
    const store = (s) =>
      s
        ? {
            nextQ: s.nextQ,
            bid: s.touch.bid.length ? s.touch.bid.last() : null,
            ask: s.touch.ask.length ? s.touch.ask.last() : null,
            bidQty: s.touch.bidQty.length ? s.touch.bidQty.last() : null,
            askQty: s.touch.askQty.length ? s.touch.askQty.last() : null,
            trades: s.trades.count,
          }
        : null;
    const ladder = (kind) => {
      const root = document.querySelector(`[data-testid="compare-ladder-${kind}"]`);
      const best = (side) => {
        const row = root?.querySelector(`[data-best="${side}"]`);
        return row ? { ticks: Number(row.getAttribute("data-ticks")), lots: Number(row.getAttribute("data-lots")) } : null;
      };
      return root ? { bid: best("bid"), ask: best("ask") } : null;
    };
    const measures = {};
    for (const row of document.querySelectorAll('[data-testid^="compare-measure-"]')) {
      measures[row.getAttribute("data-testid").slice("compare-measure-".length)] = { real: Number(row.getAttribute("data-real")), sim: Number(row.getAttribute("data-sim")) };
    }
    return {
      compare: runtime?.compare ?? null,
      invalid: runtime ? runtime.invalid().map((x) => [x[0], x[1]]) : [],
      real: store(runtime?.real),
      sim: store(runtime?.sim),
      ladder: { real: ladder("real"), sim: ladder("sim") },
      jumps: live?.source?.jumps ?? 0,
      status: live?.source?.status ?? null,
      warming: live?.source?.warming ?? null,
      seed: runtime?.hello?.session?.spec?.seed ?? null,
      measures,
    };
  });
}
