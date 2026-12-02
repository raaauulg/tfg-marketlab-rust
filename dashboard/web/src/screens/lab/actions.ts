// The injections of the Laboratorio as actions of the protocol (§3): the forms of the page, their checks
// against `limits.inject`, the action each one sends, and the action log of the session read back from
// `hello` and from the `action` events.
//
// Units: the forms are in the units a person types (BTC, USDT, basis points, seconds, percent); the actions are
// in those of the protocol (lots, absolute ticks, basis points, nanoseconds, a fraction).

import type { InjectLimits } from "../../core/api";
import type { MessageKey } from "../../i18n";

export type InjectionKind = "large_order" | "perp_shock" | "liquidity_withdrawal";
export const INJECTION_KINDS: readonly InjectionKind[] = ["large_order", "perp_shock", "liquidity_withdrawal"];

export interface OrderForm {
  side: 1 | -1;
  /** Size in base units (BTC). */
  qty: number;
  type: "market" | "limit";
  /** Limit price in quote units (USDT); only for a limit order. */
  limitPrice: number;
}

export interface ShockForm {
  /** Shift of the perpetual, in basis points (negative: down). */
  bp: number;
  /** Seconds the shock lasts; ignored when permanent. */
  durationS: number;
  permanent: boolean;
  shape: "step" | "ramp";
  /** Seconds to reach the full shift with a ramp. */
  rampS: number;
}

export interface WithdrawalForm {
  /** Share of the agents of the groups that withdraw, in percent. */
  percent: number;
  durationS: number;
  /** Group names of `hello` (market makers by default). */
  groups: string[];
}

/** As `limits.inject.large_order.default` of the server: a buy of 5 at market. */
export const DEFAULT_ORDER: OrderForm = { side: 1, qty: 5, type: "market", limitPrice: Number.NaN };
export const DEFAULT_SHOCK: ShockForm = { bp: -20, durationS: 60, permanent: false, shape: "step", rampS: 10 };
export const DEFAULT_WITHDRAWAL: WithdrawalForm = { percent: 50, durationS: 10, groups: ["mm", "mmq"] };

/** A problem with a field of a form: the field and a message of the dictionary with its values. */
export interface FormError {
  field: string;
  key: MessageKey;
  params?: Record<string, string | number>;
}

export type Built = { ok: true; action: Record<string, unknown> } | { ok: false; errors: FormError[] };

/** What the order needs from the feed: the seat and the units of the wire. */
export interface FeedUnits {
  seat: number;
  tickSize: number;
  lotSize: number;
}

function inRange(value: number, [lo, hi]: readonly [number, number]): boolean {
  return Number.isFinite(value) && value >= lo - 1e-9 && value <= hi + 1e-9;
}

/** The best prices of the book, in quote units (NaN for a side that is empty or not known). */
export interface Touch {
  bid: number;
  ask: number;
}

/** Where a passive limit rests unless a price is typed: the best price of its own side. */
export function touchPrice(side: 1 | -1, touch: Touch): number {
  return side > 0 ? touch.bid : touch.ask;
}

/**
 * A `large_order` (protocol §3): size in lots; `atNs` null means the next boundary, an instant the server holds
 * it until. A limit is passive (`post_only`: the server refuses it if it would cross, and the exchange if it would
 * take on arrival): at the price typed, or at the touch of its side when none was typed (`limitPrice` NaN). An
 * order for now that would cross the touch the page sees is refused here first.
 */
