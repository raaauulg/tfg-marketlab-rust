import { describe, expect, it } from "vitest";
import { StudyEngine } from "./engine";
import { STUDIES } from "./registry";
import { recordSession } from "./testing/session";
import { paramsKey, presetOf, presetParams, resolveParams, type StudyDefinition, type StudyInstance } from "./types";

/** A study that is trivial to predict: the number of quanta seen, the mid, and an output that needs order counts. */
const counter: StudyDefinition = {
  id: "counter",
  order: 0,
  title: "study.title",
  short: "study.title",
  params: [{ id: "warm", label: "study.title", default: 5, min: 1, max: 100, step: 1 }],
  presets: [
    { id: "five", label: "study.title", params: { warm: 5 } },
    { id: "ten", label: "study.title", params: { warm: 10 } },
  ],
  outputs: [
    { id: "count", label: "study.title", unit: "ratio", decimals: 0 },
    { id: "mid", label: "study.title", unit: "ratio", decimals: 1 },
    { id: "messages", label: "study.title", unit: "ratio", decimals: 0, needs: ["orderCounts"] },
  ],
  views: [{ id: "count", label: "study.title", outputs: ["count"] }],
  primary: ["messages", "count"],
  alerts: [],
  create(params): StudyInstance {
    let n = 0;
    return {
      update(input, values, progress) {
        n++;
        values[0] = n;
        values[1] = input.mid;
        values[2] = input.orderMessages;
        progress[0] = Math.min(1, n / params.warm);
        progress[1] = 1;
        progress[2] = 1;
      },
    };
  },
};
const definitions = new Map([[counter.id, counter]]);

describe("study parameters", () => {
  it("fills defaults, clamps to the range and gives equal keys to equal sets", () => {
    expect(resolveParams(counter, {})).toEqual({ warm: 5 });
    expect(resolveParams(counter, { warm: 1e9 })).toEqual({ warm: 100 });
    expect(resolveParams(counter, { warm: Number.NaN })).toEqual({ warm: 5 });
    expect(presetParams(counter, "ten")).toEqual({ warm: 10 });
    expect(presetParams(counter, "nope")).toEqual({ warm: 5 });
    expect(paramsKey({ b: 2, a: 1 })).toBe(paramsKey({ a: 1, b: 2 }));
    expect(presetOf(counter, { warm: 10 })).toBe("ten");
    expect(presetOf(counter, { warm: 7 })).toBeNull();
  });
});

