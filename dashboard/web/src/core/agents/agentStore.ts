// What a feed says about its agents, kept ready for the agent panels: order messages per quantum, group and
// kind; aggressor volume by group and the taker × maker matrix; inventory and profit and loss per group from
// the balances; latency histograms; who owns the liquidity near the mid; the state of the own desk.
//
// This is a data layer only. It is fed by the store of the feed, one quantum at a time, and keeps the units of
// the wire: quantities in lots and prices in ticks for the flow, the trades and the owners; the accounts
// (`slow.acct`) in asset units, as the protocol sends them: balances, notional and profit and loss in quote
// units (USDT), inventory in base units (BTC), marked at the mid in quote per base. The own desk (`seats`)
// keeps lots and tick·lot, as the protocol sends it (`FeedStore.qtyOf` / `quoteOf` convert).

import {
  GROUP_OWN_DESK,
  GROUP_SEEDED,
  LATENCY_BINS,
  latencyBinFloorNs,
  RESERVED_GROUPS,
  type FeedDescription,
  type SeatBlock,
  type SlowBlock,
} from "../protocol";
import { MirrorRing } from "../store/ring";
import type { TradeRing } from "../store/trades";
import { FAMILIES, familyIndex, familyOfGroup, type FamilyId, type FamilyIndex } from "./families";
import { feesUnder, repricing, type FeeSchedule } from "./fees";

/**
 * Every per-group array of this store has one slot per group of the feed (slot = group id) and, after them,
 * one slot per reserved group id (own desk, seeded liquidity, unknown; see `RESERVED_GROUPS`). Methods take
 * wire group ids, reserved ones included; `groupSlot` does the mapping.
 */
export const RESERVED_SLOTS = RESERVED_GROUPS.length;

/** Slot of a wire group id in arrays of `groupIds + RESERVED_SLOTS` slots, or -1 for an id the feed lacks. */
export function groupSlot(g: number, groupIds: number): number {
  if (g >= 0 && g < groupIds) return g;
  const reserved = g - GROUP_OWN_DESK;
  return reserved >= 0 && reserved < RESERVED_SLOTS ? groupIds + reserved : -1;
}

/** Wire group id of a slot (the inverse of `groupSlot`). */
export function slotGroupId(slot: number, groupIds: number): number {
  return slot < groupIds ? slot : RESERVED_GROUPS[slot - groupIds];
}

const NO_GROUP_ID: number = RESERVED_GROUPS[RESERVED_SLOTS - 1];

/** Kinds of order message (`flow.kind`). */
export const FLOW_KIND_COUNT = 4;
/**
 * Directions a latency histogram is kept for (`LATENCY_TO_AGENT` 0, `LATENCY_TO_EXCHANGE` 1; the rest are
 * reserved).
 */
export const LATENCY_DIRECTIONS = 4;

export interface AgentGroup {
  g: number;
  name: string;
  /** Agent type of the model. */
  kind: string;
  count: number;
  firstAgent: number;
  family: FamilyId | null;
  familyIndex: FamilyIndex;
}

export interface AgentStoreOptions {
  /** Quanta retained by the per-quantum rings (order counts, aggressor volume). */
  historyQuanta: number;
  /** Low-cadence blocks retained by the account series (one per simulated second). */
  accountBlocks: number;
  /** Low-cadence blocks that make up the "recent" latency histograms. */
  latencyWindowBlocks: number;
}

export const DEFAULT_AGENT_OPTIONS: AgentStoreOptions = {
  historyQuanta: 36_000,
  accountBlocks: 3_600,
  latencyWindowBlocks: 60,
};

/** What the store of the feed hands over for each quantum (a subset of `QuantumInfo`). */
export interface AgentQuantum {
  endNs: number;
  tradeFrom: number;
  tradeTo: number;
  slow: SlowBlock | null;
  flowCount(group: number, kind: number): number;
}

/** A selection of groups: one id, several ids, or -1 for all of them. */
export type GroupSelection = number | readonly number[];

/**
 * Order messages per quantum, group and kind. Quantum `i` is the i-th quantum since the store of the feed
 * started (the same index as its touch series). Counts saturate at 65 535 per cell.
 */
export class FlowRing {
  readonly capacity: number;
  readonly groups: number;
  /** Quanta written so far. */
  total = 0;
  private readonly stride: number;
  private readonly data: Uint16Array;

