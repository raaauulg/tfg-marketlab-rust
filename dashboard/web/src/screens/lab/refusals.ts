// What a refusal of the session says, in the language of the interface. The server gives a stable `code` and its
// `data` besides an English `reason` (protocol §3, «Refusals»); a code the page does not know is shown with the
// server's own text.

import type { AckMessage } from "../../core/protocol";
import type { Formatters, MessageKey, Translate } from "../../i18n";

/** A refusal as the page keeps it until it is shown. */
export interface Refusal {
  reason: string;
  code?: string;
  data?: Record<string, unknown>;
  /**
   * What was refused, when it changes the text: `unschedule` of a shock already built, or an action the server
   * held and refused when its instant (`atNs`) came.
   */
  context?: "unschedule_perp_shock" | "held";
  atNs?: number;
}

/**
 * Why a control message got no answer of the server (the source's own reasons, without a `code`): it timed out,
 * the connection dropped while it waited, or there was no connection to send it on. Only the last one says it was
 * not applied; the other two leave it open (the session's next description tells).
 */
export type NoAnswer = "timeout" | "lost" | "offline";

const NO_ANSWER: Record<string, NoAnswer> = { timeout: "timeout", disconnected: "lost", closed: "lost", "not connected": "offline" };

export function noAnswerOf(ack: AckMessage): NoAnswer | null {
  if (ack.ok || typeof ack.code === "string") return null;
  return NO_ANSWER[ack.reason ?? ""] ?? null;
}

const NO_ANSWER_KEYS: Record<NoAnswer, MessageKey> = { timeout: "lab.noAnswer.timeout", lost: "lab.noAnswer.lost", offline: "lab.noAnswer.offline" };

/** What the page says when the server did not answer. */
export function noAnswerText(why: NoAnswer, t: Translate): string {
  return t(NO_ANSWER_KEYS[why]);
}

export function refusalOf(ack: AckMessage, context?: Refusal["context"]): Refusal {
  return {
    reason: ack.reason ?? "",
    ...(typeof ack.code === "string" ? { code: ack.code } : {}),
    ...(ack.data && typeof ack.data === "object" ? { data: ack.data } : {}),
    ...(context ? { context } : {}),
  };
}

/** Units of the wire the refusal speaks in, to write the ranges in those of the page. */
export interface RefusalUnits {
  lotSize: number;
  base: string;
  /** Price of a tick, to write prices in absolute ticks (`would_cross`); 0 when not known. */
  tickSize?: number;
}

const FIELD_KEYS: Record<string, MessageKey> = {
  qty: "lab.refusal.field.qty",
  side: "lab.refusal.field.side",
  limit_price: "lab.refusal.field.limit_price",
  bp: "lab.refusal.field.bp",
  duration_ns: "lab.refusal.field.duration_ns",
  ramp_ns: "lab.refusal.field.ramp_ns",
  at_ns: "lab.refusal.field.at_ns",
  fraction: "lab.refusal.field.fraction",
  groups: "lab.refusal.field.groups",
  seat: "lab.refusal.field.seat",
};

/** A bound of a field in the units the page shows it in. */
function bound(field: string, value: number, fmt: Formatters, units: RefusalUnits): string {
  if (field.endsWith("_ns")) return `${fmt.compact(value / 1e9, 3)} s`;
  if (field === "qty") return `${fmt.compact(value * units.lotSize, 6)} ${units.base}`;
  if (field === "fraction") return `${fmt.compact(value * 100, 3)} %`;
  if (field === "bp") return fmt.compact(value, 3);
  return fmt.compact(value, 6);
}

/** The text of a refusal. */
export function refusalText(refusal: Refusal, t: Translate, fmt: Formatters, units: RefusalUnits): string {
  const text = codeText(refusal, t, fmt, units);
  return refusal.context === "held" && Number.isFinite(refusal.atNs) ? t("lab.refusal.held", { t: fmt.clock(refusal.atNs ?? 0, 0), reason: text }) : text;
}

function codeText(refusal: Refusal, t: Translate, fmt: Formatters, units: RefusalUnits): string {
  const data = refusal.data ?? {};
  const num = (key: string): number => (typeof data[key] === "number" ? (data[key] as number) : Number.NaN);
  // A shock already built into the world: the server says so with `data.built` (and the page knows what it asked).
  if ((refusal.code === "not_scheduled" && data.built === true) || (refusal.context === "unschedule_perp_shock" && refusal.code !== "busy")) return t("lab.refusal.shockBuilt");
  switch (refusal.code) {
    case "out_of_range": {
      const field = typeof data.field === "string" ? data.field : "";
      const name = FIELD_KEYS[field] ? t(FIELD_KEYS[field]) : field;
      const lo = num("min");
      const hi = num("max");
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return t("lab.refusal.outOfRangeBare", { field: name });
      return t("lab.refusal.outOfRange", { field: name, lo: bound(field, lo, fmt, units), hi: bound(field, hi, fmt, units) });
    }
    case "too_late": {
      const earliest = num("earliest_ns");
      return Number.isFinite(earliest) ? t("lab.refusal.tooLate", { t: fmt.clock(earliest, 0) }) : t("lab.refusal.tooLateBare");
    }
    case "needs_probes":
      return t("lab.refusal.needsProbes");
    case "needs_seat":
      return t("lab.refusal.needsSeat");
    case "busy":
      return t("lab.refusal.busy");
    case "invalid_overrides": {
      const errors = Array.isArray(data.errors) ? (data.errors as Array<{ param?: unknown; message?: unknown }>) : [];
      const list = errors.map((error) => (typeof error.param === "string" ? paramText(t, error.param) : "")).filter((param) => param !== "");
      return list.length > 0 ? t("lab.refusal.invalidOverrides", { list: list.join(", ") }) : t("lab.refusal.invalidOverridesBare");
    }
    case "not_scheduled":
      return t("lab.refusal.notScheduled");
    case "would_cross": {
      const touch = num("touch");
      return Number.isFinite(touch) && units.tickSize ? t("lab.refusal.wouldCross", { price: fmt.fixed(touch * units.tickSize, 2) }) : t("lab.refusal.wouldCrossBare");
    }
    case "overlap": {
      const other = (data.other ?? {}) as { at_ns?: unknown; until_ns?: unknown; groups?: unknown };
      const groups = Array.isArray(other.groups) ? other.groups.filter((group): group is string => typeof group === "string") : [];
      if (typeof other.at_ns !== "number" || typeof other.until_ns !== "number" || groups.length === 0) return t("lab.refusal.overlapBare");
      return t("lab.refusal.overlap", { groups: groups.join(", "), from: fmt.clock(other.at_ns, 0), to: fmt.clock(other.until_ns, 0) });
    }
    case "unknown_seat":
      return t("lab.refusal.unknownSeat");
    case "unknown_order":
      return t("lab.refusal.unknownOrder");
    case "bad_request":
      return t("lab.refusal.badRequest", { reason: refusal.reason });
    default:
      return refusal.reason;
  }
}

/** The name of a parameter in the dictionary (`lab.param.<id>`); its id when the page does not know it. */
function paramText(t: Translate, id: string): string {
  const key = `lab.param.${id}`;
  const text = t(key as MessageKey);
  return text === undefined || text === key ? id : text;
}

/** The units of the first feed of a session description. */
export function refusalUnits(feed: { lot_size?: number; tick_size?: number; base?: string } | undefined, fallbackBase: string): RefusalUnits {
  return { lotSize: feed?.lot_size ?? 1, base: feed?.base ?? fallbackBase, tickSize: feed?.tick_size ?? 0 };
}
