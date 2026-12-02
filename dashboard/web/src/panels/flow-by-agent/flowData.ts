// The numbers of the flow panel, out of the agent store: aggressor volume (or order messages) per family in
// buckets of time, the share of each family, the taker × maker matrix by family, and message rates by family
// and kind. Pure functions over the store, so they are tested without a page.

import { FAMILIES, FLOW_KIND_COUNT, groupSlot, RESERVED_SLOTS, type AgentStore, type TakerVolume } from "../../core/agents";
import { GROUP_OWN_DESK, GROUP_SEEDED } from "../../core/protocol";
import type { TradeRing } from "../../core/store";

/** Families the flow is split into, in the order of `FAMILIES` (the four of the population and the desk). */
export const FLOW_FAMILY_COUNT = FAMILIES.length;
/** Index of the own desk in the family arrays. */
export const OWN_FAMILY = FAMILIES.indexOf("own");

export type FlowMeasure = "volume" | "messages";

/**
 * The family index (into `FAMILIES`) of every slot of the per-group arrays of the store (`groupSlot`), or -1
 * for a slot of no family (a group outside the model, the initial liquidity, an unknown group).
 */
export function slotFamilies(agents: AgentStore): Int8Array {
  const out = new Int8Array(agents.groupIds + RESERVED_SLOTS).fill(-1);
  for (const group of agents.groups) if (group.familyIndex >= 0) out[group.g] = group.familyIndex;
  out[groupSlot(GROUP_OWN_DESK, agents.groupIds)] = OWN_FAMILY;
  return out;
}

/** The wire ids of the groups that belong to some family, with their family index. */
function familyGroups(agents: AgentStore): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const group of agents.groups) if (group.familyIndex >= 0) out.push([group.g, group.familyIndex]);
  out.push([GROUP_OWN_DESK, OWN_FAMILY]);
  return out;
}

export interface FlowBuckets {
  /** Number of buckets. */
  count: number;
  /** Absolute quantum index at which each bucket starts. */
  startQ: Float64Array;
  /** Quanta of each bucket that the store holds (0 for a bucket entirely before the history). */
  covered: Float64Array;
  /** Per family (index of `FAMILIES`): the value of each bucket, in lots or in messages per second. */
  values: Float64Array[];
  /** Sum over the families of each bucket. */
  totals: Float64Array;
}

export interface BucketRequest {
  /** Quantum index (absolute) of the first quantum held by the per-quantum series (`FeedStore.baseQ`). */
  baseQ: number;
  /** Quanta received so far (`FeedStore.quanta`): the latest quantum is `baseQ + quanta − 1`. */
  quanta: number;
  quantumNs: number;
  /** Width of a bucket, in quanta. Buckets are aligned on multiples of it, counted from the session start. */
  bucketQuanta: number;
  /** Buckets wanted, the last one holding the latest quantum. */
  buckets: number;
  measure: FlowMeasure;
  /** Kind of order message (0 submit, 1 cancel, 2 amend, 3 reject), or -1 for all; only for messages. */
  kind: number;
}

/**
 * Aggressor volume (lots) or order messages (per second of the quanta held) of every family, bucket by
 * bucket. A bucket that is only partly held (the first quanta of the session, the bucket in progress) is a
 * rate over what is held for messages, and a plain sum for volume.
 */
export function bucketByFamily(agents: AgentStore, request: BucketRequest): FlowBuckets {
  const { baseQ, quanta, quantumNs, bucketQuanta, buckets, measure, kind } = request;
  const count = Math.max(0, Math.floor(buckets));
  const out: FlowBuckets = {
    count,
    startQ: new Float64Array(count),
    covered: new Float64Array(count),
    values: Array.from({ length: FLOW_FAMILY_COUNT }, () => new Float64Array(count)),
    totals: new Float64Array(count),
  };
  if (count === 0 || quanta <= 0) return out;
  const groups = familyGroups(agents);
  const ring = measure === "volume" ? agents.takers : agents.flow;
  const lastQ = baseQ + quanta - 1;
  const lastBucket = Math.floor(lastQ / bucketQuanta);
  const firstBucket = lastBucket - count + 1;
  const firstHeld = baseQ + ring.first;
  for (let b = 0; b < count; b++) {
    const q0 = (firstBucket + b) * bucketQuanta;
    out.startQ[b] = q0;
    const from = Math.max(q0, firstHeld);
    const to = Math.min(q0 + bucketQuanta, lastQ + 1);
    if (to <= from) continue;
    out.covered[b] = to - from;
    for (let q = from; q < to; q++) {
      const index = q - baseQ;
      for (const [g, family] of groups) {
        const value = measure === "volume" ? (ring as TakerVolume).at(index, g, 0) : agents.flow.at(index, g, kind);
        if (value !== 0) out.values[family][b] += value;
      }
    }
    if (measure === "messages") {
      const seconds = ((to - from) * quantumNs) / 1e9;
      for (const series of out.values) series[b] /= seconds;
    }
  }
  for (const series of out.values) for (let b = 0; b < count; b++) out.totals[b] += series[b];
  return out;
}

