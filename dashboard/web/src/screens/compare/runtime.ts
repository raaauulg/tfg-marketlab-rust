// What the screen keeps of a running comparison session: its two stores (feed 0 simulated, feed 1 real), the
// stretches without a valid book of the real tape, the trackers that compute the measures of the span, the view
// both columns share, and the pace of the warm-up (for the time it still needs).
//
// It follows the session of the application from the moment its `hello` arrives, before the first frame is
// applied, so the measures take every quantum of the span even when the screen is not on view.

import { useApp } from "../../app/appState";
import type { HelloMessage } from "../../core/protocol";
import type { FeedSession } from "../../core/session";
import type { FeedStore } from "../../core/store";
import { compareOfHello, realFeedInfo, type Interval, type RealFeedInfo } from "./spans";
import { FeedTracker } from "./tracker";
import { SharedView } from "./view";

export interface WarmupPace {
  /** Progress of the warm-up, 0 to 1. */
  progress: number;
  /** Seconds of wall time still needed, estimated from the pace so far; NaN while it cannot be told. */
  etaS: number;
}

export class CompareRuntime {
  session: FeedSession | null = null;
  hello: HelloMessage | null = null;
  compare: { fromNs: number; toNs: number; gridNs: number } | null = null;
  real: FeedStore | null = null;
  sim: FeedStore | null = null;
  realInfo: RealFeedInfo | null = null;
  trackers: { real: FeedTracker; sim: FeedTracker } | null = null;
  readonly view = new SharedView();
  private samples: Array<{ at: number; progress: number }> = [];

  /** The stretches without a valid book, inside the span. */
  invalid(): readonly Interval[] {
    return this.realInfo?.invalid ?? [];
  }

  /** Follows the application's session: a new `hello` of a comparison builds everything again. */
  follow(session: FeedSession | null, hello: HelloMessage | null): void {
    if (session === this.session && hello === this.hello) return;
    const compare = compareOfHello(hello);
    if (session !== this.session) this.samples = [];
    this.session = session;
    this.hello = hello;
    this.compare = compare;
    const feeds = hello?.session.feeds ?? [];
    const realFeed = compare ? feeds.find((feed) => feed.source === "real") : undefined;
    const simFeed = compare ? feeds.find((feed) => feed.source !== "real") : undefined;
    const real = realFeed && session ? session.store(realFeed.feed) : null;
    const sim = simFeed && session ? session.store(simFeed.feed) : null;
    if (real !== this.real || sim !== this.sim || !compare) {
      this.trackers?.real.dispose();
      this.trackers?.sim.dispose();
      this.trackers = null;
    }
    this.real = real;
    this.sim = sim;
    this.realInfo = realFeed ? realFeedInfo(realFeed) : null;
    this.view.setStores(real, sim);
    if (compare && real && sim && !this.trackers) {
      const spanS = (compare.toNs - compare.fromNs) / 1e9;
      const invalid = this.invalid();
      this.trackers = { real: new FeedTracker(real, invalid, spanS), sim: new FeedTracker(sim, invalid, spanS) };
    }
  }

  /** Progress of the warm-up and the time it still needs, from what the source said; null when not warming. */
  warmup(nowMs: number = Date.now()): WarmupPace | null {
    const source = this.session?.source as { warming?: number | null } | undefined;
    const progress = source?.warming;
    // The end of a warm-up needs nothing from the page: the server sends the key frames of the position it
    // waited for, also when the session stays paused there (protocol §6.2).
    if (typeof progress !== "number") {
      this.samples = [];
      return null;
    }
    const last = this.samples[this.samples.length - 1];
    if (!last || last.progress !== progress) this.samples.push({ at: nowMs, progress });
    if (this.samples.length > 120) this.samples.splice(0, this.samples.length - 120);
    return { progress, etaS: etaOf(this.samples, nowMs) };
  }
}

/**
 * Seconds still needed to reach progress 1 at the pace of the samples (progress against wall time, ms): the slope
 * between the first and the latest sample, once they are at least three seconds and a percent apart.
 */
export function etaOf(samples: ReadonlyArray<{ at: number; progress: number }>, nowMs: number): number {
  if (samples.length < 2) return Number.NaN;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const dt = (last.at - first.at) / 1000;
  const dp = last.progress - first.progress;
  if (dt < 3 || dp < 0.01) return Number.NaN;
  const rate = dp / dt;
  const sinceLast = Math.max(0, (nowMs - last.at) / 1000);
  return Math.max(0, (1 - last.progress) / rate - sinceLast);
}

/** The one runtime of the page, following the application's session. */
export const compareRuntime = new CompareRuntime();

useApp.subscribe((state) => compareRuntime.follow(state.session, state.hello));
compareRuntime.follow(useApp.getState().session, useApp.getState().hello);
