// The source a session runs on, as the person chose it: in the source picker or in the address.
//
//   source=synthetic   seed=N  q=100|50 (ms)  speed=X  prefill=S (simulated seconds)  paused=1
//   source=recording   rec=<URL of a .mlrec>  t=S (start, simulated seconds)  speed=X  paused=1
//   source=live        session=<id>  server=<origin>  (the page's own origin by default)
//
// Without `source`, `rec` means a recording and `session` a live session; otherwise the synthetic market.
// The recording and live sources are loaded on demand: the synthetic one is what the page needs at first.

import type { FeedSource } from "../core/sources";
import { SyntheticSource } from "../core/sources/syntheticSource";

export type SourceChoice =
  | { kind: "synthetic"; seed: number; quantumMs: number; speed: number; prefillSeconds: number; startPaused: boolean }
  | { kind: "recording"; url?: string; file?: File; startSeconds?: number; speed: number; startPaused: boolean }
  | { kind: "live"; sessionId: string; server?: string };

export function choiceFromParams(params: URLSearchParams): SourceChoice {
  const number = (name: string, fallback: number): number => {
    const value = Number(params.get(name));
    return params.has(name) && params.get(name) !== "" && Number.isFinite(value) ? value : fallback;
  };
  const kind = params.get("source") ?? (params.has("rec") ? "recording" : params.has("session") ? "live" : "synthetic");
  const startPaused = params.get("paused") === "1";
  if (kind === "recording" && params.get("rec")) {
    return {
      kind: "recording",
      url: params.get("rec")!,
      startSeconds: params.has("t") ? number("t", 0) : undefined,
      speed: number("speed", 1),
      startPaused,
    };
  }
  if (kind === "live" && params.get("session")) {
    return { kind: "live", sessionId: params.get("session")!, server: params.get("server") ?? undefined };
  }
  return {
    kind: "synthetic",
    seed: number("seed", 1),
    quantumMs: number("q", 100),
    speed: number("speed", 1),
    prefillSeconds: number("prefill", 0),
    startPaused,
  };
}

/** The query parameters that reproduce a choice (a file picked from disk cannot be put in an address). */
export function paramsOfChoice(choice: SourceChoice): Record<string, string> | null {
  switch (choice.kind) {
    case "synthetic":
      return { source: "synthetic", seed: String(choice.seed) };
    case "recording":
      return choice.url ? { source: "recording", rec: choice.url } : null;
    case "live":
      return { source: "live", session: choice.sessionId, ...(choice.server ? { server: choice.server } : {}) };
  }
}

export async function createSource(choice: SourceChoice): Promise<FeedSource> {
  switch (choice.kind) {
    case "synthetic":
      return new SyntheticSource({
        seed: choice.seed,
        quantumNs: choice.quantumMs * 1e6,
        speed: choice.speed,
        prefillSeconds: choice.prefillSeconds,
        startPaused: choice.startPaused,
      });
    case "recording": {
      const { RecordingSource } = await import("../core/recording/recordingSource");
      const input = choice.file ?? choice.url;
      if (!input) throw new Error("a recording needs a URL or a file");
      return new RecordingSource(input, {
        speed: choice.speed,
        startPaused: choice.startPaused,
        startNs: choice.startSeconds !== undefined ? choice.startSeconds * 1e9 : -1,
      });
    }
    case "live": {
      const { LiveSource } = await import("../core/sources/liveSource");
      return new LiveSource(choice.sessionId, { baseUrl: choice.server });
    }
  }
}

/** Writes a choice into the address bar (without reloading), keeping the other parameters. */
export function rememberChoice(choice: SourceChoice): void {
  const params = paramsOfChoice(choice);
  if (!params || typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    for (const name of ["source", "seed", "rec", "t", "session", "server", "prefill", "paused"]) url.searchParams.delete(name);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    window.history.replaceState(window.history.state, "", url);
  } catch {
    // Not in a page.
  }
}
