// What the panels get from the application: the store of the feed they show.

import { createContext, useContext, useEffect, useState } from "react";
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
  useEffect(() => {
    setValue(read());
    const timer = setInterval(() => setValue(read()), intervalMs);
    return () => clearInterval(timer);
    // The reader closes over the store, which is stable for the life of the panel.
  }, [intervalMs]);
  return value;
}