export function buildOrder(form: OrderForm, units: FeedUnits, limits: InjectLimits, atNs: number | null = null, touch: Touch | null = null): Built {
  const errors: FormError[] = [];
  const lots = Math.round(form.qty / units.lotSize);
  const [lo, hi] = limits.large_order.qty_base;
  if (!Number.isFinite(form.qty) || lots <= 0 || !inRange(lots * units.lotSize, [lo, hi])) {
    errors.push({ field: "qty", key: "lab.error.range", params: { lo, hi } });
  }
  let limitTicks: number | undefined;
  if (form.type === "limit") {
    const price = Number.isFinite(form.limitPrice) ? form.limitPrice : touch ? touchPrice(form.side, touch) : Number.NaN;
    limitTicks = Math.round(price / units.tickSize);
    const half = units.tickSize / 2;
    if (!Number.isFinite(price) || price <= 0) errors.push({ field: "limitPrice", key: "lab.error.price" });
    else if (atNs === null && touch && form.side > 0 && price >= touch.ask - half) errors.push({ field: "limitPrice", key: "lab.error.crossBuy", params: { price: touch.ask } });
    else if (atNs === null && touch && form.side < 0 && price <= touch.bid + half) errors.push({ field: "limitPrice", key: "lab.error.crossSell", params: { price: touch.bid } });
  }
  if (atNs !== null && !(atNs >= 0)) errors.push({ field: "at", key: "lab.error.at" });
  if (errors.length > 0) return { ok: false, errors };
  const action: Record<string, unknown> = { kind: "large_order", seat: units.seat, side: form.side, qty: lots };
  if (limitTicks !== undefined) {
    action.limit_price = limitTicks;
    action.post_only = true;
  }
  if (atNs !== null) action.at_ns = Math.round(atNs);
  return { ok: true, action };
}

/** A `perp_shock`: `atNs` null means as soon as possible (the server picks the instant). */
export function buildShock(form: ShockForm, atNs: number | null, limits: InjectLimits): Built {
  const errors: FormError[] = [];
  const { bp_abs: magnitudes, duration_ns, ramp_ns } = limits.perp_shock;
  if (!Number.isFinite(form.bp) || !inRange(Math.abs(form.bp), magnitudes)) {
    errors.push({ field: "bp", key: "lab.error.bp", params: { lo: magnitudes[0], hi: magnitudes[1] } });
  }
  const durationNs = form.durationS * 1e9;
  if (!form.permanent && !inRange(durationNs, duration_ns)) {
    errors.push({ field: "duration", key: "lab.error.rangeS", params: { lo: duration_ns[0] / 1e9, hi: duration_ns[1] / 1e9 } });
  }
  const rampNs = form.shape === "ramp" ? form.rampS * 1e9 : 0;
  if (form.shape === "ramp" && (!inRange(rampNs, ramp_ns) || rampNs <= 0 || (!form.permanent && rampNs > durationNs))) {
    errors.push({ field: "ramp", key: "lab.error.ramp" });
  }
  if (atNs !== null && !(atNs >= 0)) errors.push({ field: "at", key: "lab.error.at" });
  if (errors.length > 0) return { ok: false, errors };
  const action: Record<string, unknown> = { kind: "perp_shock", bp: form.bp };
  if (atNs !== null) action.at_ns = Math.round(atNs);
  if (!form.permanent) action.duration_ns = Math.round(durationNs);
  if (rampNs > 0) action.ramp_ns = Math.round(rampNs);
  return { ok: true, action };
}

/** A `liquidity_withdrawal`: `atNs` null means the next boundary. */
export function buildWithdrawal(form: WithdrawalForm, atNs: number | null, limits: InjectLimits): Built {
  const errors: FormError[] = [];
  const { fraction, duration_ns } = limits.liquidity_withdrawal;
  const share = form.percent / 100;
  if (!inRange(share, fraction) || share <= 0) {
    errors.push({ field: "percent", key: "lab.error.rangePct", params: { lo: fraction[0] * 100, hi: fraction[1] * 100 } });
  }
  if (!inRange(form.durationS * 1e9, duration_ns)) {
    errors.push({ field: "duration", key: "lab.error.rangeS", params: { lo: duration_ns[0] / 1e9, hi: duration_ns[1] / 1e9 } });
  }
  if (form.groups.length === 0) errors.push({ field: "groups", key: "lab.error.groups" });
  if (atNs !== null && !(atNs >= 0)) errors.push({ field: "at", key: "lab.error.at" });
  if (errors.length > 0) return { ok: false, errors };
  const action: Record<string, unknown> = {
    kind: "liquidity_withdrawal",
    groups: [...form.groups],
    fraction: Math.round(share * 1e6) / 1e6,
    duration_ns: Math.round(form.durationS * 1e9),
  };
  if (atNs !== null) action.at_ns = Math.round(atNs);
  return { ok: true, action };
}

