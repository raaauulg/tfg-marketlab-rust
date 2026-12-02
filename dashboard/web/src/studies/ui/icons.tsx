// Status icons of the alerts, on the 10 × 10 grid of the other icons. Each severity has its own shape, so the
// state never rests on colour alone; the colour comes from the status tokens through the CSS class. On the
// charts the marks use the shapes of `panels/shared/marks`.

import type { ReactElement } from "react";
import type { AlertSeverity } from "../types";

const icon = (path: string, className: string): ReactElement => (
  <svg viewBox="0 0 10 10" aria-hidden="true" focusable="false" className={className}>
    <path d={path} />
  </svg>
);

/** The kinds of status icon: a severity, pending, calm and none (no rule watches the study). */
export type IconKind = AlertSeverity | "pending" | "good" | "none";

/** Warning: a triangle. Serious: a diamond. Critical: an octagon. Pending: a hollow circle. Calm: a dot. None: a dash. */
const PATHS: Record<IconKind, string> = {
  warning: "M5 0.8 L9.6 9 H0.4 Z",
  serious: "M5 0.4 L9.6 5 L5 9.6 L0.4 5 Z",
  critical: "M3.1 0.5 H6.9 L9.5 3.1 V6.9 L6.9 9.5 H3.1 L0.5 6.9 V3.1 Z",
  pending: "M5 0.8 A4.2 4.2 0 1 0 5 9.2 A4.2 4.2 0 1 0 5 0.8 Z M5 2.4 A2.6 2.6 0 1 1 5 7.6 A2.6 2.6 0 1 1 5 2.4 Z",
  good: "M5 2.5 A2.5 2.5 0 1 0 5 7.5 A2.5 2.5 0 1 0 5 2.5 Z",
  none: "M1.5 4.2 H8.5 V5.8 H1.5 Z",
};

export function StatusIcon({ kind }: { kind: IconKind }): ReactElement {
  return icon(PATHS[kind], `ml-status-icon ml-status-icon--${kind}`);
}
