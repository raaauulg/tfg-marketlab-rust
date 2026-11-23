#!/usr/bin/env node
// Checks that the typeface bundled with the application covers the characters the interface needs.
//
//   node e2e/glyphs.mjs [--chars "…"] [--dist <dir>] [--shot <png> --url http://127.0.0.1:8502] [--font <woff2>]
//
// For every character it reads the character maps of the bundled font files (`dist/assets/*.woff2`) and the
// `unicode-range` of each `@font-face` in the built stylesheet, and reports the subset that would serve it. A
// character no subset serves falls back to whatever typeface the reader's system has. With --shot it also
// renders a specimen in the application's typeface, to look at, and asks the browser which typeface it used
// for every character. With --font it checks one font file instead of the build (to evaluate a candidate).
// --dist names the build to check (default `dist/` next to this directory).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { launchBrowser, parseArgs } from "./browser.mjs";

const DEFAULT_CHARS = ["−", "–", "→", "≈", "≥", "≤", "√", "Δ", "ρ", "τ", "μ", "σ", "θ", "̂", "▲", "▼", "«", "»", " ", "·", "±", "×", "…", "µ"];
const NAMES = { "̂": "U+0302 (combining circumflex, as in θ̂)", " ": "U+202F (narrow no-break space)" };

const args = parseArgs(process.argv.slice(2));
const chars = typeof args.chars === "string" ? [...args.chars] : DEFAULT_CHARS;
const assets = typeof args.dist === "string"
  ? resolve(String(args.dist), "assets")
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "assets");

/** Code points mapped by the `cmap` table of a WOFF2 file. */
function codePoints(file) {
  const bytes = readFileSync(file);
  if (bytes.toString("latin1", 0, 4) !== "wOF2") throw new Error(`${file}: not a WOFF2 file`);
  const numTables = bytes.readUInt16BE(12);
  const compressedSize = bytes.readUInt32BE(20);
  let at = 48;
  const base128 = () => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const b = bytes[at++];
      value = value * 128 + (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return value;
  };
  let offset = 0;
  let cmapAt = -1;
  for (let i = 0; i < numTables; i++) {
    const flags = bytes[at++];
    const tag = flags & 0x3f;
    const version = flags >> 6;
    if (tag === 63) at += 4;
    const origLength = base128();
    // glyf (10) and loca (11) are transformed with version 0; every other table with a version other than 0.
    const transformed = tag === 10 || tag === 11 ? version === 0 : version !== 0;
    const length = transformed ? base128() : origLength;
    if (tag === 0) cmapAt = offset;
    offset += length;
  }
  const data = brotliDecompressSync(bytes.subarray(at, at + compressedSize));
  const cmap = data.subarray(cmapAt);
  const out = new Set();
  const subtables = cmap.readUInt16BE(2);
  for (let i = 0; i < subtables; i++) {
    const sub = cmap.subarray(cmap.readUInt32BE(8 + i * 8));
    const format = sub.readUInt16BE(0);
    if (format === 4) {
      const segments = sub.readUInt16BE(6) / 2;
      for (let s = 0; s < segments; s++) {
        const end = sub.readUInt16BE(14 + s * 2);
        const start = sub.readUInt16BE(16 + segments * 2 + s * 2);
        const delta = sub.readInt16BE(16 + segments * 4 + s * 2);
        const rangeAt = 16 + segments * 6 + s * 2;
        const rangeOffset = sub.readUInt16BE(rangeAt);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          const glyph = rangeOffset === 0 ? (c + delta) & 0xffff : sub.readUInt16BE(rangeAt + rangeOffset + (c - start) * 2);
          if (glyph !== 0) out.add(c);
        }
      }
    } else if (format === 12) {
      const groups = sub.readUInt32BE(12);
      for (let g = 0; g < groups; g++) {
        const start = sub.readUInt32BE(16 + g * 12);
        const end = sub.readUInt32BE(20 + g * 12);
        for (let c = start; c <= end; c++) out.add(c);
      }
    }
  }
  return out;
}