/** One accepted action of the session (protocol §2.3, «Action record»). */
export interface ActionRecord {
  /** Boundary at which it was applied, in ns. */
  boundaryNs: number;
  /** Instant it takes effect, in ns (the boundary for actions that act at once). */
  atNs: number;
  action: Record<string, unknown>;
  kind: string;
  cid?: string;
}

function recordOf(raw: unknown): ActionRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const action = record.action && typeof record.action === "object" ? (record.action as Record<string, unknown>) : null;
  if (!action) return null;
  const boundary = typeof record.boundary_ns === "number" ? record.boundary_ns : Number.NaN;
  const at = typeof record.at_ns === "number" ? record.at_ns : typeof action.at_ns === "number" ? action.at_ns : boundary;
  return {
    boundaryNs: boundary,
    atNs: at,
    action,
    kind: typeof action.kind === "string" ? action.kind : "other",
    ...(typeof record.cid === "string" ? { cid: record.cid } : {}),
  };
}

/**
 * The accepted actions of the session: those of `hello.session.spec.actions` (a saved session, a rebuilt one)
 * and those announced since by `action` events with `ok` true, without repeats, in time order. An event carries
 * the record as `action` (protocol §2.3) or, in older servers, the action itself with `q` and `ts`.
 */
export function actionLog(specActions: readonly unknown[] | undefined, events: ReadonlyArray<Record<string, unknown>>, quantumNs: number): ActionRecord[] {
  const out: ActionRecord[] = [];
  const seen = new Set<string>();
  const push = (record: ActionRecord | null): void => {
    if (!record) return;
    const key = JSON.stringify([record.boundaryNs, record.atNs, record.action]);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(record);
  };
  for (const raw of specActions ?? []) push(recordOf(raw));
  for (const event of events) {
    if (event.kind !== "action" || event.ok === false) continue;
    const inner = event.action as Record<string, unknown> | undefined;
    if (inner && typeof inner === "object" && "action" in inner) {
      push(recordOf(inner));
      continue;
    }
    const boundary = typeof event.q === "number" ? event.q * quantumNs : typeof event.ts === "number" ? event.ts : Number.NaN;
    push(recordOf({ boundary_ns: boundary, action: inner, cid: event.cid }));
  }
  const injections = out.filter((record) => INJECTION_KINDS.includes(record.kind as InjectionKind));
  return injections.sort((a, b) => a.atNs - b.atNs || a.boundaryNs - b.boundaryNs);
}

/** Text of an action for marks and lists: a dictionary key with its values. */
export function describeAction(action: Record<string, unknown>, lotSize: number): { key: MessageKey; params: Record<string, string | number> } {
  const num = (field: string) => (typeof action[field] === "number" ? (action[field] as number) : Number.NaN);
  switch (action.kind) {
    case "large_order": {
      const qty = num("qty") * lotSize;
      const limit = typeof action.limit_price === "number";
      return { key: num("side") > 0 ? (limit ? "lab.describe.buyLimit" : "lab.describe.buyMarket") : limit ? "lab.describe.sellLimit" : "lab.describe.sellMarket", params: { qty } };
    }
    case "perp_shock": {
      const duration = num("duration_ns");
      return Number.isFinite(duration)
        ? { key: "lab.describe.shock", params: { bp: num("bp"), s: duration / 1e9 } }
        : { key: "lab.describe.shockPermanent", params: { bp: num("bp") } };
    }
    case "liquidity_withdrawal":
      return { key: "lab.describe.withdrawal", params: { pct: num("fraction") * 100, s: num("duration_ns") / 1e9 } };
    default:
      return { key: "lab.describe.other", params: { kind: String(action.kind ?? "") } };
  }
}

/** Parses a session time typed as `hh:mm:ss`, `mm:ss` or seconds (a decimal comma or point); NaN otherwise. */
export function parseClock(text: string): number {
  const clean = text.trim().replace(",", ".");
  if (clean === "") return Number.NaN;
  const parts = clean.split(":");
  if (parts.length > 3 || parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) return Number.NaN;
  return parts.reduce((total, part) => total * 60 + Number(part), 0) * 1e9;
}
