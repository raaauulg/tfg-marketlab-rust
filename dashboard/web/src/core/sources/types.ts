// A feed source delivers `mlf/1` messages, as bytes, from wherever they come: the live server, a recording
// or the synthetic market. Everything downstream (decoder, stores, panels) is the same for all of them.

import type { AckMessage } from "../protocol";

/**
 * `connecting` covers everything before the first message of a source that has to fetch or to connect (and a
 * reconnection); `error` means the source gave up or was given something it cannot read.
 */
export type SourceStatus = "idle" | "connecting" | "playing" | "paused" | "finished" | "error";

export interface SourceCapabilities {
  /** The source can be paused and resumed. */
  pause: boolean;
  /** The source can advance a paused session by single quanta. */
  step: boolean;
  /** Pacing factors the source accepts (simulated seconds per wall second). */
  speeds: readonly number[];
  /** The source can jump to an instant of the session (`seek`). */
  seek: boolean;
  /** The session takes injections and can keep a counterfactual twin (`inject`, `fork`). */
  inject: boolean;
}

/** A stretch of history the source is delivering faster than it will be played, in quanta. */
export interface SourceBackfill {
  fromQ: number;
  toQ: number;
}

export interface FeedSink {
  /**
   * Messages delivered and not applied yet. A source that delivers history faster than it is played looks at
   * it and waits, so that the backlog stays small.
   */
  readonly pending: number;
  /** One encoded message. The buffer is handed over to the sink: the source must not write into it again. */
  message(bytes: Uint8Array): void;
  /** The status, the speed, the capabilities or the error of the source changed. */
  status(status: SourceStatus): void;
  /**
   * What follows does not continue what was delivered before (the source jumped): the sink forgets what it
   * holds and starts again at the next key frame.
   */
  discontinuity(): void;
}

export interface FeedSource {
  /** Stable identifier of the kind of source (`synthetic`, `live`, `recording`). */
  readonly kind: string;
  readonly capabilities: SourceCapabilities;
  readonly status: SourceStatus;
  readonly speed: number;
  /** Why the source is in `error`, or what made it reconnect; null when all is well. */
  readonly error: string | null;
  /** The history fill under way, if any. */
  readonly backfill: SourceBackfill | null;
  /** Starts delivering messages; the first one is always a `hello`. */
  open(sink: FeedSink): void;
  close(): void;
  play(): void;
  pause(): void;
  setSpeed(x: number): void;
  step(quanta: number): void;
  /**
   * Jumps to an instant of the session, in ns. Only when `capabilities.seek`. `prerollNs`: history to deliver at
   * once before `tNs` (the visible window of the charts).
   */
  seek?(tNs: number, prerollNs?: number): void;
  /** Applies an action to the session (see the protocol, §3). Only when `capabilities.inject`. */
  inject?(action: Record<string, unknown>): Promise<AckMessage>;
  /** Keeps or drops the counterfactual twin. Only when `capabilities.inject`. */
  fork?(on: boolean): Promise<AckMessage>;
}
