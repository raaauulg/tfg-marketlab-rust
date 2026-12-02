#!/usr/bin/env node
// Text contrast of the design tokens (WCAG 2 formula), read from src/ui/tokens.css.
//
//   node e2e/contrast.mjs        prints the table and exits with 1 if a text ink is below 4.5:1 on a surface
//
// Colours with alpha (the washes) are composited on the surface they are laid over before measuring.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../src/ui/tokens.css"), "utf8");
const tokens = new Map();
for (const match of css.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) if (!tokens.has(match[1])) tokens.set(match[1], match[2].trim());

/** Resolves a token to [r, g, b, a] (0–255, alpha 0–1), following `var(--x)`. */
function colour(name) {
  let value = tokens.get(name);
  for (let i = 0; i < 5 && value?.startsWith("var("); i++) value = tokens.get(value.slice(6, -1));
  if (!value) throw new Error(`unknown token --${name}`);
  if (value.startsWith("#")) return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)).concat(1);
  const rgba = value.match(/rgba?\(([^)]+)\)/);
  if (!rgba) throw new Error(`--${name} is not a colour: ${value}`);
  const parts = rgba[1].split(",").map((part) => Number.parseFloat(part));
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}
const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const luminance = (rgb) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
export function ratio(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const surfaces = {
  plane: colour("plane"),
  "surface-0": colour("surface-0"),
  "surface-1": colour("surface-1"),
  "surface-2": colour("surface-2"),
  "surface-3": colour("surface-3"),
  "accent-wash": over(colour("accent-wash"), colour("surface-1")),
  "warning-surface": colour("status-warning-surface"),
  "warning-wash": over(colour("status-warning-wash"), colour("surface-1")),
  "accent-mark": over(colour("accent-mark"), over(colour("accent-faint"), colour("surface-1"))),
};
const inks = ["ink-1", "ink-2", "ink-3", "accent-ink", "accent-ink-hover"];
/** Inks that never sit on a surface (so the pair is printed in brackets and not checked). */
const UNUSED = { "accent-mark": ["ink-2", "ink-3", "accent-ink", "accent-ink-hover"] };
let worst = Infinity;
const lines = [`ink               ${Object.keys(surfaces).map((s) => s.padStart(16)).join("")}`];
for (const ink of inks) {
  const cells = Object.entries(surfaces).map(([name, surface]) => {
    const value = ratio(colour(ink), surface);
    if (UNUSED[name]?.includes(ink)) return `(${value.toFixed(2)})`.padStart(16);
    worst = Math.min(worst, value);
    return value.toFixed(2).padStart(16);
  });
  lines.push(`${ink.padEnd(18)}${cells.join("")}`);
}
const chips = [
  ["plane on ink-1", ratio(colour("plane"), colour("ink-1"))],
  ["plane on status-warning", ratio(colour("plane"), colour("status-warning"))],
  ["plane on accent", ratio(colour("plane"), colour("accent"))],
];
for (const [label, value] of chips) {
  worst = Math.min(worst, value);
  lines.push(`${label.padEnd(26)}${value.toFixed(2)}`);
}
lines.push("non-text marks on surface-0 (3:1):");
for (const mark of ["side-bid", "side-ask", "accent", "status-good", "status-warning", "status-serious", "status-critical", "series-muted"]) {
  lines.push(`  ${mark.padEnd(18)}${ratio(colour(mark), surfaces["surface-0"]).toFixed(2)}`);
}
console.log(lines.join("\n"));
console.log(`lowest text contrast: ${worst.toFixed(2)}`);
process.exit(worst >= 4.5 ? 0 : 1);
