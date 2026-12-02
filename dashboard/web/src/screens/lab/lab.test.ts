import { describe, expect, it } from "vitest";
import { DEFAULT_INJECT_LIMITS, type ParamSpec } from "../../core/api";
import { actionLog, buildOrder, buildShock, buildWithdrawal, DEFAULT_ORDER, DEFAULT_SHOCK, DEFAULT_WITHDRAWAL, describeAction, parseClock } from "./actions";
import { bars, deltaMidBp, difference, meanAndMax, minimum, niceLimit, orderCost, recoveryTime } from "./impact";
import {
  decimalsOf,
  differences,
  isLogScale,
  isOutside,
  localError,
  overridesOf,
  positionOf,
  respecMessage,
  sectionsOf,
  snap,
  valueAt,
  valuesOf,
} from "./params";
import { quantityWithin } from "./series";

const spec = (fields: Partial<ParamSpec> & { id: string }): ParamSpec => ({ group: "population", kind: "int", default: 0, ui: [0, 1], ...fields }) as ParamSpec;

const ZI = spec({ id: "population.zi", unit: "agents", default: 150, ui: [50, 300], calibrated: [100, 220], step: 1 });
const ARB = spec({ id: "population.arb", default: 1, ui: [1, 1], fixed: true, note: "the code requires 1" });
const LAT = spec({ id: "latency.default", group: "latency", kind: "float", unit: "ms", default: 2, ui: [0.2, 20], step: 0.1 });
const CANCEL = spec({ id: "intensity.zi_p_cancel", group: "intensity", kind: "float", default: 0.25, ui: [0.12, 0.38], calibrated: [0.12, 0.38], step: 0.01 });
const SEED = spec({ id: "seed", group: "general", default: 103, ui: [0, 1e9] });
const CATALOG = [SEED, LAT, ZI, ARB, CANCEL];

describe("catalog → controls", () => {
  it("groups the parameters in the sections of the plan, in order", () => {
    expect(sectionsOf(CATALOG).map((section) => [section.id, section.params.map((p) => p.id)])).toEqual([
      ["population", ["population.zi", "population.arb"]],
      ["intensity", ["intensity.zi_p_cancel"]],
      ["latency", ["latency.default"]],
      ["general", ["seed"]],
    ]);
    // An unknown group falls back to the prefix of the id, then to «other».
    expect(sectionsOf([spec({ id: "mm.gain_fast", group: "x" }), spec({ id: "zzz", group: "y" })]).map((s) => s.id)).toEqual(["mm", "other"]);
  });

  it("moves latencies on a log scale and counts on a linear one", () => {
    expect(isLogScale(LAT)).toBe(true);
    expect(isLogScale(ZI)).toBe(false);
    expect(positionOf(LAT, 2)).toBeCloseTo(0.5, 9);
    expect(valueAt(LAT, 0.5)).toBe(2);
    expect(positionOf(ZI, 175)).toBeCloseTo(0.5, 9);
    expect(valueAt(ZI, 0.5)).toBe(175);
    expect(positionOf(ZI, 1000)).toBe(1);
    expect(snap(CANCEL, 0.2549)).toBe(0.25);
    expect(decimalsOf(CANCEL)).toBe(2);
    expect(decimalsOf(ZI)).toBe(0);
  });

  it("checks values before asking the server and marks the calibrated domain", () => {
    expect(localError(ZI, 150)).toBeNull();
    expect(localError(ZI, 40)).toEqual({ key: "range", lo: 50, hi: 300 });
    expect(localError(ZI, 150.5)).toEqual({ key: "integer" });
    expect(localError(ZI, Number.NaN)).toEqual({ key: "notNumber" });
    expect(localError(ARB, 2)).toEqual({ key: "fixed" });
    expect(isOutside(ZI, 250)).toBe(true);
    expect(isOutside(ZI, 200)).toBe(false);
    expect(isOutside(LAT, 19)).toBe(false); // no calibrated domain: never marked
  });

  it("builds the overrides of a respec: only what differs from the preset, never a fixed parameter", () => {
    const values = valuesOf(CATALOG, { "population.zi": 340, "latency.default": 2 });
    expect(values["population.zi"]).toBe(340);
    expect(values["intensity.zi_p_cancel"]).toBe(0.25);
    values["population.arb"] = 3;
    values["intensity.zi_p_cancel"] = 0.3;
    const overrides = overridesOf(CATALOG, values);
    expect(overrides).toEqual({ "population.zi": 340, "intensity.zi_p_cancel": 0.3 });
    expect(respecMessage(overrides, true)).toEqual({ overrides: { "population.zi": 340, "intensity.zi_p_cancel": 0.3 }, twin: true });
    expect(differences(CATALOG, valuesOf(CATALOG, {}), values)).toBe(3);
  });
});

