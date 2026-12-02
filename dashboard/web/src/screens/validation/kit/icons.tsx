// The state marks of the results (token sheet): each verdict has its own shape, so colour never carries it alone.
// Same 16 × 16 grid and round strokes as `ui/icons.tsx`; these four shapes are the ones the results screens add.

import type { ReactElement } from "react";

function mark(d: string, width = 1.6) {
  return function Mark({ size = 13, className }: { size?: number; className?: string }): ReactElement {
    return (
      <svg
        viewBox="0 0 16 16"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={width}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={className ? `ml-icon ${className}` : "ml-icon"}
      >
        <path d={d} />
      </svg>
    );
  };
}

const CIRCLE = "M14.2 8a6.2 6.2 0 1 1-12.4 0a6.2 6.2 0 1 1 12.4 0Z";
/** Holds: a tick in a circle. */
export const HoldsMark = mark(`${CIRCLE}M5.2 8.2l1.9 1.9 3.7-4`);
/** Fails: a cross in a circle. */
export const FailsMark = mark(`${CIRCLE}M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4`);
/** At the limit: a triangle with an exclamation mark. */
export const LimitMark = mark("M8 2.6l6 10.6H2zM8 6.6v3M8 11.4v.2");
/** Pending: a clock. */
export const PendingMark = mark(`${CIRCLE}M8 4.8V8l2.2 1.6`);
/** Not evaluable, or no figures: a bar in a circle. */
export const NoneMark = mark(`${CIRCLE}M5.2 8h5.6`);
/** A tick and a cross without the circle, for the small verdict chips. */
export const TickMark = mark("M4.5 8.4l2.3 2.3 4.7-5", 2);
export const CrossMark = mark("M5 5l6 6M11 5l-6 6", 2);

export type Verdict = "holds" | "fails" | "limit" | "pending" | "none";

/** The mark of a verdict, in its status colour. */
export function VerdictMark({ verdict, size }: { verdict: Verdict; size?: number }): ReactElement {
  const Mark = { holds: HoldsMark, fails: FailsMark, limit: LimitMark, pending: PendingMark, none: NoneMark }[verdict];
  return <Mark size={size} className={`ml-res-mark ml-res-mark--${verdict}`} />;
}
