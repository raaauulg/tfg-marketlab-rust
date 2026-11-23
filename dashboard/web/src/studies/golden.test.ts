// Golden values: the studies against the reference feature pipeline itself.
//
// `testing/golden/pipeline.json` was produced by running `FeaturePipeline` of the cross-environment study,
// unmodified, over the session of `testing/golden/sequence.ts` (see `run_pipeline.py` for how). To
// regenerate it:
//
//   STUDIES_GOLDEN_EXPORT=/tmp/in.json npx vitest run src/studies/golden.test.ts
//   python3 -I src/studies/testing/golden/run_pipeline.py <xover root> /tmp/in.json src/studies/testing/golden/pipeline.json

import { describe, expect, it } from "vitest";
import bookImbalance from "./book-imbalance";
import ofi from "./ofi";
import fixtureText from "./testing/golden/pipeline.json?raw";
import { firstDifference, trace } from "./testing/harness";
import { decodeSeries, GOLDEN_VPIN_BUCKET_LOTS, GOLDEN_VPIN_N, goldenInput, goldenSession, sha256 } from "./testing/golden/sequence";
import ti from "./ti";
import volatility from "./volatility";
import vpin from "./vpin";

interface Fixture {
  provenance: Record<string, string>;
  input_sha256: string;
  steps: number;
  two_sided: string;
  diag: Record<string, number>;
  series: Record<string, string>;
}

const session = goldenSession();
const input = goldenInput(session);
// The test files are type-checked with the browser typings only, so Node is reached through narrow casts.
const exportPath = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.STUDIES_GOLDEN_EXPORT;
if (exportPath) {
  const fs = (await import(/* @vite-ignore */ "node:fs" as string)) as { writeFileSync(path: string, data: string): void };
  fs.writeFileSync(exportPath, input);
}

const fixture = JSON.parse(fixtureText) as Fixture;
const golden = (name: string): Float64Array => decodeSeries(fixture.series[name]);

describe("golden values of the reference pipeline", () => {
  it("the fixture was computed from this very sequence", async () => {
    expect(fixture.input_sha256).toBe(await sha256(input));
    expect(fixture.steps).toBe(session.inputs.length);
  });

  it("VPIN of the study preset is bit-identical, defined or not", () => {
    const bucketBase = GOLDEN_VPIN_BUCKET_LOTS * session.source.lotSize;
    const mine = trace(vpin, { bucketBase, buckets: GOLDEN_VPIN_N }, session.source, session.inputs).out.vpin;
    const reference = golden("vpin");
    expect(firstDifference(mine, reference)).toBe(-1);
    // The sequence is long enough to exercise both states and many bucket closes.
    const defined = [...reference].filter((value) => value === value);
    expect(defined.length).toBeGreaterThan(200);
    expect(defined.length).toBeLessThan(reference.length);
    expect(new Set(defined).size).toBeGreaterThan(20);
  });

  it.each([
    ["ti1", 1],
    ["ti5", 5],
    ["ti30", 30],
  ] as const)("%s is bit-identical", (name, windowS) => {
    const mine = trace(ti, { windowS }, session.source, session.inputs).out.ti;
    expect(firstDifference(mine, golden(name))).toBe(-1);
  });

  it("imb1 and imb5 are bit-identical wherever the book is two-sided", () => {
    const mine = trace(bookImbalance, {}, session.source, session.inputs).out;
    const imb1 = golden("imb1");
    const imb5 = golden("imb5");
    let compared = 0;
    for (let i = 0; i < session.inputs.length; i++) {
      if (fixture.two_sided[i] !== "1") {
        expect(Number.isNaN(mine.imb1[i])).toBe(true);
        continue;
      }
      compared++;
      expect(mine.imb1[i], `imb1 at ${i}`).toBe(imb1[i]);
      expect(mine.imb5[i], `imb5 at ${i}`).toBe(imb5[i]);
    }
    expect(compared).toBeGreaterThan(800);
  });

  it.each([
    ["1", 1],
    ["5", 5],
  ] as const)("OFI over %s s of the study preset: the sum is bit-identical and the z-score too", (name, windowS) => {
    const mine = trace(ofi, { windowS, halfLifeS: 1800 }, session.source, session.inputs).out;
    const lots = Float64Array.from(golden(`ofi${name}`), (x) => x * session.source.lotSize);
    expect(firstDifference(mine.ofi, lots)).toBe(-1);
    const z = golden(`ofi_z${name}`);
    expect(firstDifference(mine.z, z)).toBe(-1);
    expect([...z].filter((x) => x === x && x !== 0).length).toBeGreaterThan(800);
  });

  it("the EWMA volatility is bit-identical", () => {
    const mine = trace(volatility, { windowS: 60, halfLifeS: 300 }, session.source, session.inputs).out.ewma;
    const reference = golden("vol");
    expect(firstDifference(mine, reference)).toBe(-1);
    expect([...reference].filter((x) => x === x).length).toBeGreaterThan(880);
  });
});