describe("injections → actions", () => {
  const units = { seat: 0, tickSize: 0.01, lotSize: 1e-5 };

  it("builds an own order in lots and absolute ticks", () => {
    expect(buildOrder(DEFAULT_ORDER, units, DEFAULT_INJECT_LIMITS)).toEqual({ ok: true, action: { kind: "large_order", seat: 0, side: 1, qty: 500_000 } });
    expect(buildOrder(DEFAULT_ORDER, units, DEFAULT_INJECT_LIMITS, 990e9)).toEqual({ ok: true, action: { kind: "large_order", seat: 0, side: 1, qty: 500_000, at_ns: 990e9 } });
    const limit = buildOrder({ side: 1, qty: 0.5, type: "limit", limitPrice: 84885 }, units, DEFAULT_INJECT_LIMITS);
    expect(limit).toEqual({ ok: true, action: { kind: "large_order", seat: 0, side: 1, qty: 50_000, limit_price: 8_488_500, post_only: true } });
    const big = buildOrder({ ...DEFAULT_ORDER, qty: 60 }, units, DEFAULT_INJECT_LIMITS);
    expect(big.ok).toBe(false);
    expect(!big.ok && big.errors[0]).toMatchObject({ field: "qty", key: "lab.error.range" });
    const noPrice = buildOrder({ side: 1, qty: 1, type: "limit", limitPrice: Number.NaN }, units, DEFAULT_INJECT_LIMITS);
    expect(!noPrice.ok && noPrice.errors.map((e) => e.field)).toEqual(["limitPrice"]);
  });

  it("keeps a limit passive: at the touch of its side by default, and never across the book", () => {
    const touch = { bid: 84_884.5, ask: 84_885.5 };
    const at = (side: 1 | -1, limitPrice: number, atNs: number | null = null) => buildOrder({ side, qty: 1, type: "limit", limitPrice }, units, DEFAULT_INJECT_LIMITS, atNs, touch);
    // No price typed: the bid for a buy, the ask for a sell.
    expect(at(1, Number.NaN)).toMatchObject({ ok: true, action: { side: 1, limit_price: 8_488_450, post_only: true } });
    expect(at(-1, Number.NaN)).toMatchObject({ ok: true, action: { side: -1, limit_price: 8_488_550, post_only: true } });
    // A buy at or above the ask, or a sell at or below the bid, would take: refused here, with the touch.
    expect(at(1, 84_885.5)).toMatchObject({ ok: false, errors: [{ field: "limitPrice", key: "lab.error.crossBuy", params: { price: 84_885.5 } }] });
    expect(at(-1, 84_884)).toMatchObject({ ok: false, errors: [{ field: "limitPrice", key: "lab.error.crossSell", params: { price: 84_884.5 } }] });
    expect(at(1, 84_885.49).ok).toBe(true);
    // Held for later, the touch then is the server's to check.
    expect(at(1, 84_890, 990e9).ok).toBe(true);
  });

  it("builds a shock: step or ramp, temporary or permanent, now or at an instant", () => {
    expect(buildShock(DEFAULT_SHOCK, null, DEFAULT_INJECT_LIMITS)).toEqual({ ok: true, action: { kind: "perp_shock", bp: -20, duration_ns: 60e9 } });
    expect(buildShock({ ...DEFAULT_SHOCK, permanent: true, shape: "ramp", rampS: 5 }, 990e9, DEFAULT_INJECT_LIMITS)).toEqual({
      ok: true,
      action: { kind: "perp_shock", bp: -20, at_ns: 990e9, ramp_ns: 5e9 },
    });
    const bad = buildShock({ ...DEFAULT_SHOCK, bp: 250, durationS: 3600 }, null, DEFAULT_INJECT_LIMITS);
    expect(!bad.ok && bad.errors.map((e) => e.field)).toEqual(["bp", "duration"]);
    const zero = buildShock({ ...DEFAULT_SHOCK, bp: 0 }, null, DEFAULT_INJECT_LIMITS);
    expect(zero.ok).toBe(false);
    const longRamp = buildShock({ ...DEFAULT_SHOCK, shape: "ramp", rampS: 120 }, null, DEFAULT_INJECT_LIMITS);
    expect(!longRamp.ok && longRamp.errors.map((e) => e.field)).toEqual(["ramp"]);
  });

  it("builds a withdrawal of a share of the market makers", () => {
    expect(buildWithdrawal(DEFAULT_WITHDRAWAL, 960e9, DEFAULT_INJECT_LIMITS)).toEqual({
      ok: true,
      action: { kind: "liquidity_withdrawal", groups: ["mm", "mmq"], fraction: 0.5, duration_ns: 10e9, at_ns: 960e9 },
    });
    const bad = buildWithdrawal({ percent: 5, durationS: 400, groups: [] }, null, DEFAULT_INJECT_LIMITS);
    expect(!bad.ok && bad.errors.map((e) => e.field)).toEqual(["percent", "duration", "groups"]);
  });

  it("reads the action log from hello and from the events, without repeats", () => {
    const shock = { kind: "perp_shock", bp: -20, at_ns: 770e9, duration_ns: 60e9 };
    const order = { kind: "large_order", seat: 0, side: -1, qty: 500_000 };
    const log = actionLog(
      [{ boundary_ns: 705e9, at_ns: 705e9, action: order, cid: "desk-0-1" }],
      [
        { kind: "action", ok: true, action: { boundary_ns: 705e9, at_ns: 705e9, action: order, cid: "desk-0-1" }, q: 7050 },
        { kind: "action", ok: true, action: { boundary_ns: 700e9, at_ns: 770e9, action: shock }, q: 7000 },
        { kind: "action", ok: false, action: { action: { kind: "perp_shock", bp: 999 } }, reason: "bp out of range" },
        { kind: "action", ok: true, action: { boundary_ns: 706e9, action: { kind: "cancel_all", seat: 0 } } },
      ],
      100e6,
    );
    expect(log.map((record) => [record.kind, record.atNs / 1e9])).toEqual([
      ["large_order", 705],
      ["perp_shock", 770],
    ]);
    expect(log[0].cid).toBe("desk-0-1");
    expect(describeAction(order, 1e-5)).toEqual({ key: "lab.describe.sellMarket", params: { qty: 5 } });
    expect(describeAction(shock, 1e-5)).toEqual({ key: "lab.describe.shock", params: { bp: -20, s: 60 } });
  });

  it("parses the instant of a scheduled injection", () => {
    expect(parseClock("00:16:30")).toBe(990e9);
    expect(parseClock("16:30")).toBe(990e9);
    expect(parseClock("90,5")).toBe(90.5e9);
    expect(parseClock("1:2:3:4")).toBeNaN();
    expect(parseClock("ab")).toBeNaN();
  });
});

