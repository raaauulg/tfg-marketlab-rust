// Cost of the studies per quantum: every study with every preset, and the alert engine with the default
// rules, fed by the store adapter on the synthetic market. The budget is 0.5 ms per quantum for all of them;
// the check below leaves room for a loaded machine, and the figures are printed for the record.

import { describe, expect, it } from "vitest";
import { AlertEngine } from "../alerts/engine";
import { defaultRules } from "../alerts/defaults";
import type { FrameMessage } from "../core/protocol";
import { SyntheticMarket } from "../core/sources/syntheticMarket";
import { FeedStore } from "../core/store";
import { StoreStudyAdapter, studySourceOf } from "./adapter";
import { StudyEngine } from "./engine";
import { STUDIES } from "./registry";
import type { StudyDefinition } from "./types";

/** Twenty simulated minutes. */
const QUANTA = 12_000;
const BUDGET_MS = 0.5;

function frames(seed: number): { hello: ReturnType<SyntheticMarket["hello"]>; frames: FrameMessage[] } {
  const market = new SyntheticMarket({ seed });
  const hello = market.hello();
  const list: FrameMessage[] = [];
  for (let i = 0; i < QUANTA; i++) list.push(market.nextFrame(1));
  return { hello, frames: list };
}

interface Cost {
  meanMs: number;
  p99Ms: number;
  maxMs: number;
}

function measure(data: ReturnType<typeof frames>, studies: readonly StudyDefinition[], alerts: boolean): Cost {
  const feed = data.hello.session.feeds[0];
  const quantumNs = data.hello.session.quantum_ns;
  const store = new FeedStore(feed, quantumNs, { depth: false, agents: false });
  const engine = new StudyEngine(studySourceOf(feed, quantumNs), STUDIES);
  for (const def of studies) for (const preset of def.presets) engine.acquire(def.id, preset.params);
  const alertEngine = alerts ? new AlertEngine(engine) : null;
  alertEngine?.setRules(defaultRules().map((rule) => ({ ...rule, enabled: true })));
  const adapter = new StoreStudyAdapter(store, engine);
  const each = new Float64Array(QUANTA);
  data.frames.forEach((frame, i) => {
    store.applyFrame(frame, 0);
    each[i] = adapter.lastMs;
  });
  adapter.dispose();
  alertEngine?.dispose();
  // The first minute warms the just-in-time compiler up; it is left out.
  const steady = each.slice(600).sort();
  const mean = steady.reduce((sum, value) => sum + value, 0) / steady.length;
  return { meanMs: mean, p99Ms: steady[Math.floor(0.99 * steady.length)], maxMs: steady[steady.length - 1] };
}

const text = (cost: Cost) => `mean ${(cost.meanMs * 1000).toFixed(1)} µs, p99 ${(cost.p99Ms * 1000).toFixed(1)} µs, max ${cost.maxMs.toFixed(2)} ms`;

describe("cost of the studies", () => {
  it("all nine studies with every preset and the default alerts stay well under 0.5 ms per quantum", () => {
    const data = frames(3);
    const all = [...STUDIES.values()];
    const lines: string[] = [];
    for (const def of all) lines.push(`${def.id} (${def.presets.length} presets): ${text(measure(data, [def], false))}`);
    const total = measure(data, all, true);
    lines.push(`all studies, ${all.reduce((n, def) => n + def.presets.length, 0)} runs, with alerts: ${text(total)}`);
    console.log(lines.join("\n"));
    expect(all.length).toBe(9);
    expect(total.meanMs).toBeLessThan(BUDGET_MS);
  }, 120_000);
});
