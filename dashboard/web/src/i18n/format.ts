// Number and time formatting by language.
//
// The canvas panels format hundreds of numbers per frame, so the fixed-decimal formatter does the work by
// hand instead of calling `Intl.NumberFormat` per cell.

export type Lang = "es" | "en";

export const LANGS: readonly Lang[] = ["es", "en"];

/** BCP 47 tag used for each interface language. */
export const LOCALE: Record<Lang, string> = { es: "es-ES", en: "en-US" };

export interface Formatters {
  readonly lang: Lang;
  readonly decimalSeparator: string;
  /** Fixed number of decimals with thousands grouping: `85 012,34` in Spanish, `85,012.34` in English. */
  fixed(value: number, decimals: number): string;
  /** Integer with thousands grouping. */
  integer(value: number): string;
  /** Like `fixed`, with a plus sign for values that round above zero (`+0,27`, `−0,27`, `0,00`). */
  signed(value: number, decimals: number): string;
  /** Session time as `hh:mm:ss` plus `decimals` fractional digits, from nanoseconds. */
  clock(ns: number, decimals?: number): string;
  /** Session time as `mm:ss` (or `h:mm:ss` past the hour), from seconds; for axis labels. */
  axisTime(seconds: number): string;
  /** Short number for axes and legends: at most `digits` significant digits, no trailing zeros. */
  compact(value: number, digits?: number): string;
}

/** Narrow no-break space: the thousands separator of Spanish (`84 887,20`). */
export const NARROW_NBSP = "\u202f";

/**
 * Separators by language. They are fixed here instead of taken from `Intl`: the interface writes Spanish
 * numbers with a narrow no-break space between thousands and a decimal comma, and leaves four-digit numbers
 * ungrouped (`8500,00`); English uses a comma and a decimal point.
 */
const SEPARATORS: Record<Lang, { decimal: string; group: string; minGroupedDigits: number }> = {
  es: { decimal: ",", group: NARROW_NBSP, minGroupedDigits: 5 },
  en: { decimal: ".", group: ",", minGroupedDigits: 4 },
};

const POW10 = [1, 10, 100, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8];

function two(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function createFormatters(lang: Lang): Formatters {
  const locale = LOCALE[lang];
  const { decimal: decimalSeparator, group: groupSeparator, minGroupedDigits } = SEPARATORS[lang];

  const groupDigits = (digits: string): string => {
    if (digits.length < minGroupedDigits) return digits;
    let out = "";
    for (let end = digits.length; end > 0; end -= 3) {
      const start = Math.max(0, end - 3);
      out = out === "" ? digits.slice(start, end) : digits.slice(start, end) + groupSeparator + out;
    }
    return out;
  };

  const fixed = (value: number, decimals: number): string => {
    if (!Number.isFinite(value)) return "–";
    const scale = POW10[decimals] ?? 10 ** decimals;
    const scaled = Math.round(Math.abs(value) * scale);
    const whole = Math.floor(scaled / scale);
    const sign = value < 0 && scaled !== 0 ? "−" : "";
    if (decimals === 0) return sign + groupDigits(String(whole));
    const fraction = String(scaled - whole * scale).padStart(decimals, "0");
    return sign + groupDigits(String(whole)) + decimalSeparator + fraction;
  };

  const compactFormats = new Map<number, Intl.NumberFormat>();
  const compact = (value: number, digits = 3): string => {
    if (!Number.isFinite(value)) return "–";
    let format = compactFormats.get(digits);
    if (!format) {
      format = new Intl.NumberFormat(locale, { maximumSignificantDigits: digits, useGrouping: lang === "es" ? "min2" : "auto" });
      compactFormats.set(digits, format);
    }
    // `Intl` supplies the digits; the separators are ours.
    let out = "";
    for (const part of format.formatToParts(value)) {
      if (part.type === "group") out += groupSeparator;
      else if (part.type === "decimal") out += decimalSeparator;
      else if (part.type === "minusSign") out += "−";
      else out += part.value;
    }
    return out;
  };

  return {
    lang,
    decimalSeparator,
    fixed,
    integer: (value) => fixed(value, 0),
    signed(value, decimals) {
      const text = fixed(value, decimals);
      return value > 0 && text !== fixed(0, decimals) ? `+${text}` : text;
    },
    clock(ns, decimals = 1) {
      if (!Number.isFinite(ns)) return "–";
      const scale = POW10[decimals];
      const units = Math.floor((Math.max(0, ns) / 1e9) * scale + 1e-6);
      const totalSeconds = Math.floor(units / scale);
      const h = Math.floor(totalSeconds / 3600);
      const m = Math.floor((totalSeconds % 3600) / 60);
      const s = totalSeconds % 60;
      const base = `${two(h)}:${two(m)}:${two(s)}`;
      if (decimals === 0) return base;
      return base + decimalSeparator + String(units - totalSeconds * scale).padStart(decimals, "0");
    },
    axisTime(seconds) {
      const total = Math.max(0, Math.round(seconds));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
    },
    compact,
  };
}
