// A feed source delivers `mlf/1` messages, as bytes, from wherever they come: the live server, a recording
// or the synthetic market. Everything downstream (decoder, stores, panels) is the same for all of them.

export type SourceStatus = "idle" | "playing" | "paused" | "finished";

export interface SourceCapabilities {
  /** The source can be paused and resumed. */
  pause: boolean;
  /** The source can advance a paused session by single quanta. */
  step: boolean;
  /** Pacing factors the source accepts (simulated seconds per wall second). */
  speeds: readonly number[];
}

export interface FeedSink {
  /** One encoded message. The buffer belongs to the sink until it returns. */
  message(bytes: Uint8Array): void;
  status(status: SourceStatus): void;
}

export interface FeedSource {
  /** Stable identifier of the kind of source (`synthetic`, `live`, `recording`). */
  readonly kind: string;
  readonly capabilities: SourceCapabilities;
  readonly status: SourceStatus;
  readonly speed: number;
  /** Starts delivering messages; the first one is always a `hello`. */
  open(sink: FeedSink): void;
  close(): void;
  play(): void;
  pause(): void;
  setSpeed(x: number): void;
  step(quanta: number): void;
}