/**
 * Share of each family in the buckets, as fractions that add up to 1 (all zero without flow). For messages
 * the rates are weighted by the quanta each bucket covers, so a partial bucket counts for what it holds.
 */
export function familyShares(buckets: FlowBuckets, measure: FlowMeasure): Float64Array {
  const shares = new Float64Array(FLOW_FAMILY_COUNT);
  let total = 0;
  for (let f = 0; f < FLOW_FAMILY_COUNT; f++) {
    let sum = 0;
    for (let b = 0; b < buckets.count; b++) sum += buckets.values[f][b] * (measure === "messages" ? buckets.covered[b] : 1);
    shares[f] = sum;
    total += sum;
  }
  if (total > 0) for (let f = 0; f < FLOW_FAMILY_COUNT; f++) shares[f] /= total;
  return shares;
}

/** Columns of the taker × maker matrix: the five families, then the initial liquidity of the exchange. */
export const MATRIX_COLUMNS = FLOW_FAMILY_COUNT + 1;
export const SEEDED_COLUMN = FLOW_FAMILY_COUNT;

export interface FamilyMatrix {
  /** Lots, `[takerFamily * MATRIX_COLUMNS + makerColumn]`; rows are the families of `FAMILIES`. */
  lots: Float64Array;
  /** Lots of every attributed trade of the window (the sum of `lots`). */
  total: number;
}

/**
 * The taker × maker matrix of the trades stamped in `[fromNs, toNs)`, folded from groups into families. A
 * trade with a taker or a maker of no family (an unknown group) is left out; one against the initial
 * liquidity of the exchange goes to its own column.
 */
export function familyMatrix(agents: AgentStore, trades: TradeRing, fromNs: number, toNs: number): FamilyMatrix {
  const slots = agents.takers.slots;
  const bySlot = agents.takers.matrixBetween(trades, fromNs, toNs);
  const families = slotFamilies(agents);
  const seeded = groupSlot(GROUP_SEEDED, agents.groupIds);
  const lots = new Float64Array(FLOW_FAMILY_COUNT * MATRIX_COLUMNS);
  let total = 0;
  for (let taker = 0; taker < slots; taker++) {
    const row = families[taker];
    if (row < 0) continue;
    for (let maker = 0; maker < slots; maker++) {
      const qty = bySlot[taker * slots + maker];
      if (qty === 0) continue;
      const column = maker === seeded ? SEEDED_COLUMN : families[maker];
      if (column < 0) continue;
      lots[row * MATRIX_COLUMNS + column] += qty;
      total += qty;
    }
  }
  return { lots, total };
}

/**
 * Order messages per second of every family and kind over the quanta `[fromIndex, toIndex)` of the store
 * (indices since the store started), `[family * FLOW_KIND_COUNT + kind]`. Only the quanta still held count.
 */
export function messageRates(agents: AgentStore, fromIndex: number, toIndex: number, quantumNs: number): Float64Array {
  const out = new Float64Array(FLOW_FAMILY_COUNT * FLOW_KIND_COUNT);
  const from = Math.max(fromIndex, agents.flow.first);
  const to = Math.min(toIndex, agents.flow.total);
  if (to <= from) return out;
  const groups = familyGroups(agents);
  for (let i = from; i < to; i++) {
    for (const [g, family] of groups) {
      for (let kind = 0; kind < FLOW_KIND_COUNT; kind++) out[family * FLOW_KIND_COUNT + kind] += agents.flow.at(i, g, kind);
    }
  }
  const seconds = ((to - from) * quantumNs) / 1e9;
  for (let i = 0; i < out.length; i++) out[i] /= seconds;
  return out;
}