describe("study engine", () => {
  const session = recordSession({ seed: 3, quanta: 900 });

  it("keeps one run per (source, study, parameters) and counts its users", () => {
    const engine = new StudyEngine(session.source, definitions);
    const a = engine.acquire("counter");
    const b = engine.acquire("counter", { warm: 5 });
    const c = engine.acquire("counter", { warm: 10 });
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(engine.runs).toHaveLength(2);
    expect(engine.find("counter", { warm: 10 })).toBe(c);
    engine.release(a);
    expect(engine.runs).toHaveLength(2);
    engine.release(b);
    expect(engine.runs).toHaveLength(1);
    expect(engine.find("counter")).toBeUndefined();
    expect(() => engine.acquire("missing")).toThrow();
  });

  it("stores every output, with its state, its current value and its change over 60 s", () => {
    const engine = new StudyEngine(session.source, definitions);
    const run = engine.acquire("counter");
    expect(run.state(0)).toEqual({ state: "warming", progress: 0 });
    for (let i = 0; i < 3; i++) engine.push(session.inputs[i]);
    expect(run.state(0)).toEqual({ state: "warming", progress: 3 / 5 });
    expect(run.defined(0)).toBe(false);
    expect(Number.isNaN(run.delta(0))).toBe(true);
    for (let i = 3; i < 900; i++) engine.push(session.inputs[i]);
    expect(run.state(0)).toEqual({ state: "defined" });
    expect(run.value(0)).toBe(900);
    expect(run.delta(0)).toBe(600);
    expect(run.delta(0, 10)).toBe(100);
    expect(run.series[0].range(0, 4)).toEqual(Float64Array.of(1, 2, 3, 4));
    expect(run.t.last()).toBeCloseTo(90, 9);
    expect(run.series[1].last()).toBe(session.inputs[899].mid);
    expect(run.firstQ).toBe(0);
    expect(run.lastQ).toBe(899);
    expect(engine.timeNs).toBe(session.inputs[899].endNs);
  });

  it("marks as unavailable, with the reason, what the source cannot give, and picks another tile output", () => {
    const real = recordSession({ seed: 3, quanta: 20, orderCounts: false });
    const engine = new StudyEngine(real.source, definitions);
    const run = engine.acquire("counter");
    for (const input of real.inputs) engine.push(input);
    expect(run.state(2)).toEqual({ state: "unavailable", reason: "study.unavailable.orderCounts" });
    expect(Number.isNaN(run.value(2))).toBe(true);
    expect(run.defined(2)).toBe(false);
    expect(run.primaryIndex()).toBe(0);
    const sim = new StudyEngine(session.source, definitions).acquire("counter");
    expect(sim.primaryIndex()).toBe(2);
  });

  it("restarts every run when a quantum does not follow the previous one", () => {
    const engine = new StudyEngine(session.source, definitions);
    const run = engine.acquire("counter");
    const events: string[] = [];
    engine.listen((input, reset) => events.push(reset ? "reset" : `q${input!.q}`));
    for (let i = 0; i < 50; i++) engine.push(session.inputs[i]);
    engine.push(session.inputs[400]);
    expect(engine.restarts).toBe(1);
    expect(run.value(0)).toBe(1);
    expect(run.quanta).toBe(1);
    expect(run.firstQ).toBe(400);
    expect(events.slice(-3)).toEqual(["q49", "reset", "q400"]);
  });

  it("a run added in the middle of a session starts at the next quantum", () => {
    const engine = new StudyEngine(session.source, definitions);
    for (let i = 0; i < 30; i++) engine.push(session.inputs[i]);
    const run = engine.acquire("counter");
    for (let i = 30; i < 40; i++) engine.push(session.inputs[i]);
    expect(run.value(0)).toBe(10);
    expect(run.firstQ).toBe(30);
  });

  it("drops history beyond its capacity and keeps addressing it by absolute index", () => {
    const engine = new StudyEngine(session.source, definitions, { capacity: 100 });
    const run = engine.acquire("counter");
    for (const input of session.inputs) engine.push(input);
    expect(run.series[0].length).toBe(100);
    expect(run.series[0].first).toBe(800);
    expect(run.series[0].at(850)).toBe(851);
    // 60 s is 600 quanta: beyond what this run retains.
    expect(Number.isNaN(run.delta(0))).toBe(true);
    expect(run.delta(0, 5)).toBe(50);
  });
});

describe("registry", () => {
  it("discovers the studies in their directories, in display order", () => {
    const ids = [...STUDIES.keys()];
    expect(ids).toEqual([...ids].sort((a, b) => STUDIES.get(a)!.order - STUDIES.get(b)!.order));
    for (const def of STUDIES.values()) {
      expect(def.presets.length, def.id).toBeGreaterThan(0);
      expect(def.outputs.length, def.id).toBeGreaterThan(0);
      const outputs = new Set(def.outputs.map((output) => output.id));
      for (const id of def.primary) expect(outputs.has(id), `${def.id}.${id}`).toBe(true);
      for (const view of def.views) {
        const units = new Set(view.outputs.map((id) => def.outputs.find((output) => output.id === id)?.unit));
        expect(units.size, `${def.id}/${view.id} mixes units on one axis`).toBe(1);
        expect(units.has(undefined), `${def.id}/${view.id}`).toBe(false);
      }
      for (const alert of def.alerts) for (const condition of alert.conditions) expect(outputs.has(condition.output), `${def.id}.${alert.id}`).toBe(true);
    }
  });
});
