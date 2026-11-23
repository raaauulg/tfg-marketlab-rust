// The rows of the inventory and P&L table, in asset units (inventory in base units, money in quote units), for
// one fee schedule. The groups come from the accounts of the protocol, which are in asset units already; the
// desk and the initial liquidity are followed from the tape (`tracker.ts`, in lots and tick·lot) and converted
// here, the one place where the table changes units (`FeedStore.qtyOf` / `quoteOf`).
//
// Profit and loss = cash gained + inventory marked at the mid − fees of the schedule on the maker and taker
// notional, all counted from the first account block. The fees are accounting only: the simulator charges
// none, so changing the schedule recomputes the column without simulating again. In a closed market every
// lot bought was sold by someone in the table (the groups, the desk and the initial liquidity), so the
// inventories add up to zero and the P&L adds up to minus the fees paid.

import { feesOn, type AgentGroup, type AgentStore, type FeeSchedule } from "../../core/agents";
import type { OwnerKind } from "../flow-by-agent/common";
import type { AgentTracker } from "./tracker";

export interface PnlRow {
  /** Stable key: the group name, `desk`, `seeded`, or `agent-<id>`. */
  key: string;
  kind: "group" | "desk" | "seeded" | "agent";
  owner: OwnerKind;
  /** Group name, or the agent id for an agent row. */
  name: string;
  /** Agents in the row (1 for an agent; 0 for the initial liquidity). */
  count: number;
  /** Inventory gained since the baseline, in base units. */
  inventory: number;
  /** Profit and loss under the schedule, in quote units. */
  pnl: number;
  /** Fees of the schedule, in quote units (positive = paid). */
  fees: number;
}

export interface PnlTable {
  rows: PnlRow[];
  /** Mid the inventories are marked at, in quote units per base unit; NaN before the first account block. */
  mid: number;
  /** Sums over every row: inventory (base units), P&L and fees (quote units). */
  inventory: number;
  pnl: number;
  fees: number;
  /** False when the initial liquidity could not be followed from the start (the sums then leave it out). */
  seededKnown: boolean;
}

/** One row per group of the population, in the order of the session description. */
export function groupRows(agents: AgentStore, schedule: FeeSchedule): PnlRow[] {
  const accounts = agents.accounts;
  const index = accounts.total - 1;
  if (index < accounts.first) return [];
  return agents.groups.map((group) => ({
    key: group.name,
    kind: "group",
    owner: group.family ?? "other",
    name: group.name,
    count: group.count,
    inventory: accounts.inventoryAt(group.g, index),
    pnl: accounts.pnl(group.g, index, schedule),
    fees: accounts.feesAt(group.g, index, schedule),
  }));
}

/** The agents of one group, from the latest account block and the tracker's baseline. */
export function agentRows(agents: AgentStore, tracker: AgentTracker, group: AgentGroup, schedule: FeeSchedule): PnlRow[] {
  const latest = agents.accounts.latest;
  const baseline = tracker.baseline;
  const mid = agents.accounts.mid.last();
  if (!latest || !baseline || !(mid === mid)) return [];
  const rows: PnlRow[] = [];
  const to = Math.min(group.firstAgent + group.count, latest.quote.length, baseline.quote.length);
  for (let agent = group.firstAgent; agent < to; agent++) {
    const inventory = latest.base[agent] - baseline.base[agent];
    const cash = latest.quote[agent] - baseline.quote[agent];
    const fees = feesOn(schedule, latest.mkr[agent] - baseline.mkr[agent], latest.tkr[agent] - baseline.tkr[agent]);
    rows.push({ key: `agent-${agent}`, kind: "agent", owner: group.family ?? "other", name: String(agent), count: 1, inventory, pnl: cash + inventory * mid - fees, fees });
  }
  return rows;
}

/** The own desk as one row, from its fills since the baseline (null when it has not traded since). */
export function deskRow(tracker: AgentTracker, schedule: FeeSchedule, mid: number): PnlRow | null {
  const desk = tracker.deskSinceBaseline;
  if (desk.fills === 0) return null;
  const store = tracker.store;
  const inventory = store.qtyOf(desk.lots);
  const fees = feesOn(schedule, store.quoteOf(desk.makerNotional), store.quoteOf(desk.takerNotional));
  return { key: "desk", kind: "desk", owner: "own", name: "desk", count: 0, inventory, pnl: store.quoteOf(desk.cash) + inventory * mid - fees, fees };
}

/** The initial liquidity of the exchange as one row: it pays no fees. */
export function seededRow(tracker: AgentTracker, mid: number): PnlRow {
  const seeded = tracker.seeded;
  const store = tracker.store;
  const inventory = store.qtyOf(seeded.lots);
  return { key: "seeded", kind: "seeded", owner: "seeded", name: "seeded", count: 0, inventory, pnl: store.quoteOf(seeded.cash) + inventory * mid, fees: 0 };
}

/** The whole table: the groups, the desk if it traded, and the initial liquidity apart; with the sums. */
export function pnlTable(agents: AgentStore, tracker: AgentTracker, schedule: FeeSchedule): PnlTable {
  const rows = groupRows(agents, schedule);
  const mid = agents.accounts.total > 0 ? agents.accounts.mid.last() : Number.NaN;
  const desk = mid === mid ? deskRow(tracker, schedule, mid) : null;
  if (desk) rows.push(desk);
  const seededKnown = tracker.complete && tracker.baseline !== null && mid === mid;
  if (seededKnown) rows.push(seededRow(tracker, mid));
  let inventory = 0;
  let pnl = 0;
  let fees = 0;
  for (const row of rows) {
    inventory += row.inventory;
    pnl += row.pnl;
    fees += row.fees;
  }
  return { rows, mid, inventory, pnl, fees, seededKnown };
}

/** The largest absolute value of a column over some rows (1 when all are zero), to scale divergent bars. */
export function extent(rows: readonly PnlRow[], column: "inventory" | "pnl"): number {
  let max = 0;
  for (const row of rows) max = Math.max(max, Math.abs(row[column]));
  return max > 0 ? max : 1;
}
