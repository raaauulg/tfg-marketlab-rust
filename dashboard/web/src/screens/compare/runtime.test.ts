// The runtime during a warm-up and at its end: the pace it reports, and that the end of the warm-up asks nothing of
// the session (the server sends the key frames of the position it waited for, also when paused, protocol §6.2).

import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedSession } from "../../core/session";
import { CompareRuntime } from "./runtime";

function fakeSession(source: { warming: number | null; status: string; jumps: number; step: (n: number) => void }): FeedSession {
  return { source } as unknown as FeedSession;
}

describe("the warm-up of a comparison", () => {
  afterEach(() => vi.useRealTimers());

  it("reports the progress while warming and nothing after", () => {
    const source = { warming: 0.2 as number | null, status: "paused", jumps: 1, step: () => undefined };
    const runtime = new CompareRuntime();
    runtime.session = fakeSession(source);
    expect(runtime.warmup(0)?.progress).toBe(0.2);
    source.warming = 0.6;
    const pace = runtime.warmup(4000);
    expect(pace?.progress).toBe(0.6);
    expect(pace?.etaS).toBeCloseTo(4000 * (0.4 / 0.4) / 1000, 6);
    source.warming = null;
    expect(runtime.warmup(5000)).toBeNull();
  });

  it("does not step a paused session when a jump's warm-up ends", () => {
    vi.useFakeTimers();
    const steps: number[] = [];
    const source = { warming: 0.5 as number | null, status: "paused", jumps: 1, step: (n: number) => steps.push(n) };
    const runtime = new CompareRuntime();
    runtime.session = fakeSession(source);
    runtime.warmup(0);
    source.warming = null;
    expect(runtime.warmup(1000)).toBeNull();
    vi.advanceTimersByTime(5000);
    expect(steps).toEqual([]);
  });
});
