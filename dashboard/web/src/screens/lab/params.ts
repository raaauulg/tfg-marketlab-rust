// The parameter catalog of the Laboratorio turned into controls: sections in the order of the plan (§6), the
// scale of each slider, the checks the page can make before asking the server, and the overrides a `respec`
// carries (protocol §3.1).
//
// Values travel in the units of the catalog (`unit` of each entry); the page only converts them when it paints.

import type { ParamSpec } from "../../core/api";

/** Sections of the parameter panel, in the order of the plan. */
export const SECTION_IDS = ["population", "intensity", "latency", "mm", "fees", "general", "other"] as const;
export type SectionId = (typeof SECTION_IDS)[number];

/** Group names the catalog may use for each section. */
const SECTION_ALIASES: Record<string, SectionId> = {
  population: "population",
  intensity: "intensity",
  intensities: "intensity",
  latency: "latency",
  latencies: "latency",
  mm: "mm",
  market_makers: "mm",
  makers: "mm",
  fees: "fees",
  fee: "fees",
  general: "general",
  seed: "general",
  desk: "general",
  window: "general",
};

export function sectionOf(spec: ParamSpec): SectionId {
  const group = spec.group.toLowerCase();
  if (group in SECTION_ALIASES) return SECTION_ALIASES[group];
  const prefix = spec.id.split(".")[0].toLowerCase();
  return SECTION_ALIASES[prefix] ?? "other";
}

export interface Section {
  id: SectionId;
  params: ParamSpec[];
}

/** The catalog by section, in the order of the plan; empty sections are left out. */
export function sectionsOf(catalog: readonly ParamSpec[]): Section[] {
  const out = new Map<SectionId, ParamSpec[]>();
  for (const spec of catalog) {
    const id = sectionOf(spec);
    if (!out.has(id)) out.set(id, []);
    out.get(id)!.push(spec);
  }
  return SECTION_IDS.filter((id) => out.has(id)).map((id) => ({ id, params: out.get(id)! }));
}

const TIME_UNITS = new Set(["ns", "us", "µs", "ms", "s"]);

/** Whether a control moves on a logarithmic scale: times that span more than a decade (latencies). */
export function isLogScale(spec: ParamSpec): boolean {
  const [lo, hi] = spec.ui;
  if (spec.scale === "log") return lo > 0;
  if (spec.scale === "linear") return false;
  return lo > 0 && hi / lo >= 20 && TIME_UNITS.has(spec.unit ?? "");
}

/** Position of a value along the slider, 0 to 1 (clamped). */
export function positionOf(spec: ParamSpec, value: number): number {
  const [lo, hi] = spec.ui;
  if (!(hi > lo) || !Number.isFinite(value)) return 0;
  const p = isLogScale(spec) ? Math.log(value / lo) / Math.log(hi / lo) : (value - lo) / (hi - lo);
  return Math.min(1, Math.max(0, p));
}

/** Step of a control: the catalog's, or 1 for integers and a hundredth of the range otherwise. */
export function stepOf(spec: ParamSpec): number {
  if (typeof spec.step === "number" && spec.step > 0) return spec.step;
  return spec.kind === "int" ? 1 : niceStep((spec.ui[1] - spec.ui[0]) / 100);
}

function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const base = 10 ** exponent;
  const mantissa = raw / base;
  return (mantissa < 1.5 ? 1 : mantissa < 3.5 ? 2 : mantissa < 7.5 ? 5 : 10) * base;
}

/** Decimals shown for a control: those of its step. */
export function decimalsOf(spec: ParamSpec): number {
  const step = stepOf(spec);
  if (step >= 1) return 0;
  return Math.min(6, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
}

/** Rounds a value to the step of its control (from the bottom of the range) and keeps it inside the range. */
export function snap(spec: ParamSpec, value: number): number {
  const [lo, hi] = spec.ui;
  const step = stepOf(spec);
  const snapped = lo + Math.round((value - lo) / step) * step;
  const clamped = Math.min(hi, Math.max(lo, snapped));
  const decimals = decimalsOf(spec);
  return spec.kind === "int" ? Math.round(clamped) : Number(clamped.toFixed(Math.max(decimals, 0) + 2));
}

/** The value at a position of the slider, snapped to the step. */
export function valueAt(spec: ParamSpec, position: number): number {
  const [lo, hi] = spec.ui;
  const p = Math.min(1, Math.max(0, position));
  const raw = isLogScale(spec) ? lo * (hi / lo) ** p : lo + (hi - lo) * p;
  return snap(spec, raw);
}

/** Whether a value lies outside the calibrated domain of its parameter. */
export function isOutside(spec: ParamSpec, value: number): boolean {
  const domain = spec.calibrated;
  return domain !== undefined && Number.isFinite(value) && (value < domain[0] || value > domain[1]);
}

/** What the page can tell about a value before asking the server; null when it sees nothing wrong. */
export type LocalError = { key: "notNumber" } | { key: "range"; lo: number; hi: number } | { key: "integer" } | { key: "fixed" };

export function localError(spec: ParamSpec, value: number): LocalError | null {
  if (!Number.isFinite(value)) return { key: "notNumber" };
  if (spec.fixed && value !== spec.default) return { key: "fixed" };
  if (spec.kind === "int" && !Number.isInteger(value)) return { key: "integer" };
  const [lo, hi] = spec.ui;
  if (value < lo - 1e-12 || value > hi + 1e-12) return { key: "range", lo, hi };
  return null;
}

/** Values of every parameter: the overrides given, the defaults for the rest. */
export function valuesOf(catalog: readonly ParamSpec[], overrides: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const spec of catalog) {
    const given = overrides[spec.id];
    out[spec.id] = typeof given === "number" ? given : spec.default;
  }
  return out;
}

/** The overrides of a set of values: the parameters that differ from the preset (fixed ones never travel). */
export function overridesOf(catalog: readonly ParamSpec[], values: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const spec of catalog) {
    const value = values[spec.id];
    if (spec.fixed || value === undefined || value === spec.default) continue;
    out[spec.id] = value;
  }
  return out;
}

/** Number of parameters whose value differs between two sets. */
export function differences(catalog: readonly ParamSpec[], a: Record<string, number>, b: Record<string, number>): number {
  let n = 0;
  for (const spec of catalog) if ((a[spec.id] ?? spec.default) !== (b[spec.id] ?? spec.default)) n++;
  return n;
}

/** The control message that rebuilds the session with a set of overrides (protocol §3.1). */
export function respecMessage(overrides: Record<string, number>, twin: boolean): { overrides: Record<string, number>; twin: boolean } {
  return { overrides: { ...overrides }, twin };
}
