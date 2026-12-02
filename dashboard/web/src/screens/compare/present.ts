// How the screen writes its figures: the label of a window, durations, prices split for the ladder and the tape,
// and the values of the measures in their units.

import type { Formatters, Translate } from "../../i18n";
import type { MessageKey } from "../../i18n";
import { MEASURE_UNITS, type MeasureId } from "./measures";
import type { HelloMessage } from "../../core/protocol";
import { clockOf, compareOfHello, parseWindowToken } from "./spans";

/** `21-sep 12Z` (Spanish) or `21 Sep 12Z` (English); the token itself when it is not one. */
export function windowLabel(token: string | null | undefined, t: Translate): string {
  const parts = parseWindowToken(token ?? undefined);
  if (!parts) return token ?? "";
  return t("compare.window.label", { day: parts.day, month: t(`compare.month.${parts.month}` as MessageKey), hour: String(parts.hour).padStart(2, "0") });
}

/**
 * The label of a comparison session in the language of the page, from its `hello` (window, span and seed):
 * `21-sep 12Z · real frente a simulado · 00:10:00–00:25:00 · semilla 103`; null for any other session. The `name`
 * the server gives a comparison has no words (protocol §6.2) and is not shown.
 */
export function compareSessionLabel(hello: HelloMessage | null, t: Translate): string | null {
  const compare = compareOfHello(hello);
  if (!hello || !compare) return null;
  const spec = hello.session.spec;
  const window = typeof spec?.window === "string" ? spec.window : null;
  const seed = Number.isFinite(spec?.seed) ? String(spec.seed) : "–";
  return t("compare.session.label", { window: windowLabel(window, t), from: clockOf(compare.fromNs / 1e9), to: clockOf(compare.toNs / 1e9), seed });
}

/** `26 s`, `7 min 30 s`. */
export function durationLabel(seconds: number, t: Translate, fmt: Formatters): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t("compare.warming.seconds", { n: fmt.integer(s) });
  return t("compare.warming.minutes", { m: fmt.integer(Math.floor(s / 60)), s: fmt.integer(s % 60) });
}

/** A price split as the ladder and the tape show it: the leading digits muted, the last two plain. */
export function splitPrice(text: string): [string, string] {
  return text.length > 2 ? [text.slice(0, -2), text.slice(-2)] : ["", text];
}

/** A quantity of the base asset: three decimals, five below a thousandth. */
export function quantityText(value: number, fmt: Formatters): string {
  return fmt.fixed(value, Math.abs(value) > 0 && Math.abs(value) < 0.001 ? 5 : 3);
}

/** The value of a measure in its unit (a fraction is shown as a percentage); a dash when it is not known. */
export function measureText(id: MeasureId, value: number, fmt: Formatters): string {
  if (!Number.isFinite(value)) return "–";
  switch (MEASURE_UNITS[id]) {
    case "percent":
      return fmt.fixed(value * 100, 1);
    case "base":
      return fmt.compact(value, 3);
    case "bp":
      return fmt.compact(value, 2);
    case "perTrade":
      return fmt.fixed(value, 1);
    case "ratio":
      return fmt.fixed(value, 2);
  }
}

/** The unit written next to the name of a measure. */
export function measureUnit(id: MeasureId, base: string, t: Translate): string {
  switch (MEASURE_UNITS[id]) {
    case "percent":
      return t("compare.unit.percent");
    case "base":
      return base;
    case "bp":
      return t("compare.unit.bp");
    default:
      return "";
  }
}
