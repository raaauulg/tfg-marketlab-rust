// Icons drawn here, as plain paths on a 10 × 10 grid.

import type { ReactElement } from "react";

const icon = (path: string): ReactElement => (
  <svg viewBox="0 0 10 10" aria-hidden="true" focusable="false">
    <path d={path} />
  </svg>
);

export const PlayIcon = (): ReactElement => icon("M2 1 L9 5 L2 9 Z");
export const PauseIcon = (): ReactElement => icon("M2 1 H4.2 V9 H2 Z M5.8 1 H8 V9 H5.8 Z");
export const ChevronIcon = (): ReactElement => icon("M1.5 3 L5 7.5 L8.5 3 Z");
export const PlusIcon = (): ReactElement => icon("M4.2 1 H5.8 V4.2 H9 V5.8 H5.8 V9 H4.2 V5.8 H1 V4.2 H4.2 Z");
export const MinusIcon = (): ReactElement => icon("M1 4.2 H9 V5.8 H1 Z");
export const TargetIcon = (): ReactElement =>
  icon("M5 0.5 A4.5 4.5 0 1 0 5 9.5 A4.5 4.5 0 1 0 5 0.5 Z M5 2 A3 3 0 1 1 5 8 A3 3 0 1 1 5 2 Z M5 3.6 A1.4 1.4 0 1 0 5 6.4 A1.4 1.4 0 1 0 5 3.6 Z");
export const HelpIcon = (): ReactElement =>
  icon("M3 3.4 C3 1.9 4 1 5.1 1 C6.3 1 7.2 1.8 7.2 3 C7.2 4.6 5.7 4.6 5.7 6.2 H4.4 C4.4 4.2 5.8 4.2 5.8 3.1 C5.8 2.6 5.5 2.3 5.1 2.3 C4.6 2.3 4.3 2.7 4.3 3.4 Z M4.3 7.4 H5.8 V9 H4.3 Z");
