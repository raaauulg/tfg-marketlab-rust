// Interface strings of the fixed instant of Mercado: the chip of the bar, the headers of the panels that show it,
// «Go to» in the rewinder and the keys (English). Same rules as `en.ts`.

import type { instantEs } from "./instant.es";

export const instantEn: Record<keyof typeof instantEs, string> = {
  "instant.chip": "Instant {clock}",
  "instant.chipTitle": "Fixed instant: the panels of Market show the exact state at {clock}. ← / → move it by 100 ms (with Shift, 1 s); Esc releases it.",
  "instant.release": "Release the instant (Esc)",
  "instant.at": "at {clock}",
  "instant.badgeTitle": "This panel shows the exact state at the fixed instant, {clock}, not the present. Esc releases it.",
  "instant.outsideShort": "not in memory",
  "instant.outside": "The instant {clock} is no longer in memory: one can be fixed between {from} and {to}. Esc releases it.",
  "instant.outsideEmpty": "The instant {clock} is not in memory. Esc releases it.",
  "instant.goto": "Go to",
  "instant.gotoTitle": "Fixes the instant at a session time (hh:mm:ss or hh:mm:ss{sep}d) and brings the window there. In memory: from {from} to {to}.",
  "instant.gotoEmpty": "Nothing is in memory yet.",
  "instant.gotoInvalid": "“{text}” is not a time: write it as hh:mm:ss or hh:mm:ss{sep}d.",
  "instant.gotoOutside": "{clock} is outside the memory: it holds {from} to {to}.",
  "instant.ladder.ownerLive": "Who provides the liquidity is only known for the present: at a fixed instant the bars go by side.",
  "instant.lanes.at": "at {clock}",
  "instant.strip.at": "at {clock}",
  "instant.strip.status": "value at {clock}",
};
