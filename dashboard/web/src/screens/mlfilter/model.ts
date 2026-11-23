// What the filtering screen reads from the published block: the entries of the net P&L table grouped by base signal,
// the kind of each entry, the passive fill as the documents write it, and the figures of the header.
// Pure functions over `MlfilterBlock` (and the fee tables of the crossover block), so that the tests can check them.

import type { EnvId, Estimate, FeeId, MlfilterBlock, MlfilterEntry, XoverBlock } from "../../data/results";

export type Base = "T3" | "T4" | "T5";
export type EntryKind = "unfiltered" | "track0" | "track1" | "track2" | "track3" | "gap";

/** The environments of the tables, as the approved design draws them (R3sh1 stays in the tooltips of the sources). */
export const TABLE_ENVS: readonly EnvId[] = ["R1", "R2", "R3sh2", "R3"];
export const BASES: readonly Base[] = ["T3", "T4", "T5"];
/** The dislocation rule, a fixed rule without learning that only pays inside the simulator. */
export const GAP_ENTRY = "t1_T4_gap";

export function entryOf(m: MlfilterBlock, id: string): MlfilterEntry | null {
  return m.meta.entries.find((e) => e.id === id) ?? null;
}

export function kindOf(m: MlfilterBlock, id: string): EntryKind {
  if (id === GAP_ENTRY) return "gap";
  return entryOf(m, id)?.track ?? "unfiltered";
}

/** The rows of the net P&L table: per base, the unfiltered signal, then one main entry per track (and the rule). */
export function tableEntries(m: MlfilterBlock): { base: Base; entries: string[] }[] {
  return BASES.map((base) => {
    const main = m.meta.entries.filter((e) => e.base === base && e.role === "main").map((e) => e.id);
    const extra = m.meta.entries.filter((e) => e.base === base && e.role === "ablation").map((e) => e.id);
    return { base, entries: [base, ...main, ...extra] };
  });
}

export function pnlOf(m: MlfilterBlock, entry: string, env: EnvId, fee: FeeId): Estimate | null {
  return m.pnl.rows.find((r) => r.entry === entry && r.env === env && r.fee === fee)?.pnl ?? null;
}

/** An entry that accepts no event at all in an environment (its P&L is exactly zero). */
export function acceptsNothing(m: MlfilterBlock, entry: string, env: EnvId): boolean {
  const row = m.acceptance.rows.find((r) => r.entry === entry && r.env === env);
  return row !== undefined && row.acceptedPerWindow === 0;
}

/** Decimals of a net P&L figure: one below 10 in size, none above. */
export const netDecimals = (value: number): number => (Math.abs(value) < 10 ? 1 : 0);

/**
 * Passive fill in percent with the precision the documents publish: two decimals below 2 % (1,00 %, 0,23 %), one
 * above (44,7 %, 78,0 %).
 */
export function fillPercent(fraction: number): { value: number; decimals: number } {
  const value = fraction * 100;
  return { value, decimals: value < 2 ? 2 : 1 };
}

/** The spot round trip of a fee table (taker–taker, maker–taker, maker–maker), from the crossover definitions. */
export function roundTrip(x: XoverBlock, fee: FeeId): { takerTaker: number; makerTaker: number; makerMaker: number } | null {
  return x.definitions.feeTables.find((f) => f.id === fee)?.spotRoundTripBp ?? null;
}

/** Gross edge per trade of the discovered rules in an environment where it is positive: [lowest, highest]. */
export function rulesGrossRange(m: MlfilterBlock, env: EnvId): [number, number] | null {
  const values = m.grossEdge.rows
    .filter((r) => r.track === "track3" && r.env === env && r.grossPerTrade !== null && r.grossPerTrade.value > 0)
    .map((r) => r.grossPerTrade!.value);
  if (values.length === 0) return null;
  return [Math.min(...values), Math.max(...values)];
}

/** The best filter with the primary fee in the summary environment: the abstention row of the summary. */
export function abstention(m: MlfilterBlock) {
  return m.summary.rows.find((r) => r.track === "track0") ?? null;
}
