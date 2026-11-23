// The shared cursor (design: «cursor compartido»): the instant under the pointer in whichever time plot it is,
// so that every other time plot draws a line at the same instant. Plots write it from their pointer events and
// read it in their frame; it never goes through React.

type Listener = () => void;

let current: { timeNs: number; source: string } | null = null;
const listeners = new Set<Listener>();

export const sharedCursor = {
  /** Instant under the pointer, ns of session time, and the plot it comes from; null when no plot has it. */
  get(): { timeNs: number; source: string } | null {
    return current;
  },
  set(source: string, timeNs: number | null): void {
    if (timeNs === null) {
      if (current?.source !== source) return;
      current = null;
    } else if (current?.source === source && current.timeNs === timeNs) {
      return;
    } else {
      current = { timeNs, source };
    }
    for (const listener of listeners) listener();
  },
  /** Calls `listener` whenever the cursor moves; returns the function that stops it. */
  watch(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
