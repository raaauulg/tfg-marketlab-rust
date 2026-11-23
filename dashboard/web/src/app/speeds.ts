// Pacing factors in the order a person steps through them: 0 ("as fast as possible") is the fastest.

const rank = (x: number): number => (x === 0 ? Number.POSITIVE_INFINITY : x);

/** The factors sorted from slowest to fastest. */
export function sortedSpeeds(speeds: readonly number[]): number[] {
  return [...new Set(speeds)].sort((a, b) => rank(a) - rank(b));
}

/** The next faster (+1) or slower (−1) factor offered; the same one when there is none further. */
export function nextSpeed(speeds: readonly number[], current: number, direction: 1 | -1): number {
  const sorted = sortedSpeeds(speeds);
  if (direction > 0) return sorted.find((x) => rank(x) > rank(current)) ?? current;
  return sorted.findLast((x) => rank(x) < rank(current)) ?? current;
}