  constructor(capacity: number, groups: number) {
    this.capacity = capacity;
    this.groups = groups;
    this.stride = (groups + RESERVED_SLOTS) * FLOW_KIND_COUNT;
    this.data = new Uint16Array(capacity * this.stride);
  }

  /** Index of the oldest quantum still retained. */
  get first(): number {
    return Math.max(0, this.total - this.capacity);
  }

  get byteLength(): number {
    return this.data.byteLength;
  }

  push(quantum: AgentQuantum): void {
    const base = (this.total % this.capacity) * this.stride;
    const data = this.data;
    const slots = this.groups + RESERVED_SLOTS;
    for (let slot = 0; slot < slots; slot++) {
      const g = slotGroupId(slot, this.groups);
      for (let kind = 0; kind < FLOW_KIND_COUNT; kind++) {
        const count = quantum.flowCount(g, kind);
        data[base + slot * FLOW_KIND_COUNT + kind] = count > 65_535 ? 65_535 : count;
      }
    }
    this.total++;
  }

  /** Messages of one kind in one quantum; group -1 sums all groups (reserved ones too), kind -1 all kinds. */
  at(index: number, group: number, kind: number): number {
    if (index < this.first || index >= this.total) return 0;
    const base = (index % this.capacity) * this.stride;
    const data = this.data;
    const slot = group < 0 ? 0 : groupSlot(group, this.groups);
    if (slot < 0) return 0;
    const g0 = slot;
    const g1 = group < 0 ? this.groups + RESERVED_SLOTS : slot + 1;
    const k0 = kind < 0 ? 0 : kind;
    const k1 = kind < 0 ? FLOW_KIND_COUNT : Math.min(FLOW_KIND_COUNT, kind + 1);
    let sum = 0;
    for (let g = g0; g < g1; g++) {
      for (let k = k0; k < k1; k++) sum += data[base + g * FLOW_KIND_COUNT + k];
    }
    return sum;
  }

  /** Messages over the quanta `[from, to)` (clipped to what is retained). */
  sum(from: number, to: number, group: number, kind: number): number {
    const lo = Math.max(from, this.first);
    const hi = Math.min(to, this.total);
    let sum = 0;
    for (let i = lo; i < hi; i++) sum += this.at(i, group, kind);
    return sum;
  }

  /** Per-quantum counts over `[from, to)`, written into `out` (one value per quantum; 0 where not retained). */
  series(from: number, to: number, group: number, kind: number, out: Float64Array = new Float64Array(Math.max(0, to - from))): Float64Array {
    for (let i = from; i < to; i++) out[i - from] = this.at(i, group, kind);
    return out;
  }

  clear(): void {
    this.total = 0;
  }
}

/**
 * Aggressor volume by taker group and the taker × maker matrix, from the group ids of the trades. Arrays are
 * indexed by slot (`groupSlot`): the groups of the feed, then the own desk, the seeded liquidity and unknown.
 */
export class TakerVolume {
  readonly capacity: number;
  /** Groups of the feed. */
  readonly groups: number;
  /** Slots of every per-group array: the groups and the reserved ids. */
  readonly slots: number;
  /** Quanta written so far (same index as `FlowRing`). */
  total = 0;
  /** Lots bought and sold as taker since the store started, `[slot * 2 + (0 buy | 1 sell)]`. */
  readonly cumulative: Float64Array;
  /** Lots traded since the store started, `[takerSlot * slots + makerSlot]`. */
  readonly matrix: Float64Array;
  /** Number of trades behind each cell of `matrix`. */
  readonly matrixTrades: Float64Array;
  /** Lots of the trades whose taker is unknown (group 255) or not a group of this feed. */
  unattributed = 0;
  private readonly perQuantum: Float32Array;

  constructor(capacity: number, groups: number) {
    this.capacity = capacity;
    this.groups = groups;
    const slots = (this.slots = groups + RESERVED_SLOTS);
    this.cumulative = new Float64Array(slots * 2);
    this.matrix = new Float64Array(slots * slots);
    this.matrixTrades = new Float64Array(slots * slots);
    this.perQuantum = new Float32Array(capacity * slots * 2);
  }

  get first(): number {
    return Math.max(0, this.total - this.capacity);
  }

  get byteLength(): number {
    return this.perQuantum.byteLength + this.cumulative.byteLength + this.matrix.byteLength * 2;
  }

