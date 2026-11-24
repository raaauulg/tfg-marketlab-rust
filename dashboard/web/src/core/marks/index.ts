// Time marks shared by every time chart of a session: the warm-up, the spans without a valid book of a real
// tape, the spans a trading calendar keeps closed, the injections and the alerts. Whoever knows about an event adds a mark; every time chart draws the
// marks that fall inside its window, so an event is at the same place in all of them.

import { create } from "zustand";

/** `closed`: a span in which the calendar of the market keeps it closed (protocol draft 7). */
export type MarkKind = "warmup" | "gap" | "closed" | "injection" | "alert";
export type MarkSeverity = "good" | "warning" | "serious" | "critical";

export interface TimeMark {
  /** Unique within the session; adding a mark with an existing id replaces it. */
  id: string;
  kind: MarkKind;
  /** Feed the mark belongs to; absent when it applies to every feed of the session. */
  feed?: number;
  /** Start of the mark, in nanoseconds of session time. */
  tsNs: number;
  /** End of the marked span, for the kinds that cover an interval (warm-up, gaps, a sustained alert). */
  endNs?: number;
  /** Status of an alert mark; drawn with its icon and label, never as colour alone. */
  severity?: MarkSeverity;
  /** Dictionary key of the text shown next to the mark, with its parameters. */
  labelKey?: string;
  labelParams?: Readonly<Record<string, string | number>>;
  /** Text shown as it is (a rule named by the user); wins over `labelKey`. */
  label?: string;
}

interface MarksState {
  /** Sorted by `tsNs`. The array is replaced on every change, so renderers can compare references. */
  marks: readonly TimeMark[];
  add(mark: TimeMark): void;
  remove(id: string): void;
  /** Drops the marks that match; all of them without a predicate (a new session). */
  clear(match?: (mark: TimeMark) => boolean): void;
}

/**
 * Alert marks kept at most: the oldest one gives way to a new one past this, as the history of the firings does
 * (`ALERT_LOG_LIMIT`), so a long session does not grow them without end. Other marks (injections, gaps, the
 * warm-up) come from the session and are few.
 */
export const ALERT_MARK_LIMIT = 500;

export const useMarks = create<MarksState>((set) => ({
  marks: [],
  add(mark) {
    set((state) => {
      let marks = state.marks.filter((other) => other.id !== mark.id);
      let at = marks.length;
      while (at > 0 && marks[at - 1]!.tsNs > mark.tsNs) at--;
      marks.splice(at, 0, mark);
      if (mark.kind === "alert") {
        let alerts = 0;
        for (const other of marks) if (other.kind === "alert") alerts++;
        if (alerts > ALERT_MARK_LIMIT) {
          // Sorted by time: the first alert marks are the oldest.
          let drop = alerts - ALERT_MARK_LIMIT;
          marks = marks.filter((other) => other.kind !== "alert" || drop-- <= 0);
        }
      }
      return { marks };
    });
  },
  remove(id) {
    set((state) => ({ marks: state.marks.filter((mark) => mark.id !== id) }));
  },
  clear(match) {
    set((state) => ({ marks: match ? state.marks.filter((mark) => !match(mark)) : [] }));
  },
}));

/** The marks that overlap `[fromNs, toNs]`, for the feed on screen. */
export function marksInWindow(marks: readonly TimeMark[], fromNs: number, toNs: number, feed?: number): TimeMark[] {
  const out: TimeMark[] = [];
  for (const mark of marks) {
    if (mark.tsNs > toNs) break;
    if ((mark.endNs ?? mark.tsNs) < fromNs) continue;
    if (mark.feed !== undefined && feed !== undefined && mark.feed !== feed) continue;
    out.push(mark);
  }
  return out;
}
