// The plain data of the comparison: spans of a window, the request that creates a session, what a `hello` says,
// the stretches without a valid book, and how a refusal of the server is told.

import { describe, expect, it } from "vitest";
import type { ServerMeta } from "../../core/api";
import type { HelloMessage } from "../../core/protocol";
import { defaultWindow, failureOf, tokenOf, windowsOf } from "./compareState";
import { etaOf } from "./runtime";
import {
  alignSpan,
  bandReach,
  clipIntervals,
  clockOf,
  compareOfHello,
  compareRequest,
  normaliseIntervals,
  overlapsAny,
  parseWindowToken,
  quantumInvalid,
  realFeedInfo,
  seedChoice,
  sessionChoice,
  spanOptions,
  totalLength,
} from "./spans";

const COMPARE = { available: true, from_s: 600, to_s: 1500, grid_s: 5, max_s: 21_600 };

describe("spans of a window", () => {
  it("widens a span to the grid and keeps it in the window", () => {
    expect(alignSpan({ fromS: 602, toS: 1498 }, 5, 21_600)).toEqual({ fromS: 600, toS: 1500 });
    expect(alignSpan({ fromS: -10, toS: 30_000 }, 5, 21_600)).toEqual({ fromS: 0, toS: 21_600 });
    expect(alignSpan({ fromS: 100, toS: 100 }, 5, 21_600)).toBeNull();
  });

  it("offers the default span, a quick look and the spans that follow it to the end of the window", () => {
    const spans = spanOptions(COMPARE);
    expect(spans[0]).toEqual({ fromS: 600, toS: 1500 });
    expect(spans[1]).toEqual({ fromS: 600, toS: 900 });
    expect(spans[2]).toEqual({ fromS: 1500, toS: 2400 });
    expect(spans[spans.length - 1]).toEqual({ fromS: 20_400, toS: 21_300 });
    expect(spans.length).toBe(2 + 22);
    for (const span of spans) expect(span.toS - span.fromS).toBeLessThanOrEqual(900);
    // A default longer than the longest span is cut to it.
    expect(spanOptions({ ...COMPARE, to_s: 3000 })[0]).toEqual({ fromS: 600, toS: 1500 });
  });

  it("writes session time as hh:mm:ss", () => {
    expect(clockOf(600)).toBe("00:10:00");
    expect(clockOf(5982.5)).toBe("01:39:43");
  });

  it("reads window tokens", () => {
    expect(parseWindowToken("20260921T12Z")).toEqual({ year: 2026, month: 9, day: 21, hour: 12 });
    expect(parseWindowToken("synthetic")).toBeNull();
    expect(tokenOf("ventana-20261102T12Z")).toBe("20261102T12Z");
    expect(tokenOf({ id: "referencia-26sep", window: "20260926T00Z" })).toBe("20260926T00Z");
  });
});

describe("the session of a comparison", () => {
  const meta: ServerMeta = {
    presets: [
      { id: "sintetico", window: "synthetic", compare: { ...COMPARE, available: false, missing: "no real tape" } },
      { id: "ventana-20260921T12Z", window: "20260921T12Z", default: true, seeds: [{ seed: 103, role: "reference" }, { seed: 7502, role: "other" }], compare: COMPARE },
      { id: "ventana-20261016T12Z", window: "20261016T12Z", compare: { ...COMPARE, available: false, missing: "no tape" } },
    ],
  };

  it("lists the windows of a real tape, the default one first among those that can be compared", () => {
    const windows = windowsOf(meta);
    expect(windows.map((w) => w.id)).toEqual(["ventana-20260921T12Z", "ventana-20261016T12Z"]);
    expect(windows[1].compare.available).toBe(false);
    expect(defaultWindow(windows)?.id).toBe("ventana-20260921T12Z");
  });

  it("builds the request of POST /api/sessions", () => {
    const preset = windowsOf(meta)[0];
    expect(compareRequest(preset, { fromS: 600, toS: 1500 }, 7502)).toEqual({ preset: "ventana-20260921T12Z", from_s: 600, to_s: 1500, seed: 7502, speed: 1 });
    expect(compareRequest(preset, { fromS: 600, toS: 900 }, null)).toEqual({ preset: "ventana-20260921T12Z", from_s: 600, to_s: 900, speed: 1 });
  });

  it("takes the seed of reference unless another of the window is asked for", () => {
    const seeds = [{ seed: 103, role: "reference" }, { seed: 7502, role: "other" }];
    expect(seedChoice(seeds, null)).toBe(103);
    expect(seedChoice(seeds, 7502)).toBe(7502);
    expect(seedChoice(seeds, 9)).toBe(103);
    expect(seedChoice([], null)).toBeNull();
  });

  it("reads what a hello says of a comparison", () => {
    const hello = {
      t: "hello",
      session: {
        spec: { preset: "ventana-20260921T12Z", seed: 103 },
        compare: { from_ns: 600e9, to_ns: 1500e9, grid_ns: 5e9, sim_horizon_ns: 21_600e9 },
        feeds: [],
      },
    } as unknown as HelloMessage;
    expect(compareOfHello(hello)).toEqual({ fromNs: 600e9, toNs: 1500e9, gridNs: 5e9 });
    expect(sessionChoice(hello)).toEqual({ preset: "ventana-20260921T12Z", seed: 103, span: { fromS: 600, toS: 1500 } });
    expect(compareOfHello({ t: "hello", session: { spec: {}, feeds: [] } } as unknown as HelloMessage)).toBeNull();
  });

  it("tells a sealed window, an unknown one, a full server, a refusal and no server apart", () => {
    // Sealed or unknown is what the server says, not the date of the token.
    expect(failureOf("ventana-20261110T12Z", 400, "window 20261110T12Z: sealed data", "sealed")).toMatchObject({ kind: "sealed", window: "20261110T12Z" });
    expect(failureOf("ventana-20261110T12Z", 400, "unknown preset").kind).toBe("unknown");
    expect(failureOf("ventana-20261001T00Z", 400, "no preset of window 20261001T00Z", "unknown_window").kind).toBe("unknown");
    expect(failureOf("ventana-20261107T18Z", 400, "unknown preset \"ventana-20261107T18Z\"").kind).toBe("unknown");
    expect(failureOf("ventana-20260921T12Z", 422, "the tape could not be read").kind).toBe("server");
    expect(failureOf("ventana-20260921T12Z", 409, "1 live session(s) already: the limit is 1 (close one first)").kind).toBe("busy");
    // A full server says nothing of the window, sealed or not.
    expect(failureOf("ventana-20261110T12Z", 409, "1 live session(s) already: the limit is 1 (close one first)").kind).toBe("busy");
    expect(failureOf("ventana-20260921T12Z", undefined, "no server").kind).toBe("noServer");
  });

  it("estimates the time the warm-up still needs from its pace", () => {
    expect(etaOf([{ at: 0, progress: 0.1 }], 0)).toBeNaN();
    expect(etaOf([{ at: 0, progress: 0.1 }, { at: 1000, progress: 0.2 }], 1000)).toBeNaN();
    // 0.1 per 10 s: 0.6 left is 60 s, 2 s of which have passed since the last sample.
    expect(etaOf([{ at: 0, progress: 0.2 }, { at: 10_000, progress: 0.3 }, { at: 20_000, progress: 0.4 }], 22_000)).toBeCloseTo(58, 9);
  });
});

