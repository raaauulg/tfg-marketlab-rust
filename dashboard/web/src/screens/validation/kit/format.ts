// Figures of the results as the screens write them: the decimals the documents publish, intervals and ranges, counts,
// qualifiers and units, in the conventions of the interface language (the formatters of `i18n/format.ts`).

import type { Datum, Estimate, Interval, UnitId } from "../../../data/results";
import { translate, type Formatters, type MessageKey, type Translate } from "../../../i18n";

/** Decimals of a figure as published (0.443 → 3, 15.72 → 2, 8670 → 0), at most `max`. */
export function decimalsOf(value: number, max = 4): number {
  if (!Number.isFinite(value) || Number.isInteger(value)) return 0;
  for (let d = 1; d <= max; d += 1) {
    if (Math.abs(Math.round(value * 10 ** d) / 10 ** d - value) < 1e-9 * Math.max(1, Math.abs(value))) return d;
  }
  return max;
}

/** A figure with the decimals it was published with (or `decimals`). */
export function num(fmt: Formatters, value: number, decimals = decimalsOf(value)): string {
  return fmt.fixed(value, decimals);
}

/** A figure with a plus sign when it is above zero (`+6,04`, `−1,36`, `0`). */
export function signed(fmt: Formatters, value: number, decimals = decimalsOf(value)): string {
  return fmt.signed(value, decimals);
}

/** A confidence interval: `[0,428; 0,455]` (the same separator in both languages, as the approved design writes it). */
export function interval(fmt: Formatters, ci: Interval, decimals?: number): string {
  const d = decimals ?? Math.max(decimalsOf(ci[0]), decimalsOf(ci[1]));
  return `[${fmt.fixed(ci[0], d)}; ${fmt.fixed(ci[1], d)}]`;
}

/** A range of values: `0,73–0,81`. */
export function range(fmt: Formatters, r: Interval, decimals?: number): string {
  const d0 = decimals ?? decimalsOf(r[0]);
  const d1 = decimals ?? decimalsOf(r[1]);
  return `${fmt.fixed(r[0], d0)}–${fmt.fixed(r[1], d1)}`;
}

/** A point estimate with its interval when it has one. */
export function estimate(fmt: Formatters, e: Estimate, decimals?: number): string {
  const d = decimals ?? decimalsOf(e.value);
  return e.ci95 ? `${fmt.fixed(e.value, d)} ${interval(fmt, e.ci95, d)}` : fmt.fixed(e.value, d);
}

/** Decimals for a P&L figure: one below 100 in size (`−47,5`), none above (`−1303`). */
export const pnlDecimals = (value: number): number => (Math.abs(value) < 100 ? 1 : 0);

const QUALIFIER: Record<NonNullable<Datum["qualifier"]>, string> = { approx: "≈ ", lt: "< ", gt: "> ", le: "≤ ", ge: "≥ " };

/** Units written without a label (the figure says it all) and units glued to the figure (`8×`). */
const BARE_UNITS = new Set<UnitId>(["dimensionless", "fraction", "count", "rank"]);
const GLUED_UNITS = new Set<UnitId>(["times"]);

/** The unit after a figure: «» for a bare one, «×» glued, « pb» otherwise (labels from the results content). */
export function unitSuffix(text: (key: string) => string, unit: UnitId): string {
  if (BARE_UNITS.has(unit)) return "";
  const label = text(`common.unit.${unit}`);
  return GLUED_UNITS.has(unit) ? label : ` ${label}`;
}

/** The core of a datum without its unit: a value, a range or a count, with its qualifier and interval. */
export function datumCore(t: Translate, fmt: Formatters, datum: Datum, decimals?: number): string {
  const q = datum.qualifier ? QUALIFIER[datum.qualifier] : "";
  if (datum.count) return q + t("res.count", { count: fmt.integer(datum.count.count), total: fmt.integer(datum.count.total) });
  if (datum.range) return q + range(fmt, datum.range);
  if (datum.value === null) return "";
  const value = fmt.fixed(datum.value, Math.max(decimals ?? 0, decimalsOf(datum.value)));
  return q + (datum.ci95 ? `${value} ${interval(fmt, datum.ci95)}` : value);
}

/**
 * The decimals of a group of plain values written together (`0,699 / 0,983 / 1,110 / 0,036`): the published tables
 * give such a group one precision, and the data keep numbers, which drop trailing zeros (1.110 → 1.11). When most of
 * the group carries the same, largest number of decimals, the others are written with it too; a group of mixed
 * precision in its source (`0,53 / 3,4 / 22`) is left as it is.
 */
function sharedDecimals(data: readonly Datum[]): number | undefined {
  const plain = data.filter((d) => d.value !== null && !d.range && !d.count && !d.ci95).map((d) => decimalsOf(d.value as number));
  if (plain.length < 2) return undefined;
  const most = Math.max(...plain);
  return plain.filter((n) => n === most).length * 2 > plain.length ? most : undefined;
}

/** Several data in one cell: those with the same unit share it (`0,699 / 0,983 / 1,110 pb`), groups go apart with «·». */
export function dataText(
  t: Translate,
  text: (key: string) => string,
  fmt: Formatters,
  data: readonly Datum[],
): string {
  const groups: { unit: UnitId; data: Datum[]; counts: boolean }[] = [];
  for (const datum of data) {
    if (datumCore(t, fmt, datum) === "") continue;
    const counts = datum.count !== null;
    const last = groups[groups.length - 1];
    if (last && last.unit === datum.unit && !counts && !last.counts && datum.unit !== "count") last.data.push(datum);
    else groups.push({ unit: datum.unit, data: [datum], counts });
  }
  return groups
    .map((g) => {
      const decimals = sharedDecimals(g.data);
      return g.data.map((d) => datumCore(t, fmt, d, decimals)).join(" / ") + (g.counts ? "" : unitSuffix(text, g.unit));
    })
    .join(" · ");
}

/**
 * «21 sep», «16 Oct 2026» from an ISO date («2026-09-21…»): the day and the month with the abbreviations of the
 * rest of the interface (`compare.month.<n>`, «21-sep 12Z» in the windows), not those of the browser's locale data,
 * which vary between versions («sept», «Sept»).
 */
export function shortDate(lang: "es" | "en", iso: string, withYear = false): string {
  const [year, month, day] = iso.slice(0, 10).split("-").map(Number);
  const text = `${day} ${translate(lang, `compare.month.${month}` as MessageKey)}`;
  return withYear ? `${text} ${year}` : text;
}

/** «16 oct – 7 nov 2026» from two ISO dates, in the interface language. */
export function period(lang: "es" | "en", from: string, to: string, withYear = true): string {
  return `${shortDate(lang, from)} – ${shortDate(lang, to, withYear)}`;
}

/** Percentage of a fraction with one decimal: `0,446 → 44,7 %`. */
export function percent(fmt: Formatters, fraction: number, decimals = 1): string {
  return `${fmt.fixed(fraction * 100, decimals)} %`;
}

/** An ordinal: «3.º» / «3.ª» in Spanish (masculine for a place, feminine for a strategy), «3rd» in English. */
export function ordinal(lang: "es" | "en", n: number, feminine = false): string {
  if (lang === "es") return `${n}.${feminine ? "ª" : "º"}`;
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}
