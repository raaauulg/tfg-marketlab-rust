#!/usr/bin/env node
// Paint time per frame of each layout of the market screen, with the synthetic source at 1× and 20× (the synthetic
// source offers 1, 5, 20 and 100×: 20× stands for «10×» from above).
//
//   node e2e/layout-paint.mjs --url http://127.0.0.1:8505/ [--seconds 20] [--warmup 10] [--width 1920 --height 1080]
//
// Measure against the production build (`vite build` + `vite preview`). Each run loads `?layout=…&speed=…&perf=1`,
// waits the warm-up, then reads the scheduler's JS time of every animation frame for `--seconds`. The browser is
// the bundled headless one; on a machine without a GPU it composites and rasterises WebGL in software, so the
// figures are an upper bound of the JS cost, not of what a desktop with a GPU shows.
import { launchBrowser, parseArgs } from "./browser.mjs";

const args = parseArgs(process.argv.slice(2));
const base = String(args.url ?? "http://127.0.0.1:8505/");
const seconds = Number(args.seconds ?? 20);
const warmup = Number(args.warmup ?? 10);
const width = Number(args.width ?? 1920);
const height = Number(args.height ?? 1080);
const layouts = ["terminal-denso", "libro-protagonista", "linea-de-tiempo"];
const speeds = [1, 20];

const pct = (sorted, p) => (sorted.length === 0 ? Number.NaN : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);
const rows = [];
for (const layout of layouts) {
  for (const speed of speeds) {
    const { context, close } = await launchBrowser({ viewport: { width, height }, multiProcess: true });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const url = new URL(base);
      url.searchParams.set("layout", layout);
      url.searchParams.set("speed", String(speed));
      url.searchParams.set("perf", "1");
      url.searchParams.set("lang", "es");
      await page.goto(url.href, { waitUntil: "load", timeout: 60_000 });
      await page.waitForTimeout(warmup * 1000);
      const samples = await page.evaluate(
        (ms) =>
          new Promise((done) => {
            const scheduler = window.__marketlabScheduler;
            const out = [];
            const end = performance.now() + ms;
            const loop = () => {
              out.push(scheduler ? scheduler.lastTotalMs : Number.NaN);
              if (performance.now() < end) requestAnimationFrame(loop);
              else done(out);
            };
            requestAnimationFrame(loop);
          }),
        seconds * 1000,
      );
      const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
      // What the source achieved meanwhile (the bar's «Fuente al día · 9,9× · retraso …»).
      const source = (await page.locator('[data-testid="source-status"]').first().innerText()).replace(/\s+/g, " ").trim();
      const row = {
        layout,
        speed,
        frames: samples.length,
        framesPerSecond: +(samples.length / seconds).toFixed(1),
        p50: +pct(sorted, 50).toFixed(2),
        p95: +pct(sorted, 95).toFixed(2),
        max: +(sorted[sorted.length - 1] ?? Number.NaN).toFixed(2),
        over16: sorted.filter((v) => v > 16.7).length,
        source,
        errors,
      };
      rows.push(row);
      console.error(JSON.stringify(row));
    } finally {
      await close();
    }
  }
}
console.log("| disposición | velocidad | fotogramas/s | JS por fotograma p50 / p95 / máx (ms) | fotogramas > 16,7 ms | fuente al final |");
console.log("|---|---|---|---|---|---|");
for (const r of rows) console.log(`| ${r.layout} | ${r.speed}× | ${r.framesPerSecond} | ${r.p50} / ${r.p95} / ${r.max} | ${r.over16} | ${r.source} |`);
