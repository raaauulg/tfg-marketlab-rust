// What the inventory and desk panels need that the agent store does not keep, gathered quantum by quantum
// from the moment a store is created:
//
// - the balances of every agent in the first account block (the baseline the group series start from), so
//   a single agent can be shown as the change since then, like its group;
// - the initial liquidity seeded by the exchange (group 254), which is not an agent and has no account: its
//   inventory and cash move with the trades it is the maker of, counted from that same first block;
// - the fills of the own desk (group 253 as taker or maker), with their side, price and quantity, the desk's
//   maker and taker notional and its average entry price.
//
// Everything is in wire units: lots, tick offsets, money in tick·lot (absolute price × lots).

import { GROUP_OWN_DESK, GROUP_SEEDED } from "../../core/protocol";
import type { FeedStore, QuantumInfo } from "../../core/store";

export interface DeskFill {
  /** Time of the trade, in ns of session time. */
  tsNs: number;
  /** +1 the desk bought, -1 it sold. */
  side: 1 | -1;
  lots: number;
  /** Price as a tick offset from `price_base`. */
  price: number;
  /** True when the desk was the maker (its resting order was hit). */
  maker: boolean;
}

/** Fills of the desk kept for display (the totals cover all of them). */
const KEPT_FILLS = 200;

export interface AccountBaseline {
  quote: Float64Array;
  base: Float64Array;
  mkr: Float64Array;
  tkr: Float64Array;
  /** The model's cumulative fees in the quote asset (quote units); null when the source does not send them. */
  feeq: Float64Array | null;
  /** The model's cumulative fees in the base asset (base units); null when the source does not send them. */
  feeb: Float64Array | null;
}

/** A position and its average entry price under the average-cost rule. */
export interface AverageCost {
  /** Signed position, in lots. */
  lots: number;
  /** Average entry price of the open position (tick offset); NaN when flat. */
  price: number;
}

/** Applies one fill to a position kept at average cost. */
export function applyFill(position: AverageCost, side: 1 | -1, lots: number, price: number): AverageCost {
  const before = position.lots;
  if (lots <= 0) return position;
  if (before === 0 || Math.sign(before) === side) {
    const open = Math.abs(before);
    const avg = before === 0 ? price : (position.price * open + price * lots) / (open + lots);
    return { lots: before + side * lots, price: avg };
  }
  const open = Math.abs(before);
  if (lots < open) return { lots: before + side * lots, price: position.price };
  if (lots === open) return { lots: 0, price: Number.NaN };
  // The fill closes the position and opens one on the other side at its own price.
  return { lots: side * (lots - open), price };
}

export class AgentTracker {
  readonly store: FeedStore;
  /** Balances of every agent in the first account block since the store (re)started; null before it. */
  baseline: AccountBaseline | null = null;
  /**
   * True when the tracker has seen the store from its first quantum, so the baseline and the initial
   * liquidity agree with the series of the agent store.
   */
  complete: boolean;
  /** Initial liquidity: lots and cash (tick·lot) gained since the baseline, and the lots it traded. */
  seeded = { lots: 0, cash: 0, traded: 0 };
  /**
   * The same at the latest account block: the table adds it to the accounts of that block, so the tape (which
   * runs a quantum ahead of every block, the accounts come once a second) and the accounts cover the same trades.
   */
  seededAtBlock = { lots: 0, cash: 0, traded: 0 };
  /** Own desk since the store started: position and cash from the fills, maker and taker notional. */
  desk = { lots: 0, cash: 0, makerNotional: 0, takerNotional: 0, fills: 0, position: { lots: 0, price: Number.NaN } as AverageCost };
  /** The same desk counted from the baseline, like the groups of the table. */
  deskSinceBaseline = { lots: 0, cash: 0, makerNotional: 0, takerNotional: 0, fills: 0 };
  /** `deskSinceBaseline` at the latest account block (see `seededAtBlock`). */
  deskAtBlock = { lots: 0, cash: 0, makerNotional: 0, takerNotional: 0, fills: 0 };
  /** The latest fills of the desk, oldest first. */
  readonly fills: DeskFill[] = [];
  /** Bumped whenever something above changed. */
  version = 0;
  private readonly stops: Array<() => void>;

