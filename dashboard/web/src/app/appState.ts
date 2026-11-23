// Application state that React renders from: the active session and the transport.

import { create } from "zustand";
import { FeedSession } from "../core/session";
import type { FeedSource, SourceStatus } from "../core/sources";
import type { FeedStore, FeedStoreOptions } from "../core/store";

interface AppState {
  session: FeedSession | null;
  /** Store of the feed on screen; null until the source has said hello. */
  store: FeedStore | null;
  status: SourceStatus;
  speed: number;
  /** Starts a session on a source, replacing the current one. */
  start(source: FeedSource, storeOptions?: Partial<FeedStoreOptions>): FeedSession;
  play(): void;
  pause(): void;
  setSpeed(x: number): void;
}

export const useApp = create<AppState>((set, get) => ({
  session: null,
  store: null,
  status: "idle",
  speed: 1,
  start(source, storeOptions) {
    get().session?.close();
    const session = new FeedSession(source, storeOptions);
    session.onChange = () => set({ store: session.store(), status: source.status, speed: source.speed });
    set({ session, store: null, status: source.status, speed: source.speed });
    session.open();
    return session;
  },
  play() {
    get().session?.source.play();
  },
  pause() {
    get().session?.source.pause();
  },
  setSpeed(x) {
    const source = get().session?.source;
    if (!source) return;
    source.setSpeed(x);
    set({ speed: source.speed });
  },
}));
