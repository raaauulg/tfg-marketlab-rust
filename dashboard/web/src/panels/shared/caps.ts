// What a panel needs from its feed (`caps` of the feed description) and how the feed is named on a badge.

import type { FeedCaps, FeedDescription } from "../../core/protocol";

export type CapName = keyof FeedCaps;

/** The capabilities a panel needs that the feed does not offer, in the order asked. */
export function missingCaps(feed: FeedDescription, requires: readonly CapName[] | undefined): CapName[] {
  if (!requires) return [];
  const caps = feed.caps as Partial<FeedCaps> | undefined;
  return requires.filter((name) => caps?.[name] !== true);
}

export type BadgeKind = "sim" | "real" | "a" | "b";

/**
 * The badge of a feed: a real tape is "real"; a simulated feed is "sim" when it is the only simulated feed of
 * the session, and "A" / "B" (in the order of the session description) when there are two worlds to compare.
 */
export function badgeOf(feed: FeedDescription, feeds: readonly FeedDescription[]): BadgeKind {
  if (feed.source === "real") return "real";
  const simulated = feeds.filter((other) => other.source !== "real");
  if (simulated.length < 2) return "sim";
  return simulated.findIndex((other) => other.feed === feed.feed) === 0 ? "a" : "b";
}
