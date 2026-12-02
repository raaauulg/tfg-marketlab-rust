import { describe, expect, it } from "vitest";
import type { TimeMark } from "../core/marks";
import { StudyEngine } from "../studies/engine";
import { handInputs, handSource } from "../studies/testing/harness";
import type { StudyDefinition, StudyInput } from "../studies/types";
import { AlertEngine, alertMarkId } from "./engine";
import type { AlertCondition, AlertFiring, AlertRule } from "./types";

/**
 * A study whose outputs the test writes directly: `x` is the reference print of the input, `y` is its
 * negation, `ev` is an event output that completes an event whenever `levelRows` is not zero (value: the
 * rows). `x` and `y` warm up over `warm` quanta.
 */
const probe: StudyDefinition = {
  id: "probe",
  order: 0,
  title: "study.title",
  short: "study.title",
  params: [{ id: "warm", label: "study.title", default: 1, min: 1, max: 1000, step: 1 }],
  presets: [{ id: "default", label: "study.title", params: { warm: 1 } }],
  outputs: [
    { id: "x", label: "study.title", unit: "ratio", decimals: 2 },
    { id: "y", label: "study.title", unit: "ratio", decimals: 2 },
    { id: "ev", label: "study.title", unit: "seconds", decimals: 1, event: true },
    { id: "orders", label: "study.title", unit: "ratio", decimals: 0, needs: ["orderCounts"] },
  ],
  views: [{ id: "x", label: "study.title", outputs: ["x"] }],
  primary: ["x"],
  alerts: [],
  create(params) {
    let n = 0;
    let events = 0;
    let last = Number.NaN;
    return {
      update(input, values, progress) {
        n++;
        if (input.levelRows !== 0) {
          events++;
          last = input.levelRows;
        }
        values[0] = input.ref;
        values[1] = -input.ref;
        values[2] = last;
        values[3] = 0;
        progress[0] = progress[1] = Math.min(1, n / params.warm);
        progress[2] = events > 0 ? 1 : 0;
        progress[3] = 1;
      },
      events: () => events,
    };
  },
};

const definitions = new Map([[probe.id, probe]]);

function rule(conditions: Array<Partial<AlertCondition>>, extra: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "r",
    name: "rule",
    mode: "all",
    conditions: conditions.map((c) => ({
      study: "probe",
      output: "x",
      abs: false,
      op: "gt",
      threshold: { kind: "absolute", value: 1 },
      ...c,
    })),
    sustainS: 0,
    cooldownS: 0,
    severity: "warning",
    actions: { notify: true, mark: true, pause: false },
    enabled: true,
    builtin: false,
    published: false,
    ...extra,
  };
}

interface Rig {
  studies: StudyEngine;
  alerts: AlertEngine;
  marks: TimeMark[];
  pauses: AlertFiring[];
  fired: AlertFiring[];
  /** Feeds the quanta; `x` is the probe value of each (undefined keeps the previous one). */
  feed(xs: ReadonlyArray<number | undefined>, extra?: Partial<StudyInput>[]): void;
}

function rig(rules: AlertRule[], options: { quantumNs?: number; orderCounts?: boolean; minSamples?: number } = {}): Rig {
  const source = handSource({ quantumNs: options.quantumNs ?? 100_000_000, orderCounts: options.orderCounts ?? true });
  const studies = new StudyEngine(source, definitions);
  const marks: TimeMark[] = [];
  const pauses: AlertFiring[] = [];
  const fired: AlertFiring[] = [];
  const alerts = new AlertEngine(
    studies,
    {
      fired: (firing) => fired.push(firing),
      marks: { add: (mark) => marks.push(mark) },
      pause: { pause: (firing) => pauses.push(firing) },
    },
    { percentileMinSamples: options.minSamples },
  );
  alerts.setRules(rules);
  let q = 0;
  return {
    studies,
    alerts,
    marks,
    pauses,
    fired,
    feed(xs, extra = []) {
      const inputs = handInputs(
        xs.map((x) => ({ bid: 0, ask: 1, ref: x })),
        source.quantumNs,
        q,
      );
      inputs.forEach((input, i) => studies.push({ ...input, ...extra[i] }));
      q += xs.length;
    },
  };
}

/** Quantum indices (by end time) at which the rule fired. */
const firedAt = (r: Rig, quantumNs = 100_000_000): number[] => r.alerts.history.map((f) => f.tsNs / quantumNs - 1);