describe("impact A − B with known series", () => {
  // Ten seconds at 1 s: A drops 400 ticks (about 0.47 bp) at t = 3 s and recovers at t = 6 s.
  const tNs = Array.from({ length: 12 }, (_, i) => i * 1e9);
  const midB = tNs.map(() => 8_500_000);
  const midA = tNs.map((t) => (t >= 3e9 && t < 6e9 ? 8_499_600 : 8_500_000));
  const series = { tNs, midA, midB, spreadA: tNs.map((t) => (t >= 3e9 && t < 5e9 ? 3 : 1)), spreadB: tNs.map(() => 1), depth1A: tNs.map(() => 10), depth1B: tNs.map(() => 12) };

  it("measures Δmid, its minimum and the spread difference", () => {
    const d = deltaMidBp(series);
    expect(d[2]).toBe(0);
    expect(d[3]).toBeCloseTo(-400 / 8_500_000 * 1e4, 12);
    const low = minimum(d, tNs, 0);
    expect(low.tNs).toBe(3e9);
    const spread = meanAndMax(difference(series.spreadA, series.spreadB), 3);
    expect(spread.mean).toBeCloseTo(4 / 9, 12);
    expect(spread.max).toBe(2);
  });

  it("times the recovery: below 0.2 bp and kept there for 5 s", () => {
    const d = deltaMidBp(series);
    expect(recoveryTime(d, tNs, 3e9)).toEqual({ state: "recovered", seconds: 3 });
    // Not long enough after it came back: still pending.
    expect(recoveryTime(d.slice(0, 9), tNs.slice(0, 9), 3e9)).toEqual({ state: "pending", sinceSeconds: 5 });
    // An event that moved nothing recovers at once.
    expect(recoveryTime(d, tNs, 6e9)).toEqual({ state: "recovered", seconds: 0 });
    expect(recoveryTime(d, tNs, 20e9)).toEqual({ state: "unknown" });
  });

  it("squeezes a series into bars and picks a round limit", () => {
    expect(Array.from(bars([1, 1, -2, -2], 2, 2))).toEqual([0.5, -1]);
    expect(Array.from(bars([Number.NaN, Number.NaN], 1, 1))[0]).toBeNaN();
    expect(niceLimit([0.3, -4.2], 1)).toBe(5);
    expect(niceLimit([0.01], 0.5)).toBe(0.5);
  });

  it("costs an order against the mid of arrival, with its levels", () => {
    // A sale of 5 BTC through three levels below a mid of 84 887,20.
    const fills = [
      { tsNs: 1, side: -1 as const, lots: 231_000, price: 8_488_690 },
      { tsNs: 1, side: -1 as const, lots: 174_200, price: 8_488_440 },
      { tsNs: 1, side: -1 as const, lots: 94_800, price: 8_487_960 },
    ];
    const cost = orderCost(fills, -1, 8_488_720)!;
    expect(cost.lots).toBe(500_000);
    expect(cost.levels.map((level) => level.lots)).toEqual([231_000, 174_200, 94_800]);
    const average = (231_000 * 8_488_690 + 174_200 * 8_488_440 + 94_800 * 8_487_960) / 500_000;
    expect(cost.bp).toBeCloseTo(((8_488_720 - average) / 8_488_720) * 1e4, 9);
    expect(cost.bp).toBeGreaterThan(0);
    expect(orderCost([], 1, 1)).toBeNull();
  });

  it("sums the depth within a band of the mid", () => {
    // Bids 99, 98, 90 and asks 101, 102, 110 around a mid of 100 (absolute 10 000: 1 bp = 1 tick).
    expect(quantityWithin([90, 98, 99], [5, 2, 1], 3, true, 100, 10_000, 1)).toBe(1);
    expect(quantityWithin([90, 98, 99], [5, 2, 1], 3, true, 100, 10_000, 5)).toBe(3);
    expect(quantityWithin([101, 102, 110], [1, 2, 5], 3, false, 100, 10_000, 5)).toBe(3);
    expect(quantityWithin([101, 102, 110], [1, 2, 5], 3, false, 100, 10_000, 10)).toBe(8);
  });
});