  /** Adds the trades `[from, to)` of the ring as one quantum. */
  push(trades: TradeRing, from: number, to: number): void {
    const { groups, slots } = this;
    const base = (this.total % this.capacity) * slots * 2;
    const row = this.perQuantum;
    row.fill(0, base, base + slots * 2);
    const mask = trades.mask;
    for (let seq = from; seq < to; seq++) {
      const at = seq & mask;
      const qty = trades.q[at];
      const taker = groupSlot(trades.tg[at], groups);
      const maker = groupSlot(trades.mg[at], groups);
      if (taker < 0 || trades.tg[at] === NO_GROUP_ID) this.unattributed += qty;
      if (taker < 0) continue;
      const side = trades.a[at] > 0 ? 0 : 1;
      row[base + taker * 2 + side] += qty;
      this.cumulative[taker * 2 + side] += qty;
      if (maker >= 0) {
        this.matrix[taker * slots + maker] += qty;
        this.matrixTrades[taker * slots + maker]++;
      }
    }
    this.total++;
  }

  /** Lots bought (`side` +1) or sold (-1) as taker by a group in one quantum; `side` 0 gives both. */
  at(index: number, group: number, side: number): number {
    const slot = groupSlot(group, this.groups);
    if (index < this.first || index >= this.total || slot < 0) return 0;
    const base = (index % this.capacity) * this.slots * 2 + slot * 2;
    if (side > 0) return this.perQuantum[base];
    if (side < 0) return this.perQuantum[base + 1];
    return this.perQuantum[base] + this.perQuantum[base + 1];
  }

  /** Taker lots of a group over the quanta `[from, to)`: `[bought, sold]`. */
  sum(from: number, to: number, group: number): [number, number] {
    const lo = Math.max(from, this.first);
    const hi = Math.min(to, this.total);
    let buy = 0;
    let sell = 0;
    for (let i = lo; i < hi; i++) {
      buy += this.at(i, group, 1);
      sell += this.at(i, group, -1);
    }
    return [buy, sell];
  }

  /**
   * The taker × maker matrix of the trades stamped in `[fromNs, toNs)`, in lots, read from the trade ring
   * (so it is limited to the trades the ring still holds). `out` is `[takerSlot * slots + makerSlot]`.
   */
  matrixBetween(trades: TradeRing, fromNs: number, toNs: number, out: Float64Array = new Float64Array(this.slots * this.slots)): Float64Array {
    out.fill(0);
    const { groups, slots } = this;
    const mask = trades.mask;
    for (let seq = trades.lowerBound(fromNs); seq < trades.count; seq++) {
      const at = seq & mask;
      if (trades.ts[at] >= toNs) break;
      const taker = groupSlot(trades.tg[at], groups);
      const maker = groupSlot(trades.mg[at], groups);
      if (taker >= 0 && maker >= 0) out[taker * slots + maker] += trades.q[at];
    }
    return out;
  }

  clear(): void {
    this.total = 0;
    this.unattributed = 0;
    this.cumulative.fill(0);
    this.matrix.fill(0);
    this.matrixTrades.fill(0);
  }
}

/**
 * Inventory and money of each group over time, one point per low-cadence block. Everything is the change
 * since the first block the store received (the baseline), summed over the agents of the group, in asset
 * units (see the top of the file).
 */
/** Sums kept per group in `AccountSeries`: base, quote, maker and taker notional, the model's fees in each asset. */
const SUMS = 6;

export class AccountSeries {
  readonly groups: readonly AgentGroup[];
  /** End of the frame the block came with, in seconds of session time. */
  readonly t: MirrorRing;
  /** Mid at that instant, in quote units per base unit (USDT per BTC). */
  readonly mid: MirrorRing;
  /** Per group id: base held, in base units. */
  readonly inventory: readonly MirrorRing[];
  /** Per group id: quote balance, in quote units. */
  readonly cash: readonly MirrorRing[];
  /** Per group id: maker and taker notional, in quote units. */
  readonly makerNotional: readonly MirrorRing[];
  readonly takerNotional: readonly MirrorRing[];
  /**
   * Per group id: fees the simulator charged in the quote asset (quote units) and in the base asset (base units);
   * NaN in blocks without them. Valued at the mid of their block they are the model's fees in quote units.
   */
  readonly feeQuote: readonly MirrorRing[];
  readonly feeBase: readonly MirrorRing[];
  /** The per-agent columns of the latest block. */
  latest: NonNullable<SlowBlock["acct"]> | null = null;
  /**
   * Whether the blocks carry the model's fees (`acct.feeq` / `feeb`), as far as the latest one tells. Without them only
   * the "model" schedule can be read: the balances as they are.
   */
  hasFee = false;
  /**
   * The columns of the first block, which every later one is subtracted from agent by agent before adding up a
   * group: the differences are small, so a group of large balances (the seats hold 10^7 BTC) loses no more than
   * the rounding of the columns themselves.
   */
  private baseline: { quote: Float64Array; base: Float64Array; mkr: Float64Array; tkr: Float64Array; feeq: Float64Array | null; feeb: Float64Array | null } | null = null;
  private readonly sums: Float64Array;