describe("alert operators", () => {
  it("gt and lt fire on the first quantum the comparison holds, once while it holds", () => {
    const gt = rig([rule([{ op: "gt", threshold: { kind: "absolute", value: 1 } }])]);
    gt.feed([0, 1, 2, 3, 1, 0, 5]);
    expect(firedAt(gt)).toEqual([2, 6]);
    const lt = rig([rule([{ op: "lt", threshold: { kind: "absolute", value: 1 } }])]);
    lt.feed([2, 1, 0.5, 0, 3, -1]);
    expect(firedAt(lt)).toEqual([2, 5]);
  });

  it("crossUp needs a crossing: a value already above when the study is defined does not count", () => {
    const r = rig([rule([{ op: "crossUp", threshold: { kind: "absolute", value: 1 } }])]);
    r.feed([5, 6, 5, 1, 0, 2, 3, 0.5, 4]);
    expect(firedAt(r)).toEqual([5, 8]);
  });

  it("crossDown is the mirror image", () => {
    const r = rig([rule([{ op: "crossDown", threshold: { kind: "absolute", value: 1 } }])]);
    r.feed([0, 0, 2, 0.5, 0, 3, 1, 0.9]);
    expect(firedAt(r)).toEqual([3, 7]);
  });

  it("compares the absolute value when asked", () => {
    const r = rig([rule([{ abs: true, threshold: { kind: "absolute", value: 0.8 } }])]);
    r.feed([0, -0.9, 0, 0.85]);
    expect(firedAt(r)).toEqual([1, 3]);
    expect(r.alerts.history[0].values).toEqual([0.9]);
  });

  it("combines conditions with all and any", () => {
    const both = [{ output: "x", threshold: { kind: "absolute" as const, value: 1 } }, { output: "y", threshold: { kind: "absolute" as const, value: -3 } }];
    // x > 1 and −x > −3, that is 1 < x < 3.
    const all = rig([rule(both, { mode: "all" })]);
    all.feed([0, 2, 0, 4, 0, 2.5]);
    expect(firedAt(all)).toEqual([1, 5]);
    // x > 1 or −x > −3: always true for x < 3, and for x > 1.
    const any = rig([rule(both, { mode: "any" })]);
    any.feed([0, 2, 4]);
    expect(firedAt(any)).toEqual([0]);
  });
});

describe("persistence and cool-down, in simulated time", () => {
  it("fires only once the combination has held for sustainS seconds", () => {
    const r = rig([rule([{}], { sustainS: 1 })]);
    // True for 9 quanta (0.8 s of span), then false, then true for 11 quanta.
    r.feed([...Array(9).fill(2), 0, ...Array(11).fill(2)]);
    // Held from quantum 10 (end 1.1 s): fires at quantum 20 (end 2.1 s), exactly 1 s later.
    expect(firedAt(r)).toEqual([20]);
    expect(r.alerts.history[0].sinceNs).toBe(1_100_000_000);
  });

  it("counts seconds, not quanta: with 50 ms quanta it takes twice the quanta", () => {
    const r = rig([rule([{}], { sustainS: 1 })], { quantumNs: 50_000_000 });
    r.feed(Array(30).fill(2));
    expect(firedAt(r, 50_000_000)).toEqual([20]);
  });

  it("does not fire again before the cool-down ends, and starts counting after it", () => {
    const r = rig([rule([{}], { cooldownS: 1, sustainS: 0.2 })]);
    // Fires at 2 (held since 0), falls at 3, holds again from 4: in cool-down until 1.3 s (end of quantum 12).
    r.feed([2, 2, 2, 0, ...Array(15).fill(2)]);
    // Cool-down ends at quantum 12 (end 1.3 s): pending from there, fires 0.2 s later at quantum 14.
    expect(firedAt(r)).toEqual([2, 14]);
    expect(r.alerts.status("r")?.state).toBe("firing");
  });

  it("a firing longer than the cool-down can fire again as soon as it ends and holds again", () => {
    const r = rig([rule([{}], { cooldownS: 0.3 })]);
    r.feed([2, 2, 2, 2, 2, 2, 0, 2]);
    expect(firedAt(r)).toEqual([0, 7]);
  });
});

describe("thresholds that are percentiles of the session", () => {
  it("samples once per second, is warming until enough samples, then uses f[min(n − 1, ⌊p n⌋)]", () => {
    const r = rig([rule([{ threshold: { kind: "percentile", p: 90 } }])], { minSamples: 10 });
    // Quantum q ends at (q + 1) × 0.1 s. The sample of a second is the first quantum that ends in it: quantum 0
    // (0.1 s, second 0), then quanta 9, 19, 29, … (1.0 s, 2.0 s, …). Their values: 0, then 0.9, 1.9, …, 19.9.
    const xs: number[] = [];
    for (let q = 0; q < 200; q++) xs.push(q % 10 === 9 ? q / 10 : 0);
    r.feed(xs);
    // 21 samples; p90 is f[min(20, ⌊0.9 × 21⌋)] = f[18] = 17.9. No value reached it outside the sampled quanta.
    expect(r.alerts.status("r")?.thresholds[0]).toBeCloseTo(17.9, 9);
    // The 10th sample (quantum 89) defines it at f[9] = 8.9, which 8.9 does not exceed; 9.9 at quantum 99 does.
    expect(firedAt(r)[0]).toBe(99);
  });

  it("fires when the value goes above the session percentile, never before the percentile exists", () => {
    const r = rig([rule([{ threshold: { kind: "percentile", p: 50 } }])], { minSamples: 6 });
    r.feed(Array(40).fill(1)); // samples at quanta 0, 9, 19, 29, 39: five, not enough
    r.feed([100]);
    expect(r.alerts.history.length).toBe(0);
    expect(r.alerts.status("r")?.state).toBe("warming");
    r.feed(Array(9).fill(1)); // sixth sample at quantum 49 (quantum 40 was not sampled): p50 = 1
    r.feed([1.5]);
    expect(firedAt(r)).toEqual([50]);
    expect(r.alerts.history[0].thresholds).toEqual([1]);
  });
});

