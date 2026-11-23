// Fee schedules for reading the profit and loss.
//
// The simulator charges its own fees inside the balances (the buyer in the base asset, the seller in the quote,
// 0 to 10 bp by group), and the server sends, per agent, the cumulative fees it paid in each asset (`acct.feeq`
// in quote units, `acct.feeb` in base units). The schedule "model" reads the balances as they are. The accounting
// schedules (retail, VIP9, ...) say what a group would have paid on its maker and taker notional instead: the
// model's fees are given back and the schedule's taken, `P&L = quote + feeq + (base + feeb)·mid − S(maker, taker)`
// from the baseline, without simulating again. Over a closed market it adds up to exactly minus the schedule's
// fees. The model's fees in quote units are `feeq + feeb·mid`: the base kept as fees, valued at the mid.

export interface FeeSchedule {
  id: FeeScheduleId;
  /** Fee on maker notional, in basis points (negative = rebate); 0 for the model's own fees. */
  makerBp: number;
  /** Fee on taker notional, in basis points; 0 for the model's own fees. */
  takerBp: number;
  /** True for the fees the simulator charged (the balances as they are). */
  model?: true;
}

export type FeeScheduleId = "model" | "retail" | "vip9" | "lp_rebate" | "zero";

export const FEE_SCHEDULES: Readonly<Record<FeeScheduleId, FeeSchedule>> = {
  model: { id: "model", makerBp: 0, takerBp: 0, model: true },
  retail: { id: "retail", makerBp: 10, takerBp: 10 },
  vip9: { id: "vip9", makerBp: 1.1, takerBp: 2.3 },
  lp_rebate: { id: "lp_rebate", makerBp: -0.8, takerBp: 2.3 },
  zero: { id: "zero", makerBp: 0, takerBp: 0 },
};

/** Every schedule, the model's first (the default). */
export const FEE_SCHEDULE_IDS: readonly FeeScheduleId[] = ["model", "retail", "vip9", "lp_rebate", "zero"];

/** The schedule shown when nothing else was chosen, and the only one for a source that sends no fee. */
export const DEFAULT_FEE_SCHEDULE: FeeScheduleId = "model";

/** Fees of an accounting schedule on a maker and a taker notional, in the unit of the notionals (0 for "model"). */
export function feesOn(schedule: FeeSchedule, makerNotional: number, takerNotional: number): number {
  return (schedule.makerBp * makerNotional + schedule.takerBp * takerNotional) / 1e4;
}

/**
 * Fees paid under a schedule, in the unit of the notionals: the model's own `modelFee` for "model", the
 * schedule's on the notional otherwise. `modelFee` is NaN when the source does not send it.
 */
export function feesUnder(schedule: FeeSchedule, makerNotional: number, takerNotional: number, modelFee: number): number {
  return schedule.model ? modelFee : feesOn(schedule, makerNotional, takerNotional);
}

/**
 * What a schedule adds to the P&L of the balances, which already paid `modelFee`: nothing for "model"; for any
 * other, the model's fee given back and the schedule's taken (NaN when the source sends no fee).
 */
export function repricing(schedule: FeeSchedule, makerNotional: number, takerNotional: number, modelFee: number): number {
  return schedule.model ? 0 : modelFee - feesOn(schedule, makerNotional, takerNotional);
}
