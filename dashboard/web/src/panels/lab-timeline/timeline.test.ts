import { describe, expect, it } from "vitest";
import { labelLean, sessionTicks } from ".";

describe("the axis of the Laboratorio's timeline", () => {
  it("leans the labels of both ends inwards, the last tick of an axis that is a whole number of steps too", () => {
    // 120 s (the floor of the axis), 240 s and 1 h are whole numbers of their steps: the last tick is the end.
    for (const spanS of [120, 240, 3600]) {
      const ticks = sessionTicks(spanS);
      expect(ticks[ticks.length - 1]).toBe(spanS);
      expect(labelLean(ticks[0] * 1e9, spanS * 1e9)).toBe("none");
      expect(labelLean(spanS * 1e9, spanS * 1e9)).toBe("translateX(-100%)");
      for (const s of ticks.slice(1, -1)) expect(labelLean(s * 1e9, spanS * 1e9)).toBe("translateX(-50%)");
    }
    // an axis that is not: its last tick is inside and centred
    const ticks = sessionTicks(150);
    expect(ticks).toEqual([0, 60, 120]);
    expect(labelLean(120e9, 150e9)).toBe("translateX(-50%)");
    expect(labelLean(0, 0)).toBe("none");
  });
});