  constructor(groups: readonly AgentGroup[], groupIds: number, capacity: number) {
    this.groups = groups;
    const rings = () => Array.from({ length: groupIds }, () => new MirrorRing(capacity));
    this.t = new MirrorRing(capacity);
    this.mid = new MirrorRing(capacity);
    this.inventory = rings();
    this.cash = rings();
    this.makerNotional = rings();
    this.takerNotional = rings();
    this.feeQuote = rings();
    this.feeBase = rings();
    this.sums = new Float64Array(groupIds * SUMS);
  }

  /** Blocks received so far (also the index of the next one). */
  get total(): number {
    return this.t.total;
  }

  /** Index of the oldest block still retained. */
  get first(): number {
    return this.t.first;
  }

  get byteLength(): number {
    return this.t.byteLength * (2 + this.inventory.length * SUMS);
  }

  /** Takes in one block; `midPrice` is the mid in quote units per base unit. */
  push(acct: NonNullable<SlowBlock["acct"]>, tSeconds: number, midPrice: number): void {
    const sums = this.sums;
    sums.fill(0);
    const agents = acct.quote.length;
    const withFee = acct.feeq !== undefined && acct.feeb !== undefined && acct.feeq.length === agents && acct.feeb.length === agents;
    if (!this.baseline) {
      this.baseline = {
        quote: acct.quote.slice(),
        base: acct.base.slice(),
        mkr: acct.mkr.slice(),
        tkr: acct.tkr.slice(),
        feeq: withFee ? acct.feeq!.slice() : null,
        feeb: withFee ? acct.feeb!.slice() : null,
      };
    }
    const baseline = this.baseline;
    // An agent the baseline lacks starts from zero; fees the baseline lacks are unknown.
    const before = (column: Float64Array, agent: number) => (agent < column.length ? column[agent] : 0);
    const feeKnown = withFee && baseline.feeq !== null && baseline.feeb !== null;
    for (const group of this.groups) {
      const to = Math.min(agents, group.firstAgent + group.count);
      let quote = 0;
      let base = 0;
      let maker = 0;
      let taker = 0;
      let paidQuote = 0;
      let paidBase = 0;
      for (let agent = group.firstAgent; agent < to; agent++) {
        quote += acct.quote[agent] - before(baseline.quote, agent);
        base += acct.base[agent] - before(baseline.base, agent);
        maker += acct.mkr[agent] - before(baseline.mkr, agent);
        taker += acct.tkr[agent] - before(baseline.tkr, agent);
        if (feeKnown) {
          paidQuote += acct.feeq![agent] - before(baseline.feeq!, agent);
          paidBase += acct.feeb![agent] - before(baseline.feeb!, agent);
        }
      }
      const at = group.g * SUMS;
      sums[at] += base;
      sums[at + 1] += quote;
      sums[at + 2] += maker;
      sums[at + 3] += taker;
      sums[at + 4] += feeKnown ? paidQuote : Number.NaN;
      sums[at + 5] += feeKnown ? paidBase : Number.NaN;
    }
    this.t.push(tSeconds);
    this.mid.push(midPrice);
    for (let g = 0; g < this.inventory.length; g++) {
      const at = g * SUMS;
      this.inventory[g].push(sums[at]);
      this.cash[g].push(sums[at + 1]);
      this.makerNotional[g].push(sums[at + 2]);
      this.takerNotional[g].push(sums[at + 3]);
      this.feeQuote[g].push(sums[at + 4]);
      this.feeBase[g].push(sums[at + 5]);
    }
    this.latest = acct;
    this.hasFee = withFee;
  }

