import { describe, expect, it } from "vitest";
import { SessionPercentile } from "./percentile";

describe("session percentile with a ceiling on its samples", () => {
  it("keeps the latest samples once full, and the quantile is theirs", () => {
    const tracker = new SessionPercentile(1, 2, 5);
    for (const value of [10, 1, 7, 3, 9]) tracker.insert(value);
    expect(tracker.count).toBe(5);
    expect(tracker.quantile(0)).toBe(1);
    // 10 and 1 go: the latest five are 7, 3, 9, 4, 8.
    tracker.insert(4);
    tracker.insert(8);
    expect(tracker.count).toBe(5);
    expect(tracker.quantile(0)).toBe(3);
    expect(tracker.quantile(99)).toBe(9);
    // A long run never holds more than the ceiling and always gives back the latest values.
    for (let i = 0; i < 1000; i++) tracker.insert(i);
    expect(tracker.count).toBe(5);
    expect(tracker.quantile(0)).toBe(995);
    expect(tracker.quantile(99)).toBe(999);
  });

  it("drops equal values one at a time", () => {
    const tracker = new SessionPercentile(1, 4, 3);
    for (const value of [2, 2, 2, 5]) tracker.insert(value);
    expect(tracker.count).toBe(3);
    expect(tracker.quantile(0)).toBe(2);
    tracker.insert(6);
    tracker.insert(7);
    expect(tracker.quantile(0)).toBe(5);
  });
});
