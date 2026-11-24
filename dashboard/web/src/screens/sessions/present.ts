// How the Sesiones screen words its data in the language of the page: windows, durations, sizes, the default names of
// sessions, the injections, the verification and the refusals of the server.

import type { RecordingInjection, RecordingRow } from "../../core/api";
import type { Formatters, MessageKey, Translate } from "../../i18n";
import { presetLabel } from "../../app/sessionModel";
import { windowLabel } from "../compare/present";
import { displayName, notIdenticalReasons, sizeParts, verificationOf, type VerificationView } from "./library";
import type { Refusal } from "./libraryState";

/** The window of a row as the table writes it: «21-sep 12Z», «sintética», or «–». */
export function windowShort(token: string | null | undefined, t: Translate): string {
  if (!token) return t("sessions.none");
  if (token === "synthetic") return t("sessions.window.synthetic");
  return windowLabel(token, t);
}

/** A size: «4 kB», «3,1 MB». */
export function sizeText(bytes: number, fmt: Formatters, t: Translate): string {
  const { value, decimals, unit } = sizeParts(bytes);
  return t(`sessions.size.${unit}` as MessageKey, { n: fmt.fixed(value, decimals) });
}

/** A duration as the table writes it: «04:27», «2:00:00». */
export function durationText(ns: number | null, fmt: Formatters, t: Translate): string {
  if (ns === null || !Number.isFinite(ns)) return t("sessions.none");
  return fmt.axisTime(ns / 1e9);
}

/** A horizon as the detail writes it: «6 h», «10 min», «90 s». */
export function horizonText(ns: number, fmt: Formatters, t: Translate): string {
  const s = Math.round(ns / 1e9);
  if (s >= 3600 && s % 3600 === 0) return t("sessions.new.horizonHours", { n: fmt.integer(s / 3600) });
  if (s >= 3600) return t("sessions.new.horizonHours", { n: fmt.fixed(s / 3600, 1) });
  if (s >= 60 && s % 60 === 0) return t("sessions.new.horizonMinutes", { n: fmt.integer(s / 60) });
  return t("sessions.new.horizonSeconds", { n: fmt.integer(s) });
}

/**
 * The name of a row in the language of the page. The server names a session «<label of its preset> · seed N» unless
 * it was given a name: that default name is written again with the dictionary's label of the preset and «semilla N».
 */
export function rowName(row: RecordingRow, t: Translate): string {
  const name = displayName(row);
  const match = /^(.*) · seed (\d+)$/.exec(name);
  const preset = row.preset ?? row.session?.preset;
  if (match && typeof preset === "string" && String(row.seed ?? row.session?.seed) === match[2]) {
    return t("sessions.default.name", { preset: presetLabel(preset, match[1], t), seed: match[2] });
  }
  return name;
}

/** Duration of an injection: «10 s», «2 min 10 s». */
function spanText(ns: number, fmt: Formatters, t: Translate): string {
  const s = Math.round(ns / 1e9);
  if (s < 60) return t("sessions.new.horizonSeconds", { n: fmt.integer(s) });
  if (s % 60 === 0) return t("sessions.new.horizonMinutes", { n: fmt.integer(s / 60) });
  return `${t("sessions.new.horizonMinutes", { n: fmt.integer(Math.floor(s / 60)) })} ${t("sessions.new.horizonSeconds", { n: fmt.integer(s % 60) })}`;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : Number.NaN);

/** An injection of the action log, in words (its instant is written apart). */
export function injectionText(injection: RecordingInjection, fmt: Formatters, t: Translate): string {
  switch (injection.kind) {
    case "large_order": {
      const side = t(num(injection.side) < 0 ? "sessions.injection.sell" : "sessions.injection.buy");
      const qty = fmt.compact(num(injection.qty_base), 4);
      const limit = num(injection.limit_price);
      if (Number.isFinite(limit)) {
        // Absolute ticks of 0,01 USDT (protocol §7.1).
        return t("sessions.injection.large_order.limit", { side, qty, price: fmt.fixed(limit * 0.01, 2) });
      }
      return t("sessions.injection.large_order.market", { side, qty });
    }
    case "cancel":
    case "cancel_all":
      return t(`sessions.injection.${injection.kind}`, { n: fmt.integer(num(injection.orders) || 0) });
    case "perp_shock": {
      const bp = fmt.signed(num(injection.bp), Number.isInteger(num(injection.bp)) ? 0 : 1);
      const duration = num(injection.duration_ns);
      return Number.isFinite(duration) && duration > 0
        ? t("sessions.injection.perp_shock.timed", { bp, duration: spanText(duration, fmt, t) })
        : t("sessions.injection.perp_shock", { bp });
    }
    case "liquidity_withdrawal": {
      const groups = Array.isArray(injection.groups) ? injection.groups.map(String).join(", ") : "";
      return t("sessions.injection.liquidity_withdrawal", { pct: fmt.integer(num(injection.fraction) * 100), groups, duration: spanText(num(injection.duration_ns), fmt, t) });
    }
    default:
      return t("sessions.injection.other", { kind: injection.kind });
  }
}

/** The word of a verification in the table. */
export function verificationWord(view: VerificationView, fmt: Formatters, t: Translate): string {
  switch (view.kind) {
    case "identical":
      return t("sessions.verify.identical");
    case "reproducible":
      return t("sessions.verify.reproducible");
    case "running":
      return t("sessions.verify.running", { pct: fmt.integer(Math.floor((view.progress ?? 0) * 100)) });
    case "unverified":
      return t("sessions.verify.unverified");
    case "mismatch":
      return t("sessions.verify.mismatch");
    case "error":
      return t("sessions.verify.error");
    case "unreadable":
      return t("sessions.verify.unreadable");
    case "none":
      return t("sessions.verify.none");
  }
}

