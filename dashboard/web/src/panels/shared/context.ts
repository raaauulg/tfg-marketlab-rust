// What the panels get from the application: the store of the feed they show.

import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { FeedStore } from "../../core/store";

export const FeedStoreContext = createContext<FeedStore | null>(null);

/** The store of the active feed. Panels are only mounted once it exists. */
export function useFeedStore(): FeedStore {
  const store = useContext(FeedStoreContext);
  if (!store) throw new Error("panel rendered outside a feed");
  return store;
}

/**
 * A value read from the store a few times per second, for the slow readouts of the toolbars (counts,
 * totals). Fast-changing content is painted by the renderers, not by React.
 */
export function usePolled<T>(read: () => T, intervalMs = 500): T {
  const [value, setValue] = useState(read);
  // The latest reader is used, so it may close over values that arrive later (the renderer of the panel).
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    setValue(reader.current());
    const timer = setInterval(() => setValue(reader.current()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return value;
}
