// The fee schedule chosen in the inventory and desk panels: one choice for both, remembered by the browser.
// "model" (the fees the simulator charged, the balances as they are) is the default, and the only one a source
// without the model's fees can be read under.

import { create } from "zustand";
import { DEFAULT_FEE_SCHEDULE, FEE_SCHEDULE_IDS, type FeeScheduleId } from "../../core/agents";
import type { MessageKey } from "../../i18n";

// Version 2: "model" became the default; an older choice (retail was the default then) is not carried over.
const STORAGE_KEY = "marketlab.feeSchedule.v2";

function initial(): FeeScheduleId {
  try {
    const saved = typeof window === "undefined" ? null : window.localStorage.getItem(STORAGE_KEY);
    if (saved && (FEE_SCHEDULE_IDS as readonly string[]).includes(saved)) return saved as FeeScheduleId;
  } catch {
    // Storage can be unavailable (private mode); the default applies then.
  }
  return DEFAULT_FEE_SCHEDULE;
}

interface FeeChoice {
  schedule: FeeScheduleId;
  setSchedule(schedule: FeeScheduleId): void;
}

export const useFeeChoice = create<FeeChoice>((set) => ({
  schedule: initial(),
  setSchedule(schedule) {
    try {
      window.localStorage.setItem(STORAGE_KEY, schedule);
    } catch {
      // See `initial`.
    }
    set({ schedule });
  },
}));

/** The schedule to read under: the chosen one, or "model" when the source does not send the model's fees. */
export function effectiveSchedule(chosen: FeeScheduleId, modelFees: boolean): FeeScheduleId {
  return modelFees ? chosen : DEFAULT_FEE_SCHEDULE;
}

/** The schedules a source can be read under. */
export function scheduleOptions(modelFees: boolean): readonly FeeScheduleId[] {
  return modelFees ? FEE_SCHEDULE_IDS : [DEFAULT_FEE_SCHEDULE];
}

/** Dictionary key of the name of a schedule. */
export function feeKey(schedule: FeeScheduleId): MessageKey {
  return `agents.fee.${schedule}` as MessageKey;
}
