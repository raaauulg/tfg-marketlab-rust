// The runtime after a warm-up: a paused session that jumped past what the model had simulated gets the key frame
// of the target with one step when the server leaves it without one.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedSession } from "../../core/session";
import { CompareRuntime } from "./runtime";

function fakeSession(source: { warming: number | null; status: string; jumps: number; step: (n: number) => void }): FeedSession {
  return { source } as unknown as FeedSession;
}

describe("the end of a warm-up after a jump", () => {
  afterEach(() => vi.useRealTimers());

  it("steps once when the columns are still empty and the session is paused", () => {
    vi.useFakeTimers();
    const steps: number[] = [];
    const source = { warming: 0.5 as number | null, status: "paused", jumps: 1, step: (n: number) => steps.push(n) };
    const runtime = new CompareRuntime();
    runtime.session = fakeSession(source);
    expect(runtime.warmup(0)?.progress).toBe(0.5);
    source.warming = null;
    expect(runtime.warmup(1000)).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(steps).toEqual([1]);
    // Nothing more once the warm-up is over.
    runtime.warmup(2000);
    vi.advanceTimersByTime(1000);
    expect(steps).toEqual([1]);
  });

  it("leaves alone a session that plays, or that never jumped", () => {
    vi.useFakeTimers();
    const steps: number[] = [];
    for (const [status, jumps] of [["playing", 1], ["paused", 0]] as const) {
      const source = { warming: 0.9 as number | null, status, jumps, step: (n: number) => steps.push(n) };
      const runtime = new CompareRuntime();
      runtime.session = fakeSession(source);
      runtime.warmup(0);
      source.warming = null;
      runtime.warmup(1000);
      vi.advanceTimersByTime(1000);
    }
    expect(steps).toEqual([]);
  });
});
