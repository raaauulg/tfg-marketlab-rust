// The numbers of the own desk panel, in wire units: what a seat holds and what it is worth, from the seat
// reports of the server and the desk fills of the tracker.

import { feesOn, type FeeSchedule, type SeatState } from "../../core/agents";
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
  /** P&L before fees: cash plus the position marked at the mid, in tick·lot. */
  byPrice: number;
  /** Fees of the schedule on the desk's maker and taker notional, in tick·lot (positive = paid). */
  fees: number;
  /** P&L after fees, in tick·lot. */
  total: number;
  /** Average entry price of the open position (tick offset), NaN when flat. */
  averagePrice: number;
}

/**
 * Figures of the desk. Position and cash come from the seat report when there is one (the server's own
 * account of the seat), else from the fills the tracker saw; fees and the average price come from the fills.
 */
export function deskFigures(seat: SeatState | null, tracker: AgentTracker, schedule: FeeSchedule, midAbsolute: number): DeskFigures {
  const desk = tracker.desk;
  const position = seat && Number.isFinite(seat.position) ? seat.position : desk.lots;
  const cash = seat && Number.isFinite(seat.cash) ? seat.cash : desk.cash;
  const byPrice = cash + position * midAbsolute;
  const fees = feesOn(schedule, desk.makerNotional, desk.takerNotional);
  return { position, cash, byPrice, fees, total: byPrice - fees, averagePrice: desk.position.lots === 0 ? Number.NaN : desk.position.price };
}

/** Declared latency of a seat from the session description (`spec.seats`), in ns; NaN where not given. */
export function seatLatency(seats: readonly unknown[] | undefined, index: number): { inbound: number; outbound: number } {
  const spec = seats?.[index];
  if (!spec || typeof spec !== "object") return { inbound: Number.NaN, outbound: Number.NaN };
  const record = spec as Record<string, unknown>;
  const read = (key: string) => (typeof record[key] === "number" ? (record[key] as number) : Number.NaN);
  return { inbound: read("inbound_ns"), outbound: read("outbound_ns") };
}