  /**
   * Profit and loss of a selection of groups at block `index`, in quote units: the money that came in plus the
   * inventory marked at the mid (the balances, which already paid the model's fees); under an accounting
   * schedule, plus the model's fees (those in base marked at the same mid) and minus the schedule's on the maker
   * and taker notional: `quote + feeq + (base + feeb)·mid − S(maker, taker)`, from the baseline.
   */
  pnl(selection: GroupSelection, index: number, schedule: FeeSchedule): number {
    if (index < this.first || index >= this.total) return Number.NaN;
    const mid = this.mid.at(index);
    let total = 0;
    for (const g of this.select(selection)) {
      total +=
        this.cash[g].at(index) +
        this.inventory[g].at(index) * mid +
        repricing(schedule, this.makerNotional[g].at(index), this.takerNotional[g].at(index), this.modelFeeAt(g, index, mid));
    }
    return total;
  }

  /** `pnl` over the blocks `[from, to)`, one value per block. */
  pnlSeries(selection: GroupSelection, schedule: FeeSchedule, from: number, to: number, out: Float64Array = new Float64Array(Math.max(0, to - from))): Float64Array {
    for (let i = from; i < to; i++) out[i - from] = this.pnl(selection, i, schedule);
    return out;
  }

  /** Inventory of a selection of groups at block `index`, in base units. */
  inventoryAt(selection: GroupSelection, index: number): number {
    if (index < this.first || index >= this.total) return Number.NaN;
    let total = 0;
    for (const g of this.select(selection)) total += this.inventory[g].at(index);
    return total;
  }

  inventorySeries(selection: GroupSelection, from: number, to: number, out: Float64Array = new Float64Array(Math.max(0, to - from))): Float64Array {
    for (let i = from; i < to; i++) out[i - from] = this.inventoryAt(selection, i);
    return out;
  }

  /**
   * Fees a selection of groups has paid up to block `index` under a schedule, in quote units: the model's own
   * for "model", those in base valued at the mid of the block (NaN in blocks without them), the schedule's
   * otherwise.
   */
  feesAt(selection: GroupSelection, index: number, schedule: FeeSchedule): number {
    if (index < this.first || index >= this.total) return Number.NaN;
    let total = 0;
    for (const g of this.select(selection)) {
      total += feesUnder(schedule, this.makerNotional[g].at(index), this.takerNotional[g].at(index), this.modelFeeAt(g, index, this.mid.at(index)));
    }
    return total;
  }

  clear(): void {
    this.baseline = null;
    this.latest = null;
    this.hasFee = false;
    this.t.clear();
    this.mid.clear();
    for (const rings of [this.inventory, this.cash, this.makerNotional, this.takerNotional, this.feeQuote, this.feeBase]) {
      for (const ring of rings) ring.clear();
    }
  }

  /** The model's fees of group `g` at block `index`, in quote units: those in base valued at `mid`. */
  private modelFeeAt(g: number, index: number, mid: number): number {
    return this.feeQuote[g].at(index) + this.feeBase[g].at(index) * mid;
  }

  /** Base the simulator kept as fees from a selection of groups up to block `index`, in base units. */
  feeBaseAt(selection: GroupSelection, index: number): number {
    if (index < this.first || index >= this.total) return Number.NaN;
    let total = 0;
    for (const g of this.select(selection)) total += this.feeBase[g].at(index);
    return total;
  }

  private select(selection: GroupSelection): readonly number[] {
    if (typeof selection !== "number") return selection;
    if (selection < 0) return this.groups.map((group) => group.g);
    return selection < this.inventory.length ? [selection] : [];
  }
}

export type LatencyWindow = "all" | "recent";

/** Latency histograms per group and direction: since the store started, and over the latest blocks. */
export class LatencyHistograms {
  readonly groups: number;
  /** Samples whose group or direction this store does not know. */
  dropped = 0;
  private readonly all: Float64Array;
  private readonly recent: Float64Array;
  private readonly window: Array<NonNullable<SlowBlock["lat"]> | null>;
  private blocks = 0;

  constructor(groups: number, windowBlocks: number) {
    this.groups = groups;
    this.all = new Float64Array((groups + RESERVED_SLOTS) * LATENCY_DIRECTIONS * LATENCY_BINS);
    this.recent = new Float64Array(this.all.length);
    this.window = new Array<NonNullable<SlowBlock["lat"]> | null>(Math.max(1, windowBlocks)).fill(null);
  }

  get byteLength(): number {
    return this.all.byteLength * 2;
  }