/** Why there is nothing to verify, for a title. */
export function verificationReason(view: VerificationView, t: Translate): string | undefined {
  if (view.kind === "error" && view.message) return t("sessions.detail.verifyError", { message: view.message });
  if (!view.reason) return undefined;
  const key = `sessions.verify.reason.${view.reason}`;
  return key in REASONS ? t(key as MessageKey) : undefined;
}

const REASONS = {
  "sessions.verify.reason.real": true,
  "sessions.verify.reason.compare": true,
  "sessions.verify.reason.no_hashes": true,
  "sessions.verify.reason.unreadable": true,
};

/** «a, b y c»: a list in the language of the page. */
export function listText(items: readonly string[], t: Translate): string {
  if (items.length <= 1) return items.join("");
  const last = items[items.length - 1];
  // Spanish writes «e» for «y» before a word that starts with the sound «i» («mesa e inyecciones»).
  const and = t("sessions.list.and") === " y " && /^h?i(?![aeiouáéíóú])/i.test(last) ? " e " : t("sessions.list.and");
  return `${items.slice(0, -1).join(t("sessions.list.comma"))}${and}${last}`;
}

/** Why a reproducible recording is not «identical to v1.0», as one sentence. */
export function notIdenticalSentence(row: RecordingRow, t: Translate): string {
  if (row.experimental === true) return t("sessions.detail.verifyNotIdenticalExperimental");
  const reasons = notIdenticalReasons(row);
  if (reasons.includes("model")) return t("sessions.detail.verifyNotIdenticalModel");
  if (reasons.includes("spec")) return t("sessions.detail.verifyNotIdenticalSpec");
  const things = reasons.filter((reason): reason is "desk" | "injections" | "params" => reason === "desk" || reason === "injections" || reason === "params");
  return t("sessions.detail.verifyNotIdentical", { reasons: listText(things.map((reason) => t(`sessions.detail.verifyReason.${reason}`)), t) });
}

/** The sentence of the detail that says what the verification found and, when reproducible, why it is not identical. */
export function verificationSentence(row: RecordingRow, fmt: Formatters, t: Translate): string {
  const view = verificationOf(row);
  switch (view.kind) {
    case "identical":
      return t("sessions.detail.verifyIdentical", { reference: view.reference ?? t("sessions.none") });
    case "reproducible":
      return `${t("sessions.detail.verifyReproducible")} ${notIdenticalSentence(row, t)}`;
    case "running":
      return t("sessions.detail.verifyProgress", { pct: fmt.integer(Math.floor((view.progress ?? 0) * 100)) });
    case "mismatch":
      return t("sessions.detail.verifyMismatch", { n: fmt.integer((row.verification?.rows ?? []).filter((r) => r.ok === false).length) });
    case "error":
      return t("sessions.detail.verifyError", { message: view.message ?? "" });
    case "unverified":
      return t("sessions.detail.verifyNever");
    case "none":
    case "unreadable":
      return verificationReason(view, t) ?? "";
  }
}

/** A refusal of the server in words: by its code, else the server's own text. */
export function refusalText(refusal: Refusal, fmt: Formatters, t: Translate, name?: string): string {
  switch (refusal.code) {
    case "exists":
    case "bad_name":
    case "not_found":
    case "not_applicable":
    case "offline":
      return t(`sessions.error.${refusal.code}`);
    case "too_large": {
      const max = typeof refusal.data?.max_bytes === "number" ? refusal.data.max_bytes : null;
      return max !== null ? t("sessions.error.too_large", { max: sizeText(max, fmt, t) }) : t("sessions.error.too_large_unknown");
    }
    case "unreadable":
      // The server's reason may start with the same words the sentence already says.
      return t("sessions.error.unreadable", { reason: refusal.error.replace(/^not a complete recording:\s*/i, "") });
    case "busy": {
      const other = typeof refusal.data?.name === "string" ? refusal.data.name : null;
      return other && other !== name ? t("sessions.error.busy", { name: other }) : t("sessions.error.busySelf");
    }
    case "max_live": {
      const max = typeof refusal.data?.max_live === "number" ? refusal.data.max_live : null;
      return max !== null ? t("sessions.error.max_live", { n: fmt.integer(max) }) : t("sessions.error.max_live_unknown");
    }
    case "bad_request":
      return t("sessions.error.bad_request", { reason: refusal.error });
    default:
      return t("sessions.error.other", { reason: refusal.error });
  }
}

/** «hoy», «ayer», «el 21-sep»: when a recording was written, for «grabada …». */
export function recordedWhen(modifiedS: number | undefined, now: Date, t: Translate): string | null {
  if (typeof modifiedS !== "number" || !Number.isFinite(modifiedS)) return null;
  const then = new Date(modifiedS * 1000);
  const day = (date: Date) => Math.floor((date.getTime() - date.getTimezoneOffset() * 60_000) / 86_400_000);
  const diff = day(now) - day(then);
  if (diff === 0) return t("sessions.detail.when.today");
  if (diff === 1) return t("sessions.detail.when.yesterday");
  const month = t(`compare.month.${then.getMonth() + 1}` as MessageKey);
  return t("sessions.detail.when.date", { date: t("sessions.date.dayMonth", { day: String(then.getDate()), month }) });
}

/** A hash shortened as the detail shows it: its first eight and last six characters. */
export function longHash(hash: string): string {
  return hash.length <= 16 ? hash : `${hash.slice(0, 8)}…${hash.slice(-6)}`;
}
