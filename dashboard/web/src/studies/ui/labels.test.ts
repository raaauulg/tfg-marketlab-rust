import { describe, expect, it } from "vitest";
import { layoutLabels, seriesEnvelope, tooClose, type Box, type LabelLayout, type LabelLayoutInput } from "./labels";

const GAP = 4;
const ROW = 18;
/** A narrow chart: 400 px wide, 260 px tall, with the legend laid over its top-left corner. */
const AREA: Box = { x: 0, y: 0, w: 400, h: 260 };
const LEGEND: Box = { x: 8, y: 6, w: 230, h: 22 };

function boxes(layout: LabelLayout): Box[] {
  return [...layout.marks.map((mark) => mark.box), ...layout.thresholds].filter((box): box is Box => box !== null);
}

/** No two labels closer than the gap, none on the legend, all inside the area. */
function expectClear(layout: LabelLayout, input: LabelLayoutInput): void {
  const all = boxes(layout);
  for (let i = 0; i < all.length; i++) {
    const a = all[i];
    expect(a.x).toBeGreaterThanOrEqual(input.area.x);
    expect(a.y).toBeGreaterThanOrEqual(input.area.y);
    expect(a.x + a.w).toBeLessThanOrEqual(input.area.x + input.area.w);
    expect(a.y + a.h).toBeLessThanOrEqual(input.area.y + input.area.h);
    for (const obstacle of input.obstacles) expect(tooClose(a, obstacle, 0)).toBe(false);
    for (let j = i + 1; j < all.length; j++) expect(tooClose(a, all[j], GAP - 1e-9)).toBe(false);
  }
}

function input(partial: Partial<LabelLayoutInput>): LabelLayoutInput {
  return { area: AREA, obstacles: [LEGEND], avoid: [], rowHeight: ROW, gap: GAP, marks: [], thresholds: [], ...partial };
}

describe("label layout", () => {
  it("ten marks at the same instant: every one is drawn, none overlaps, none is cut by an edge", () => {
    const marks = Array.from({ length: 10 }, (_, i) => ({ x: 390 + (i % 2), fullWidth: 140, compactWidth: 18 }));
    const spec = input({ marks });
    const layout = layoutLabels(spec);
    expectClear(layout, spec);
    expect(layout.marks.every((mark) => mark.box !== null)).toBe(true);
    // The first ones keep their text; the rest fall back on the icon alone.
    expect(layout.marks.some((mark) => !mark.compact)).toBe(true);
    expect(layout.marks.some((mark) => mark.compact)).toBe(true);
  });

  it("a mark at the left edge, under the legend, is moved below the legend and never cut", () => {
    const spec = input({ marks: [{ x: -3, fullWidth: 200, compactWidth: 18 }] });
    const layout = layoutLabels(spec);
    expectClear(layout, spec);
    const box = layout.marks[0].box!;
    expect(layout.marks[0].compact).toBe(false);
    expect(box.y).toBeGreaterThanOrEqual(LEGEND.y + LEGEND.h + GAP);
  });

  it("a label wider than the area is not drawn rather than cut", () => {
    const spec = input({ marks: [{ x: 100, fullWidth: 900, compactWidth: 600 }], thresholds: [{ y: 100, width: 500 }] });
    const layout = layoutLabels(spec);
    expect(layout.marks[0].box).toBeNull();
    expect(layout.thresholds[0]).toBeNull();
  });

  it("thresholds 0.003 apart (under a pixel on this scale) and dense marks: zero overlaps", () => {
    // y range 0.3–0.5 over the 260 px: 0.003 is 3.9 px.
    const yOf = (value: number) => AREA.h * (1 - (value - 0.3) / 0.2);
    const thresholds = [0.42, 0.417, 0.414, 0.411, 0.408, 0.405].map((value) => ({ y: yOf(value), width: 280 }));
    const marks = Array.from({ length: 10 }, (_, i) => ({ x: 150 + 3 * i, fullWidth: 250, compactWidth: 18 }));
    const spec = input({ marks, thresholds });
    const layout = layoutLabels(spec);
    expectClear(layout, spec);
    expect(layout.thresholds.every((box) => box !== null)).toBe(true);
    expect(layout.marks.every((mark) => mark.box !== null)).toBe(true);
  });

  it("threshold labels keep off the latest stretch of the series and off the series where they can", () => {
    // A series that runs along the threshold at y = 150 over the whole width.
    const xs = Array.from({ length: 400 }, (_, i) => i);
    const ys = xs.map((x) => 150 + 6 * Math.sin(x / 7));
    const avoid = seriesEnvelope([{ xs, ys }], AREA, 8);
    const spec = input({ avoid, thresholds: [{ y: 150, width: 160 }, { y: 151, width: 160 }] });
    const layout = layoutLabels(spec);
    expectClear(layout, spec);
    for (const box of layout.thresholds) {
      expect(box).not.toBeNull();
      for (const soft of avoid) expect(tooClose(box!, soft, 0)).toBe(false);
    }
  });

  it("when a label must cover the series, it covers an older stretch rather than the latest one", () => {
    // The series fills the whole height except nothing: every position covers some of it.
    const xs = Array.from({ length: 400 }, (_, i) => i);
    const ys = xs.map((x) => (x % 2 === 0 ? 0 : 260));
    const avoid = seriesEnvelope([{ xs, ys }], AREA, 8);
    const spec = input({ obstacles: [], avoid, thresholds: [{ y: 130, width: 120 }] });
    const layout = layoutLabels(spec);
    expectClear(layout, spec);
    const box = layout.thresholds[0]!;
    expect(box.x + box.w).toBeLessThanOrEqual(AREA.w * 0.85);
  });

  it("the envelope weighs the last stretch more", () => {
    const xs = [0, 100, 399];
    const ys = [10, 20, 30];
    const envelope = seriesEnvelope([{ xs, ys }], AREA, 10);
    expect(envelope).toHaveLength(3);
    expect(envelope[0].weight).toBe(1);
    expect(envelope[2].weight).toBeGreaterThan(1);
  });
});