  add(lat: NonNullable<SlowBlock["lat"]>): void {
    const slot = this.blocks % this.window.length;
    const evicted = this.window[slot];
    if (evicted) this.apply(evicted, this.recent, -1);
    // The columns may alias the buffer of their message: keep a copy for the day they are subtracted.
    const kept = { g: lat.g.slice(), dir: lat.dir.slice(), bin: lat.bin.slice(), c: lat.c.slice() };
    this.window[slot] = kept;
    this.blocks++;
    this.apply(kept, this.recent, 1);
    this.dropped += this.apply(kept, this.all, 1);
  }

  /** The 96 bins of a group and direction (a view: do not write into it). */
  histogram(group: number, direction: number, window: LatencyWindow = "all"): Float64Array {
    const source = window === "all" ? this.all : this.recent;
    const slot = groupSlot(group, this.groups);
    if (slot < 0 || direction < 0 || direction >= LATENCY_DIRECTIONS) return source.subarray(0, 0);
    const at = (slot * LATENCY_DIRECTIONS + direction) * LATENCY_BINS;
    return source.subarray(at, at + LATENCY_BINS);
  }

  count(group: number, direction: number, window: LatencyWindow = "all"): number {
    let n = 0;
    for (const c of this.histogram(group, direction, window)) n += c;
    return n;
  }

  /**
   * Approximate quantile, in ns: the bin that holds it is found exactly and the value is interpolated inside
   * the bin. NaN without samples.
   */
  quantileNs(group: number, direction: number, q: number, window: LatencyWindow = "all"): number {
    const bins = this.histogram(group, direction, window);
    const n = this.count(group, direction, window);
    if (n === 0) return Number.NaN;
    const target = Math.min(1, Math.max(0, q)) * n;
    let seen = 0;
    for (let bin = 0; bin < bins.length; bin++) {
      const c = bins[bin];
      if (c === 0) continue;
      if (seen + c >= target) {
        if (bin === 0) return 0;
        const lo = latencyBinFloorNs(bin);
        const hi = latencyBinFloorNs(bin + 1);
        return lo + (hi - lo) * Math.min(1, Math.max(0, (target - seen) / c));
      }
      seen += c;
    }
    return latencyBinFloorNs(bins.length);
  }

  clear(): void {
    this.all.fill(0);
    this.recent.fill(0);
    this.window.fill(null);
    this.blocks = 0;
    this.dropped = 0;
  }

  private apply(lat: NonNullable<SlowBlock["lat"]>, into: Float64Array, sign: number): number {
    let dropped = 0;
    for (let i = 0; i < lat.c.length; i++) {
      const slot = groupSlot(lat.g[i], this.groups);
      const dir = lat.dir[i];
      const bin = lat.bin[i];
      if (slot < 0 || dir >= LATENCY_DIRECTIONS || bin >= LATENCY_BINS) {
        dropped += lat.c[i];
        continue;
      }
      into[(slot * LATENCY_DIRECTIONS + dir) * LATENCY_BINS + bin] += sign * lat.c[i];
    }
    return dropped;
  }
}

/** Slot of `familiesAt` for liquidity of no family: a group outside the model, or an unknown group (255). */
export const OWNER_SLOT_OTHER = FAMILIES.length;
/** Slot of `familiesAt` for the initial liquidity seeded by the exchange (group 254). */
export const OWNER_SLOT_SEEDED = FAMILIES.length + 1;
/** Slots `familiesAt` writes: the families, then "other", then the seeded liquidity. */
export const OWNER_SLOTS = FAMILIES.length + 2;

/**
 * Who owns the resting liquidity of the levels near the touch (the 20 best levels of each side), as of the
 * latest low-cadence block. The own desk (group 253) counts as the family "own".
 */
export class LiquidityOwners {
  readonly groups: readonly AgentGroup[];
  /** Bumped with every block. */
  version = 0;
  /** End of the frame the latest block came with, in ns; -1 before the first one. */
  atNs = -1;
  private readonly groupIds: number;
  /** Slots per level: the groups of the feed, then the reserved ids. */
  private readonly stride: number;
  private readonly familyOf: Int8Array;
  private readonly rows = new Map<number, number>();
  private matrix: Float64Array;
  private levels = 0;