describe("warm-up, availability and events", () => {
  it("never fires while a study it reads is warming up", () => {
    const r = rig([rule([{ params: { warm: 5 } }])]);
    r.feed([9, 9, 9, 9]);
    expect(r.alerts.history.length).toBe(0);
    expect(r.alerts.status("r")?.state).toBe("warming");
    r.feed([9]);
    expect(firedAt(r)).toEqual([4]);
  });

  it("says when the source cannot give an output", () => {
    const r = rig([rule([{ output: "orders", op: "lt" }])], { orderCounts: false });
    r.feed([0, 0]);
    expect(r.alerts.status("r")?.state).toBe("unavailable");
    expect(r.alerts.history.length).toBe(0);
  });

  it("checks an event output once per event, even with the same value", () => {
    const r = rig([rule([{ output: "ev", threshold: { kind: "absolute", value: 5 } }])]);
    const rows = [0, 7, 0, 0, 7, 3, 9, 0];
    r.feed(Array(rows.length).fill(0), rows.map((levelRows) => ({ levelRows })));
    expect(firedAt(r)).toEqual([1, 4, 6]);
  });
});

describe("actions", () => {
  it("pauses once per firing, however long it holds", () => {
    const r = rig([rule([{}], { actions: { notify: true, mark: false, pause: true } })]);
    r.feed([2, 2, 2, 2, 2, 0, 2, 2]);
    expect(r.pauses.length).toBe(2);
    expect(r.alerts.history.every((f) => f.paused)).toBe(true);
    expect(r.marks.length).toBe(0);
  });

  it("marks the time axes with the severity, and closes the mark when the rule stops holding", () => {
    const r = rig([rule([{}], { severity: "critical" })]);
    r.feed([2, 2, 2, 0]);
    expect(r.marks.length).toBe(2);
    const [open, closed] = r.marks;
    expect(open).toMatchObject({ kind: "alert", severity: "critical", tsNs: 100_000_000, label: "rule", feed: 0 });
    expect(open.endNs).toBeUndefined();
    expect(closed.id).toBe(open.id);
    expect(closed.endNs).toBe(400_000_000);
    expect(open.id).toBe(alertMarkId(r.alerts.history[0]));
    expect(r.alerts.history[0].endNs).toBe(400_000_000);
    expect(r.fired.length).toBe(1);
  });

  it("disabled rules neither fire nor hold study runs", () => {
    const r = rig([rule([{}], { enabled: false })]);
    expect(r.studies.runs.length).toBe(0);
    r.feed([5, 5]);
    expect(r.alerts.history.length).toBe(0);
    expect(r.alerts.status("r")?.state).toBe("disabled");
  });

  it("releases the runs of rules that are removed, and keeps the state of rules that did not change", () => {
    const a = rule([{}], { id: "a" });
    const b = rule([{ params: { warm: 3 } }], { id: "b" });
    const r = rig([a, b]);
    expect(r.studies.runs.length).toBe(2);
    r.feed([2]);
    expect(r.alerts.status("a")?.state).toBe("firing");
    r.alerts.setRules([a]);
    expect(r.studies.runs.length).toBe(1);
    expect(r.alerts.status("a")?.state).toBe("firing");
    r.alerts.dispose();
    expect(r.studies.runs.length).toBe(0);
  });

  it("starts over when the study engine restarts (a jump in a recording)", () => {
    const r = rig([rule([{ op: "crossUp" }], { cooldownS: 100 })]);
    r.feed([0, 2]);
    expect(firedAt(r)).toEqual([1]);
    r.studies.reset();
    expect(r.alerts.history[0].endNs).toBe(200_000_000);
    r.feed([0, 2]);
    expect(firedAt(r)).toEqual([1, 3]);
  });

  it("reports the most severe alert state of a study", () => {
    const r = rig([rule([{}], { id: "w", severity: "warning" }), rule([{}], { id: "c", severity: "critical", sustainS: 10 })]);
    r.feed([2]);
    expect(r.alerts.studyAlert("probe")).toEqual({ state: "firing", severity: "warning" });
    expect(r.alerts.studyAlert("other")).toBeNull();
  });
});
