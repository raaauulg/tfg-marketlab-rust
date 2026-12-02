// The numbers of the own desk panel, in wire units: what a seat holds and what it is worth, from the seat
// reports of the server and the desk fills of the tracker.
//
// The seat report is the server's account of the seat, so it has already paid the fees the simulator charged;
// the fills of the tape have paid none. Under the schedule "model" the P&L is that of the account; under an
// accounting schedule the model's fee is given back and the schedule's taken (see `core/agents/fees.ts`).

import { feesOn, type AgentStore, type FeeSchedule, type SeatState } from "../../core/agents";
import type { AgentTracker } from "../inventory-pnl/tracker";

export interface OpenOrder {
  /** Exchange order id, as the server reports it (what a cancellation names). */
  id: number | string;
  side: 1 | -1;
  /** Limit price in absolute ticks; null for a market order. */
  price: number | null;
  /** Open quantity, in lots. */
  remaining: number;
}

/** The open orders of a seat, read from the report of the server (rows it cannot read are left out). */
export function openOrders(seat: SeatState | null): OpenOrder[] {
  if (!seat) return [];
  const out: OpenOrder[] = [];
  for (const row of seat.open) {
    const id = row.order_id;
    if (typeof id !== "number" && typeof id !== "string") continue;
    const side = Number(row.side) > 0 ? 1 : -1;
    const price = typeof row.price === "number" && Number.isFinite(row.price) ? row.price : null;
    const remaining = Number(row.remaining);
    out.push({ id, side, price, remaining: Number.isFinite(remaining) ? remaining : 0 });
  }
  return out;
}

export interface DeskFigures {
  /** Position, in lots. */
  position: number;
  /** Cash since the start, in tick·lot. */
  cash: number;
  /** Cash plus the position marked at the mid, in tick·lot (after the model's fees with a seat report). */
  byPrice: number;
  /**
   * Fees under the schedule, in tick·lot (positive = paid): the model's own for "model" (NaN when the source does
   * not send them), the schedule's on the desk's maker and taker notional otherwise.
   */
  fees: number;
  /** P&L after fees, in tick·lot. */
  total: number;
  /** Average entry price of the open position (tick offset), NaN when flat. */
  averagePrice: number;
}

/**
 * Figures of the desk. Position and cash come from the seat report when there is one (the server's own
 * account of the seat, after the model's fees), else from the fills the tracker saw (before any fee); the
 * schedule's fees and the average price come from the fills. `modelFee` is the model's cumulative fee of the
 * seat in tick·lot (`seatModelFee`), NaN when unknown.
 */
export function deskFigures(seat: SeatState | null, tracker: AgentTracker, schedule: FeeSchedule, midAbsolute: number, modelFee = Number.NaN): DeskFigures {
  const desk = tracker.desk;
  const reported = seat !== null && Number.isFinite(seat.position) && Number.isFinite(seat.cash);
  const position = reported ? seat.position : desk.lots;
  const cash = reported ? seat.cash : desk.cash;
  const byPrice = cash + position * midAbsolute;
  let fees: number;
  let total: number;
  if (schedule.model) {
    fees = modelFee;
    // The account already paid them; the fills did not.
    total = reported ? byPrice : byPrice - modelFee;
  } else {
    fees = feesOn(schedule, desk.makerNotional, desk.takerNotional);
    total = (reported ? byPrice + modelFee : byPrice) - fees;
  }
  return { position, cash, byPrice, fees, total, averagePrice: desk.position.lots === 0 ? Number.NaN : desk.position.price };
}

/**
 * The model's cumulative fees of a seat, in tick·lot, from the latest account block (the seats follow the
 * population in the accounts): those in quote plus those in base valued at `midPrice` (quote units per base
 * unit). NaN when the source does not send fees or has no account row for the seat.
 */
export function seatModelFee(agents: AgentStore, seatIndex: number, tickSize: number, lotSize: number, midPrice: number): number {
  const latest = agents.accounts.latest;
  const feeq = latest?.feeq;
  const feeb = latest?.feeb;
  if (!feeq || !feeb) return Number.NaN;
  const population = agents.groups.reduce((max, group) => Math.max(max, group.firstAgent + group.count), 0);
  const at = population + seatIndex;
  return at < feeq.length && at < feeb.length ? (feeq[at] + feeb[at] * midPrice) / (tickSize * lotSize) : Number.NaN;
}

/** Declared latency of a seat from the session description (`spec.seats`), in ns; NaN where not given. */
export function seatLatency(seats: readonly unknown[] | undefined, index: number): { inbound: number; outbound: number } {
  const spec = seats?.[index];
  if (!spec || typeof spec !== "object") return { inbound: Number.NaN, outbound: Number.NaN };
  const record = spec as Record<string, unknown>;
  const read = (key: string) => (typeof record[key] === "number" ? (record[key] as number) : Number.NaN);
  return { inbound: read("inbound_ns"), outbound: read("outbound_ns") };
}

/**
 * Bound of the queue ahead of a resting order, in lots: what rests at its price and side besides the order itself.
 * The order of arrival within the level is not known, so part of it may be behind: the real queue is at most this.
 * NaN when the level is not in the book.
 */
export function queueAheadBound(levelLots: number, remainingLots: number): number {
  if (!(levelLots > 0)) return Number.NaN;
  return Math.max(0, levelLots - remainingLots);
}

/**
 * Whether a session was changed by hand, so that a session without a desk is no longer the reference run of its
 * model: parameters changed (`spec.overrides`), an action log (`spec.actions`, as a recording carries it), the
 * warnings of a manual scenario or of a parameter outside the validated domain (`caveats`), or an injection seen
 * on the stream (`injectionSeen`).
 */
export function sessionAltered(session: { spec?: { overrides?: unknown; actions?: unknown }; caveats?: unknown } | null | undefined, injectionSeen: boolean): boolean {
  if (injectionSeen) return true;
  const overrides = session?.spec?.overrides;
  if (overrides && typeof overrides === "object" && Object.keys(overrides).length > 0) return true;
  const actions = session?.spec?.actions;
  if (Array.isArray(actions) && actions.length > 0) return true;
  const caveats = session?.caveats;
  return Array.isArray(caveats) && caveats.some((caveat) => caveat === "stress" || caveat === "outside_domain" || caveat === "intensity_fixed");
}