  constructor(groups: readonly AgentGroup[], groupIds: number) {
    this.groups = groups;
    this.groupIds = groupIds;
    this.stride = groupIds + RESERVED_SLOTS;
    // Owner slot of each group slot: its family, "other", or the seeded liquidity.
    this.familyOf = new Int8Array(this.stride).fill(OWNER_SLOT_OTHER);
    for (const group of groups) this.familyOf[group.g] = group.familyIndex < 0 ? OWNER_SLOT_OTHER : group.familyIndex;
    this.familyOf[groupSlot(GROUP_OWN_DESK, groupIds)] = FAMILIES.indexOf("own");
    this.familyOf[groupSlot(GROUP_SEEDED, groupIds)] = OWNER_SLOT_SEEDED;
    this.matrix = new Float64Array(64 * this.stride);
  }

  /** Number of levels the latest block reported. */
  get size(): number {
    return this.levels;
  }

  set(own: NonNullable<SlowBlock["own"]>, atNs: number): void {
    const stride = this.stride;
    this.rows.clear();
    this.levels = 0;
    for (let i = 0; i < own.q.length; i++) {
      const slot = groupSlot(own.g[i], this.groupIds);
      if (slot < 0) continue;
      const key = LiquidityOwners.key(own.s[i], own.p[i]);
      let row = this.rows.get(key);
      if (row === undefined) {
        row = this.levels++;
        this.rows.set(key, row);
        if (this.levels * stride > this.matrix.length) {
          const grown = new Float64Array(this.matrix.length * 2);
          grown.set(this.matrix);
          this.matrix = grown;
        }
        this.matrix.fill(0, row * stride, (row + 1) * stride);
      }
      this.matrix[row * stride + slot] += own.q[i];
    }
    this.atNs = atNs;
    this.version++;
  }

  /**
   * Lots of each group at a level, into `out` by slot (`groupSlot`: the group ids of the feed, then the own
   * desk, the seeded liquidity and unknown); false when the level was not reported.
   */
  groupsAt(side: number, price: number, out: Float64Array): boolean {
    const row = this.rows.get(LiquidityOwners.key(side, price));
    if (row === undefined) return false;
    const stride = this.stride;
    for (let slot = 0; slot < stride && slot < out.length; slot++) out[slot] = this.matrix[row * stride + slot];
    return true;
  }

  /**
   * Lots of each family at a level, into `out` (`OWNER_SLOTS` long): one slot per family in the order of
   * `FAMILIES`, then `OWNER_SLOT_OTHER` (no family, or unknown), then `OWNER_SLOT_SEEDED` (the initial
   * liquidity of the exchange). False when the level was not reported.
   */
  familiesAt(side: number, price: number, out: Float64Array): boolean {
    const row = this.rows.get(LiquidityOwners.key(side, price));
    if (row === undefined) return false;
    out.fill(0);
    const stride = this.stride;
    for (let slot = 0; slot < stride; slot++) {
      const qty = this.matrix[row * stride + slot];
      if (qty === 0) continue;
      const at = this.familyOf[slot];
      if (at < out.length) out[at] += qty;
    }
    return true;
  }

  clear(): void {
    this.rows.clear();
    this.levels = 0;
    this.atNs = -1;
    this.version++;
  }

  private static key(side: number, price: number): number {
    // Prices are int32 offsets: twice the price plus the side bit stays an exact integer.
    return price * 2 + (side > 0 ? 1 : 0);
  }
}

/** One seat of the own desk. */
export interface SeatState {
  seat: string;
  /** Position, in lots. */
  position: number;
  /** Cash, in tick·lot. */
  cash: number;
  /** Open orders and the latest execution reports, as the server sent them. */
  open: ReadonlyArray<Record<string, unknown>>;
  reports: ReadonlyArray<Record<string, unknown>>;
}

export interface SeatHistory {
  t: MirrorRing;
  position: MirrorRing;
  cash: MirrorRing;
}

function scalar(value: unknown): number {
  if (typeof value === "number") return value;
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const column = value as unknown as ArrayLike<number>;
    return column.length > 0 ? column[column.length - 1] : Number.NaN;
  }
  return Number.NaN;
}