  constructor(store: FeedStore) {
    this.store = store;
    this.complete = store.quanta === 0;
    this.stops = [store.onQuantum((_q, info) => this.quantum(info)), store.onReset(() => this.reset(true))];
  }

  dispose(): void {
    for (const stop of this.stops) stop();
  }

  /** Called for every quantum after the store applied it. */
  quantum(info: QuantumInfo): void {
    const trades = this.store.trades;
    const base = this.store.feed.price_base;
    const counting = this.baseline !== null;
    let changed = false;
    for (let seq = Math.max(info.tradeFrom, trades.first); seq < info.tradeTo; seq++) {
      const at = seq & trades.mask;
      const tg = trades.tg[at];
      const mg = trades.mg[at];
      if (tg !== GROUP_OWN_DESK && mg !== GROUP_OWN_DESK && mg !== GROUP_SEEDED) continue;
      const lots = trades.q[at];
      const price = trades.p[at];
      const notional = (base + price) * lots;
      const aggressor: 1 | -1 = trades.a[at] > 0 ? 1 : -1;
      if (mg === GROUP_SEEDED && counting) {
        // The seeded liquidity is the maker: it sells when the taker buys.
        this.seeded.lots -= aggressor * lots;
        this.seeded.cash += aggressor * notional;
        this.seeded.traded += lots;
        changed = true;
      }
      if (tg === GROUP_OWN_DESK || mg === GROUP_OWN_DESK) {
        const maker = mg === GROUP_OWN_DESK;
        // A trade of the desk with itself (two seats) leaves the desk as a whole unchanged.
        if (maker && tg === GROUP_OWN_DESK) continue;
        const side: 1 | -1 = maker ? (aggressor === 1 ? -1 : 1) : aggressor;
        this.desk.lots += side * lots;
        this.desk.cash -= side * notional;
        if (maker) this.desk.makerNotional += notional;
        else this.desk.takerNotional += notional;
        this.desk.fills++;
        this.desk.position = applyFill(this.desk.position, side, lots, price);
        if (counting) {
          const since = this.deskSinceBaseline;
          since.lots += side * lots;
          since.cash -= side * notional;
          if (maker) since.makerNotional += notional;
          else since.takerNotional += notional;
          since.fills++;
        }
        this.fills.push({ tsNs: trades.ts[at], side, lots, price, maker });
        if (this.fills.length > KEPT_FILLS) this.fills.splice(0, this.fills.length - KEPT_FILLS);
        changed = true;
      }
    }
    const acct = info.slow?.acct;
    if (acct && this.baseline !== null) {
      this.seededAtBlock = { ...this.seeded };
      this.deskAtBlock = { ...this.deskSinceBaseline };
      changed = true;
    }
    if (acct && this.baseline === null) {
      this.baseline = {
        quote: acct.quote.slice(),
        base: acct.base.slice(),
        mkr: acct.mkr.slice(),
        tkr: acct.tkr.slice(),
        feeq: acct.feeq && acct.feeb ? acct.feeq.slice() : null,
        feeb: acct.feeq && acct.feeb ? acct.feeb.slice() : null,
      };
      changed = true;
    }
    if (changed) this.version++;
  }

  private reset(complete: boolean): void {
    this.baseline = null;
    this.complete = complete;
    this.seeded = { lots: 0, cash: 0, traded: 0 };
    this.seededAtBlock = { lots: 0, cash: 0, traded: 0 };
    this.deskAtBlock = { lots: 0, cash: 0, makerNotional: 0, takerNotional: 0, fills: 0 };
    this.desk = { lots: 0, cash: 0, makerNotional: 0, takerNotional: 0, fills: 0, position: { lots: 0, price: Number.NaN } };
    this.deskSinceBaseline = { lots: 0, cash: 0, makerNotional: 0, takerNotional: 0, fills: 0 };
    this.fills.length = 0;
    this.version++;
  }
}

const trackers = new WeakMap<FeedStore, AgentTracker>();

/** The tracker of a store, created (and attached to it) on first use. */
export function trackerOf(store: FeedStore): AgentTracker {
  let tracker = trackers.get(store);
  if (!tracker) {
    tracker = new AgentTracker(store);
    trackers.set(store, tracker);
  }
  return tracker;
}
