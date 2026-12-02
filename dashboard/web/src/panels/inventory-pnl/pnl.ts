// The rows of the inventory and P&L table, in asset units (inventory in base units, money in quote units), for
// one fee schedule. The groups and the desk come from the accounts of the protocol, which are in asset units
// already; the initial liquidity is followed from the tape (`tracker.ts`, in lots and tick·lot) and converted
// here, the one place where the table changes units (`FeedStore.qtyOf` / `quoteOf`). A desk whose seats have no
// account rows is followed from the tape too. What comes from the tape is taken as it stood at the latest
// account block, so both records cover the same trades.
//
// The simulator charges its fees inside the balances (the buyer in the base asset, the seller in the quote) and
// the server sends each agent's cumulative fees per asset (`acct.feeq` in quote units, `acct.feeb` in base
// units). Under the schedule "model" the P&L is that of the balances: cash gained + inventory marked at the mid,
// and the fees are `feeq + feeb·mid`. Under an accounting schedule the model's fees are given back and the
// schedule's taken on the maker and taker notional: `quote + feeq + (base + feeb)·mid − schedule(maker, taker)`.
// Everything is counted from the first account block. The rows followed from the tape (the initial liquidity, a
// desk without accounts) carry no fee.
//
// In a closed market every lot bought was sold by someone in the table, so what the inventories and the P&L lack
// to add up to zero is exactly what the exchange kept: the inventories add up to minus the base it took as fees,
// and the P&L to minus the fees of the schedule.

import { feesOn, feesUnder, repricing, type AgentGroup, type AgentStore, type FeeSchedule } from "../../core/agents";
import type { OwnerKind } from "../flow-by-agent/common";
import type { AccountBaseline, AgentTracker } from "./tracker";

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
  /** Fees under the schedule, in quote units (positive = paid; the model's own under "model", NaN if unknown). */
  fees: number;
  /** Base the simulator kept as fees, in base units (0 for the rows followed from the tape; NaN if unknown). */
  feeBase: number;
}

export interface PnlTable {
  rows: PnlRow[];
  /** Mid the inventories are marked at, in quote units per base unit; NaN before the first account block. */
  mid: number;
  /** Sums over every row: inventory (base units), P&L and fees (quote units), base kept as fees (base units). */
  inventory: number;
  pnl: number;
  fees: number;
  feeBase: number;
  /** False when the initial liquidity could not be followed from the start (the sums then leave it out). */
  seededKnown: boolean;
  /** Whether the source sends the model's fees (`acct.feeq` / `feeb`); without them only "model" can be read. */
  modelFees: boolean;
  /**
   * What the rounding of the account blocks can leave in the sums, in base units and in quote units
   * (`roundingOf`): the books close within it.
   */
  rounding: { base: number; quote: number };
}

/**
 * Bound on the rounding of a sum of differences of account columns, relative to the size of the values subtracted.
 * Each f64 of a block is off by up to half an ulp (EPSILON / 2 of its size): the seats of the desk hold 10^7 BTC, so
 * their balances carry about 10^-9 BTC of rounding (about 10^-4 USDT at the mid) that no subtraction can recover.
 * Each difference, product by the mid and addition rounds once more, on values no larger than those; four EPSILON
 * covers them with margin.
 */
const ROUNDING = 4 * Number.EPSILON;
/** Floor of the bounds, for the sums of small numbers (base units, quote units). */
const ROUNDING_FLOOR = { base: 1e-12, quote: 1e-6 };

/**
 * What the rounding can leave in the sums of the table: `ROUNDING` times the size of every column subtracted (the
 * latest block and the baseline; the base, its fees and the base of the initial liquidity marked at the mid),
 * plus the floors.
 */
export function roundingOf(latest: Accounts | null, baseline: AccountBaseline | null, mid: number, seeded = { base: 0, quote: 0 }): { base: number; quote: number } {
  let base = Math.abs(seeded.base);
  let quote = Math.abs(seeded.quote);
  const add = (columns: { quote: ArrayLike<number>; base: ArrayLike<number>; mkr: ArrayLike<number>; tkr: ArrayLike<number> }, feeq?: ArrayLike<number> | null, feeb?: ArrayLike<number> | null) => {
    for (let agent = 0; agent < columns.quote.length; agent++) {
      base += Math.abs(columns.base[agent]) + (feeb ? Math.abs(feeb[agent]) : 0);
      quote += Math.abs(columns.quote[agent]) + Math.abs(columns.mkr[agent]) + Math.abs(columns.tkr[agent]) + (feeq ? Math.abs(feeq[agent]) : 0);
    }
  };
  if (latest) add(latest, latest.feeq, latest.feeb);
  if (baseline) add(baseline, baseline.feeq, baseline.feeb);
  const scale = mid === mid ? Math.abs(mid) : 0;
  return { base: ROUNDING_FLOOR.base + ROUNDING * base, quote: ROUNDING_FLOOR.quote + ROUNDING * (quote + base * scale) };
}

type Accounts = NonNullable<AgentStore["accounts"]["latest"]>;

/** Population size: the agents the groups cover; the seats of the desk follow them in the accounts. */
function populationOf(agents: AgentStore): number {
  return agents.groups.reduce((max, group) => Math.max(max, group.firstAgent + group.count), 0);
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
    feeBase: accounts.feeBaseAt(group.g, index),
  }));
}