/** `@font-face` rules of the built stylesheet: font file and the code point ranges it is used for. */
function fontFaces() {
  const css = readdirSync(assets).filter((name) => name.endsWith(".css")).map((name) => readFileSync(join(assets, name), "utf8")).join("\n");
  const faces = [];
  for (const [, body] of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const file = /url\(([^)]+\.woff2)\)/.exec(body)?.[1]?.replace(/^.*\//, "").replace(/["']/g, "");
    const ranges = (/unicode-range:([^;}]*)/.exec(body)?.[1] ?? "U+0-10FFFF").split(",").map((range) => {
      const [lo, hi] = range.trim().replace(/^U\+/i, "").split("-");
      return lo.includes("?") ? [parseInt(lo.replace(/\?/g, "0"), 16), parseInt(lo.replace(/\?/g, "F"), 16)] : [parseInt(lo, 16), parseInt(hi ?? lo, 16)];
    });
    if (file) faces.push({ file, ranges, covered: codePoints(join(assets, file)) });
  }
  return faces;
}

const faces = typeof args.font === "string"
  ? [{ file: String(args.font).replace(/^.*\//, ""), ranges: [[0, 0x10ffff]], covered: codePoints(resolve(String(args.font))) }]
  : fontFaces();
let missing = 0;
for (const char of chars) {
  const code = char.codePointAt(0);
  const serving = faces.filter((face) => face.ranges.some(([lo, hi]) => code >= lo && code <= hi) && face.covered.has(code));
  const inSomeFile = faces.filter((face) => face.covered.has(code));
  const label = NAMES[char] ?? `${char}  U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  if (serving.length > 0) console.log(`ok       ${label}  ←  ${serving.map((face) => face.file.replace(/-[^-]+\.woff2$/, "")).join(", ")}`);
  else {
    missing++;
    const why = inSomeFile.length > 0 ? `glyph present in ${inSomeFile[0].file} but outside its unicode-range` : "no bundled file has the glyph";
    console.log(`MISSING  ${label}  (${why})`);
  }
}
console.log(`${chars.length - missing} of ${chars.length} characters are served by the bundled typeface`);

if (typeof args.shot === "string") {
  const { context, close } = await launchBrowser({ viewport: { width: 1100, height: 240 } });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(String(args.url ?? "http://127.0.0.1:8502") + "/?paused=1", { waitUntil: "load" });
    await page.evaluate((specimen) => {
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;inset:0;z-index:99999;background:var(--surface-1);color:var(--ink-1);font:24px var(--font-sans);padding:24px;line-height:1.8;white-space:pre-wrap";
      box.textContent = specimen;
      document.body.appendChild(box);
      return document.fonts.ready.then(() => undefined);
    }, `${chars.filter((c) => c !== "̂" && c !== " ").join("  ")}  θ̂\n84 887,20   −0,6 pb   ≈ 1,8 BTC   ρ = 0,941   √Δt   μ ± σ   « bid » → « ask »   ▲ 0,120   ▼ 0,015`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: resolve(args.shot) });
    console.log(resolve(args.shot));
    // Which typeface the browser really drew each character with (the combining mark is probed on a theta, the narrow space between two digits).
    await page.evaluate((list) => {
      const probe = document.createElement("div");
      probe.id = "glyph-probe";
      probe.style.cssText = "position:fixed;left:0;top:0;font:24px var(--font-sans)";
      for (const char of list) {
        const span = document.createElement("span");
        span.textContent = char === "\u0302" ? "\u03b8\u0302" : char === "\u202f" ? "1\u202f1" : char;
        probe.appendChild(span);
      }
      document.body.appendChild(probe);
    }, chars);
    const cdp = await context.newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument");
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "#glyph-probe > span" });
    for (let i = 0; i < nodeIds.length; i++) {
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId: nodeIds[i] });
      const label = NAMES[chars[i]] ?? chars[i];
      console.log(`drawn    ${label}  with  ${fonts.map((font) => `${font.familyName} (${font.isCustomFont ? "bundled" : "system"}, ${font.glyphCount} glyphs)`).join(" + ") || "nothing"}`);
    }
  } finally {
    await close();
  }
}
process.exit(missing > 0 ? 1 : 0);
