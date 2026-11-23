// What the crossover screen reads from the published block: the strategies of a set, the ranking of an environment
// with a fee table, the P&L cells, the concordance pairs, the terms of the decomposition and the execution cells.
// Pure functions over `XoverBlock`, so that the tests can check the figures without drawing anything.

import type { EnvId, Estimate, FeeId, MlfilterBlock, StrategyFamily, XoverBlock, XoverConcordanceRow, XoverDecompositionRow, XoverRankingRow } from "../../data/results";

export type StrategySet = "headline" | "full";

/** The four environments of the main comparison, in the order the screen draws them. */
export const MAIN_ENVS: readonly EnvId[] = ["R1", "R2", "R3sh2", "R3"];
/** The environments of the execution ranking. */
export const EXECUTION_ENVS: readonly EnvId[] = ["R1", "R2", "R3sh1", "R3sh2", "R3"];
/** The pairs of the concordance plot: those of the main comparison (R2lo and R2hi are a robustness check, told apart). */
export const ROBUSTNESS_ENVS: readonly EnvId[] = ["R2lo", "R2hi"];

export function strategiesOf(x: XoverBlock, set: StrategySet): string[] {
  return set === "headline" ? [...x.meta.headline] : [...x.meta.full];
}

export function familyOf(x: XoverBlock, id: string): StrategyFamily {
  return x.definitions.strategies.find((s) => s.id === id)?.family ?? "anchors";
}

export function strategyNameKey(x: XoverBlock, id: string): string {
  return x.definitions.strategies.find((s) => s.id === id)?.nameKey ?? id;
}

export function rankingRow(x: XoverBlock, fee: FeeId, env: EnvId): XoverRankingRow {
  const row = x.rankings.rows.find((r) => r.fee === fee && r.env === env);
  if (!row) throw new Error(`no ranking for ${fee} ${env}`);
  return row;
}

export function orderOf(row: XoverRankingRow, set: StrategySet): string[] {
  return set === "headline" ? row.headlineOrder : row.fullOrder;
}

export function rankOf(row: XoverRankingRow, set: StrategySet, id: string): number {
  return (set === "headline" ? row.headlineRank : row.fullRank)[id] ?? 0;
}

export function pnlOf(x: XoverBlock, fee: FeeId, env: EnvId, strategy: string): Estimate | null {
  return x.pnl.rows.find((r) => r.fee === fee && r.env === env && r.strategy === strategy)?.pnl ?? null;
}

/**
 * The study's P&L with the unfiltered bases T3, T4 and T5 at full precision. The study's table of means
 * (tab_pnl_completa.csv) is written to six significant figures, the filtering tracks publish the same means unrounded
 * (the extractor checks that they agree), and rounding a rounded value can land on the other integer (−20 852,49 is
 * written −20 852,5 and would show −20 853). Both screens show the bases from the unrounded figures, so they agree.
 */
export function withPreciseBases(x: XoverBlock, m: MlfilterBlock): XoverBlock {
  const precise = new Map(m.pnl.rows.filter((r) => /^T\d$/.test(r.entry)).map((r) => [`${r.entry}#${r.env}#${r.fee}`, r.pnl]));
  const rows = x.pnl.rows.map((r) => {
    const pnl = precise.get(`${r.strategy}#${r.env}#${r.fee}`);
    return pnl ? { ...r, pnl } : r;
  });
  // The table of the first track carries the unfiltered bases (the four tracks repeat them).
  const basesTable = m.pnl.source.find((ref) => ref.file.endsWith("tab_pnl.csv") && ref.file.includes("/mlfilter/"));
  return { ...x, pnl: { ...x.pnl, rows, source: basesTable ? [...x.pnl.source, basesTable] : x.pnl.source } };
}

/** An entry that does not trade in an environment: mean zero with a degenerate interval. */
export function inactive(e: Estimate): boolean {
  return e.value === 0 && (e.ci95 === null || (e.ci95[0] === 0 && e.ci95[1] === 0));
}

/** Decimals of a P&L figure in the tables: one below 1 in size, none above (as the approved design rounds them). */
export const pnlTableDecimals = (value: number): number => (Math.abs(value) < 1 ? 1 : 0);

/** The weight of the shading of a P&L cell: grows with |PnL| on a log scale, 0 to 1. */
export const pnlShade = (value: number): number => Math.min(1, Math.log10(1 + Math.abs(value)) / 4.6);

/** The concordance pairs of a fee table for the plot, from the most to the least concordant. */
export function concordancePairs(x: XoverBlock, fee: FeeId): XoverConcordanceRow[] {
  return x.concordance.rows
    .filter((r) => r.fee === fee && !ROBUSTNESS_ENVS.includes(r.a as EnvId) && !ROBUSTNESS_ENVS.includes(r.b as EnvId))
    .sort((p, q) => q.spearman.value - p.spearman.value);
}

export function concordanceOf(x: XoverBlock, fee: FeeId, pair: string): XoverConcordanceRow | null {
  return x.concordance.rows.find((r) => r.fee === fee && r.pair === pair) ?? null;
}

export function decompositionRows(x: XoverBlock, fee: FeeId, set: StrategySet): XoverDecompositionRow[] {
  const ids = strategiesOf(x, set);
  return ids.map((id) => x.decomposition.rows.find((r) => r.fee === fee && r.strategy === id)).filter((r): r is XoverDecompositionRow => r !== undefined);
}

/** The largest term in size of a decomposition row (the one the table writes in bold). */
export function largestTerm(row: XoverDecompositionRow): "costs" | "fidelity" | "response" {
  const terms = (["costs", "fidelity", "response"] as const).map((id) => ({ id, size: Math.abs(row[id]) }));
  return terms.reduce((a, b) => (b.size > a.size ? b : a)).id;
}

/** Implementation shortfall of an execution entry and its place among the five in that environment (1 = best). */
export function executionCell(x: XoverBlock, fee: FeeId, sizeBtc: number, env: EnvId, entry: string): { isBp: number; rank: number } | null {
  const row = x.execution.rows.find((r) => r.fee === fee && r.sizeBtc === sizeBtc && r.env === env && r.entry === entry);
  const order = x.execution.orders.find((o) => o.fee === fee && o.sizeBtc === sizeBtc && o.env === env);
  if (!row || !order) return null;
  return { isBp: row.isBp, rank: order.bestFirst.indexOf(entry) + 1 };
}

/** The verdict hypotheses keyed by id. */
export function hypothesis(x: XoverBlock, id: "H1" | "H2" | "H3" | "H4") {
  const h = x.verdicts.hypotheses.find((candidate) => candidate.id === id);
  if (!h) throw new Error(`no hypothesis ${id}`);
  return h;
}

/** The P&L of the shown set as CSV (strategy, environment, fee, mean, interval), for the export button. */
export function pnlCsv(x: XoverBlock, fee: FeeId, set: StrategySet): string {
  const lines = ["strategy,family,env,fee,mean_bp,ci95_low_bp,ci95_high_bp,windows"];
  for (const id of strategiesOf(x, set)) {
    for (const env of MAIN_ENVS) {
      const row = x.pnl.rows.find((r) => r.fee === fee && r.env === env && r.strategy === id);
      if (!row) continue;
      const ci = row.pnl.ci95;
      lines.push([id, row.family, env, fee, row.pnl.value, ci ? ci[0] : "", ci ? ci[1] : "", row.windows].join(","));
    }
  }
  return `${lines.join("\n")}\n`;
}