describe("stretches without a valid book", () => {
  it("sorts and merges the intervals of the real feed", () => {
    expect(normaliseIntervals([[5, 9], [1, 3], [2, 4], [9, 10], ["x", 1], [7, 7]])).toEqual([
      [1, 4],
      [5, 10],
    ]);
    expect(normaliseIntervals(undefined)).toEqual([]);
  });

  it("reads the real feed's description", () => {
    const info = realFeedInfo({
      feed: 1,
      source: "real",
      invalid: [[5982.5e9, 6594.8e9]],
      valid_fraction: 0.9717,
      depth: { mode: "band", band_bp: 25, band_ticks: 21222, recentre_ticks: 5305 },
      span: { from_ns: 6000e9, to_ns: 6900e9 },
    } as never);
    expect(info.invalid).toEqual([[5982.5e9, 6594.8e9]]);
    expect(info.validFraction).toBe(0.9717);
    expect(info.depth).toEqual({ mode: "band", bandBp: 25, bandTicks: 21222, recentreTicks: 5305 });
    // the band reaches from 15 917 to 26 527 ticks of the best price: about 18.75 to 31.25 bp of 84 887 USDT
    const reach = bandReach(info, 8_488_720)!;
    expect([reach.nearTicks, reach.farTicks]).toEqual([15_917, 26_527]);
    expect(reach.nearBp).toBeCloseTo(18.75, 1);
    expect(reach.farBp).toBeCloseTo(31.25, 1);
    expect(bandReach(realFeedInfo({ feed: 0 } as never), 8_488_720)).toBeNull();
    expect(info.span).toEqual({ fromNs: 6000e9, toNs: 6900e9 });
    expect(realFeedInfo({ feed: 0 } as never).depth.mode).toBe("full");
  });

  it("cuts them to a span and measures them", () => {
    const list = [
      [5982.5e9, 6594.8e9],
      [7000e9, 7010e9],
    ] as const;
    const inside = clipIntervals(list, 6000e9, 6900e9);
    expect(inside).toEqual([[6000e9, 6594.8e9]]);
    expect(totalLength(inside) / 1e9).toBeCloseTo(594.8, 6);
  });

  it("flags a quantum that overlaps one, even in part", () => {
    const list = [[1.05e9, 1.3e9]] as const;
    const q = 0.1e9;
    // The quantum that ends at 1.1 s covers [1.0, 1.1): it overlaps from 1.05 s.
    expect(quantumInvalid(list, 1.1e9, q)).toBe(true);
    expect(quantumInvalid(list, 1.05e9, q)).toBe(false);
    expect(quantumInvalid(list, 1.3e9, q)).toBe(true);
    expect(quantumInvalid(list, 1.4e9, q)).toBe(false);
    expect(overlapsAny(list, 0, 1.05e9)).toBe(false);
    expect(quantumInvalid([], 1.1e9, q)).toBe(false);
  });
});
