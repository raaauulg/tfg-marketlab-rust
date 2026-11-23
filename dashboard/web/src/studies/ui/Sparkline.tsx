// The small chart of a tile: up to 60 points in a muted tone, the last stretch in the accent.

import type { ReactElement } from "react";

const W = 100;
const H = 24;

/** `values` oldest first; NaN breaks the line. `range` fixes the vertical extent of bounded outputs. */
export function Sparkline({ values, range }: { values: ArrayLike<number>; range?: readonly [number, number] }): ReactElement {
  let lo = range?.[0] ?? Number.POSITIVE_INFINITY;
  let hi = range?.[1] ?? Number.NEGATIVE_INFINITY;
  if (!range) {
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v !== v) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  const n = values.length;
  if (n < 2 || !(hi >= lo)) return <svg className="ml-spark" viewBox={`0 0 ${W} ${H}`} aria-hidden="true" />;
  if (hi === lo) {
    hi += 1;
    lo -= 1;
  }
  const x = (i: number) => (i / (n - 1)) * W;
  const y = (v: number) => H - 1 - ((v - lo) / (hi - lo)) * (H - 2);
  // The body of the line, and its last fifth drawn again in the accent.
  const tailFrom = Math.max(0, Math.floor(n * 0.8) - 1);
  const segment = (from: number, to: number): string => {
    let d = "";
    let pen = false;
    for (let i = from; i < to; i++) {
      const v = values[i];
      if (v !== v) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${x(i).toFixed(2)} ${y(v).toFixed(2)}`;
      pen = true;
    }
    return d;
  };
  return (
    <svg className="ml-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <path className="ml-spark__body" d={segment(0, tailFrom + 1)} />
      <path className="ml-spark__tail" d={segment(tailFrom, n)} />
    </svg>
  );
}
