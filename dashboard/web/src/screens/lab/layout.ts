// The arrangement of the Laboratorio, from the approved design: parameters on the left (312 px), the comparison
// of A and B in the middle with the timeline, the impact and the studies under it, the injections and the own
// desk on the right (304 px).

import type { LayoutSpec } from "../../workspace/layouts";

export const LAB_LAYOUT: LayoutSpec = {
  id: "laboratorio",
  version: 1,
  root: {
    row: [
      { px: 312, panels: ["parameters"] },
      {
        weight: 1,
        column: [
          { panels: ["ab-compare"], weight: 1 },
          { panels: ["lab-timeline"], px: 76, fixed: true },
          { panels: ["impact"], px: 148, fixed: true },
          { panels: ["lab-studies"], px: 34, fixed: true },
        ],
      },
      { px: 304, column: [{ panels: ["injections"], weight: 1.05 }, { panels: ["desk"], weight: 1 }] },
    ],
  },
};
