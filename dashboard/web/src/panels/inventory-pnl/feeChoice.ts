// The accounting fee schedule chosen in the inventory and desk panels: one choice for both, remembered by
// the browser.

import { create } from "zustand";
import { FEE_SCHEDULE_IDS, type FeeScheduleId } from "../../core/agents";
import type { MessageKey } from "../../i18n";

const STORAGE_KEY = "marketlab.feeSchedule";

function initial(): FeeScheduleId {
  try {
    const saved = typeof window === "undefined" ? null : window.localStorage.getItem(STORAGE_KEY);
    if (saved && (FEE_SCHEDULE_IDS as readonly string[]).includes(saved)) return saved as FeeScheduleId;
  } catch {
    // Storage can be unavailable (private mode); retail is the default then.
  }
  return "retail";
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

/** Dictionary key of the name of a schedule. */
export function feeKey(schedule: FeeScheduleId): MessageKey {
  return `agents.fee.${schedule}` as MessageKey;
}
