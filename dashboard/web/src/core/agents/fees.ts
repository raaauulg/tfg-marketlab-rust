// Accounting fee schedules: what a group would have paid on its maker and taker notional under each one.
// They are applied when reading the profit and loss, not by the simulator.

export interface FeeSchedule {
  id: FeeScheduleId;
  /** Fee on maker notional, in basis points (negative = rebate). */
  makerBp: number;
  /** Fee on taker notional, in basis points. */
  takerBp: number;
}

export type FeeScheduleId = "retail" | "vip9" | "lp_rebate" | "zero";

export const FEE_SCHEDULES: Readonly<Record<FeeScheduleId, FeeSchedule>> = {
  retail: { id: "retail", makerBp: 10, takerBp: 10 },
  vip9: { id: "vip9", makerBp: 1.1, takerBp: 2.3 },
  lp_rebate: { id: "lp_rebate", makerBp: -0.8, takerBp: 2.3 },
  zero: { id: "zero", makerBp: 0, takerBp: 0 },
};

export const FEE_SCHEDULE_IDS: readonly FeeScheduleId[] = ["retail", "vip9", "lp_rebate", "zero"];

/** Fees on a maker and a taker notional, in the unit of the notionals. */
export function feesOn(schedule: FeeSchedule, makerNotional: number, takerNotional: number): number {
  return (schedule.makerBp * makerNotional + schedule.takerBp * takerNotional) / 1e4;
}