/** Change since the baseline of the accounts `[from, to)`, summed, and its P&L and fees under a schedule. */
function accountChange(
  latest: Accounts,
  baseline: AccountBaseline,
  from: number,
  to: number,
  schedule: FeeSchedule,
  mid: number,
): { inventory: number; pnl: number; fees: number; feeBase: number } {
  const withFee = latest.feeq !== undefined && latest.feeb !== undefined && baseline.feeq !== null && baseline.feeb !== null;
  let inventory = 0;
  let cash = 0;
  let maker = 0;
  let taker = 0;
  let feeQuote = withFee ? 0 : Number.NaN;
  let feeBase = withFee ? 0 : Number.NaN;
  for (let agent = from; agent < to; agent++) {
    inventory += latest.base[agent] - baseline.base[agent];
    cash += latest.quote[agent] - baseline.quote[agent];
    maker += latest.mkr[agent] - baseline.mkr[agent];
    taker += latest.tkr[agent] - baseline.tkr[agent];
    if (withFee) {
      feeQuote += latest.feeq![agent] - baseline.feeq![agent];
      feeBase += latest.feeb![agent] - baseline.feeb![agent];
    }
  }
  const fee = feeQuote + feeBase * mid;
  return {
    inventory,
    pnl: cash + inventory * mid + repricing(schedule, maker, taker, fee),
    fees: feesUnder(schedule, maker, taker, fee),
    feeBase,
  };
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
    const change = accountChange(latest, baseline, agent, agent + 1, schedule, mid);
    rows.push({ key: `agent-${agent}`, kind: "agent", owner: group.family ?? "other", name: String(agent), count: 1, ...change });
  }
  return rows;
}

/**
 * The own desk as one row (null when it has not traded since the baseline): from the account rows of its seats
 * when the accounts have them, else from its fills on the tape, without fees under "model".
 */
export function deskRow(agents: AgentStore, tracker: AgentTracker, schedule: FeeSchedule, mid: number): PnlRow | null {
  const desk = tracker.deskAtBlock;
  if (desk.fills === 0) return null;
  const row = { key: "desk", kind: "desk", owner: "own", name: "desk", count: 0 } as const;
  const latest = agents.accounts.latest;
  const baseline = tracker.baseline;
  const from = populationOf(agents);
  if (latest && baseline && latest.quote.length > from && baseline.quote.length === latest.quote.length) {
    return { ...row, ...accountChange(latest, baseline, from, latest.quote.length, schedule, mid) };
  }
  const store = tracker.store;
  const inventory = store.qtyOf(desk.lots);
  const fees = feesOn(schedule, store.quoteOf(desk.makerNotional), store.quoteOf(desk.takerNotional));
  return { ...row, inventory, pnl: store.quoteOf(desk.cash) + inventory * mid - fees, fees, feeBase: 0 };
}

/** The initial liquidity of the exchange as one row, from the tape up to the latest account block: it carries no fees. */
export function seededRow(tracker: AgentTracker, mid: number): PnlRow {
  const seeded = tracker.seededAtBlock;
  const store = tracker.store;
  const inventory = store.qtyOf(seeded.lots);
  return { key: "seeded", kind: "seeded", owner: "seeded", name: "seeded", count: 0, inventory, pnl: store.quoteOf(seeded.cash) + inventory * mid, fees: 0, feeBase: 0 };
}

/** The whole table: the groups, the desk if it traded, and the initial liquidity apart; with the sums. */
export function pnlTable(agents: AgentStore, tracker: AgentTracker, schedule: FeeSchedule): PnlTable {
  const rows = groupRows(agents, schedule);
  const mid = agents.accounts.total > 0 ? agents.accounts.mid.last() : Number.NaN;
  const desk = mid === mid ? deskRow(agents, tracker, schedule, mid) : null;
  if (desk) rows.push(desk);
  const seededKnown = tracker.complete && tracker.baseline !== null && mid === mid;
  if (seededKnown) rows.push(seededRow(tracker, mid));
  let inventory = 0;
  let pnl = 0;
  let fees = 0;
  let feeBase = 0;
  for (const row of rows) {
    inventory += row.inventory;
    pnl += row.pnl;
    fees += row.fees;
    feeBase += row.feeBase;
  }
  const seeded = seededKnown ? { base: tracker.store.qtyOf(tracker.seededAtBlock.lots), quote: tracker.store.quoteOf(tracker.seededAtBlock.cash) } : undefined;
  const rounding = roundingOf(agents.accounts.latest, tracker.baseline, mid, seeded);
  return { rows, mid, inventory, pnl, fees, feeBase, seededKnown, modelFees: agents.accounts.hasFee, rounding };
}

/**
 * Whether the books close: with every account followed from the start and the model's fees known, the
 * inventories add up to minus the base the exchange kept and the P&L to minus the fees of the schedule. Only the
 * rounding of the account blocks is allowed for (`rounding`).
 */
export function booksClose(table: PnlTable): boolean {
  if (!table.seededKnown || !table.modelFees) return false;
  return Math.abs(table.inventory + table.feeBase) <= table.rounding.base && Math.abs(table.pnl + table.fees) <= table.rounding.quote;
}

/** The largest absolute value of a column over some rows (1 when all are zero), to scale divergent bars. */
export function extent(rows: readonly PnlRow[], column: "inventory" | "pnl"): number {
  let max = 0;
  for (const row of rows) max = Math.max(max, Math.abs(row[column]));
  return max > 0 ? max : 1;
}