/** The state of the own desk: the latest report of every seat and a short history of position and cash. */
export class DeskState {
  /** Latest state of every seat, in the order the server lists them. */
  seats: readonly SeatState[] = [];
  /** Bumped with every block that carried seats. */
  version = 0;
  private readonly history = new Map<string, SeatHistory>();
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  set(blocks: readonly SeatBlock[], tSeconds: number): void {
    const seats: SeatState[] = [];
    for (const block of blocks) {
      if (block === null || typeof block !== "object") continue;
      const seat: SeatState = {
        seat: String(block.seat),
        position: scalar(block.pos),
        cash: scalar(block.cash),
        open: Array.isArray(block.open) ? block.open : [],
        reports: Array.isArray(block.reports) ? block.reports : [],
      };
      seats.push(seat);
      let history = this.history.get(seat.seat);
      if (!history) {
        history = { t: new MirrorRing(this.capacity), position: new MirrorRing(this.capacity), cash: new MirrorRing(this.capacity) };
        this.history.set(seat.seat, history);
      }
      history.t.push(tSeconds);
      history.position.push(seat.position);
      history.cash.push(seat.cash);
    }
    this.seats = seats;
    this.version++;
  }

  seat(id: string): SeatState | null {
    return this.seats.find((seat) => seat.seat === id) ?? null;
  }

  historyOf(id: string): SeatHistory | null {
    return this.history.get(id) ?? null;
  }

  clear(): void {
    this.seats = [];
    this.history.clear();
    this.version++;
  }
}

export class AgentStore {
  readonly options: AgentStoreOptions;
  /** The groups of the feed, in the order of the session description. */
  readonly groups: readonly AgentGroup[];
  /** One more than the largest group id: the size of every per-group array. */
  readonly groupIds: number;
  readonly flow: FlowRing;
  readonly takers: TakerVolume;
  readonly accounts: AccountSeries;
  readonly latency: LatencyHistograms;
  readonly owners: LiquidityOwners;
  readonly desk: DeskState;
  /** Bumped with every low-cadence block. */
  slowVersion = 0;

  private readonly priceBase: number;
  private readonly tickSize: number;

  constructor(feed: FeedDescription, options: Partial<AgentStoreOptions> = {}) {
    this.options = { ...DEFAULT_AGENT_OPTIONS, ...options };
    this.priceBase = feed.price_base;
    this.tickSize = feed.tick_size;
    this.groups = (feed.groups ?? []).map((group) => {
      const family = familyOfGroup(group.name);
      return {
        g: group.g,
        name: group.name,
        kind: group.kind,
        count: group.count,
        firstAgent: group.first_agent,
        family,
        familyIndex: familyIndex(family),
      };
    });
    this.groupIds = this.groups.reduce((max, group) => Math.max(max, group.g + 1), 0);
    const { historyQuanta, accountBlocks, latencyWindowBlocks } = this.options;
    this.flow = new FlowRing(historyQuanta, this.groupIds);
    this.takers = new TakerVolume(historyQuanta, this.groupIds);
    this.accounts = new AccountSeries(this.groups, this.groupIds, accountBlocks);
    this.latency = new LatencyHistograms(this.groupIds, latencyWindowBlocks);
    this.owners = new LiquidityOwners(this.groups, this.groupIds);
    this.desk = new DeskState(accountBlocks);
  }

  /** The group with a given id or name. */
  group(idOrName: number | string): AgentGroup | null {
    return this.groups.find((group) => (typeof idOrName === "number" ? group.g === idOrName : group.name === idOrName)) ?? null;
  }

  /** Ids of the groups of a family, in the order of the session description. */
  groupsOfFamily(family: FamilyId): number[] {
    return this.groups.filter((group) => group.family === family).map((group) => group.g);
  }

  get byteLength(): number {
    return this.flow.byteLength + this.takers.byteLength + this.accounts.byteLength + this.latency.byteLength;
  }

  /**
   * Takes in one quantum. `trades` is the trade ring of the feed and `midOffset` the mid at the end of the
   * quantum, as a tick offset.
   */
  quantum(quantum: AgentQuantum, trades: TradeRing, midOffset: number): void {
    this.flow.push(quantum);
    this.takers.push(trades, quantum.tradeFrom, quantum.tradeTo);
    const slow = quantum.slow;
    if (!slow) return;
    const tSeconds = quantum.endNs / 1e9;
    if (slow.acct) this.accounts.push(slow.acct, tSeconds, (this.priceBase + midOffset) * this.tickSize);
    if (slow.lat) this.latency.add(slow.lat);
    if (slow.own) this.owners.set(slow.own, quantum.endNs);
    if (Array.isArray(slow.seats)) this.desk.set(slow.seats, tSeconds);
    this.slowVersion++;
  }

  clear(): void {
    this.flow.clear();
    this.takers.clear();
    this.accounts.clear();
    this.latency.clear();
    this.owners.clear();
    this.desk.clear();
    this.slowVersion++;
  }
}
