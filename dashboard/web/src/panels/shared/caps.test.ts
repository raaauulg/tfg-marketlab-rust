import { describe, expect, it } from "vitest";
import type { FeedDescription } from "../../core/protocol";
import { badgeOf, missingCaps } from "./caps";

const feed = (id: number, source: "sim" | "real", caps: Partial<FeedDescription["caps"]> = {}): FeedDescription => ({
  feed: id,
  label: `feed ${id}`,
  source,
  symbol: "BTCUSDT",
  tick_size: 0.01,
  lot_size: 1e-5,
  price_base: 0,
  caps: { interactive: false, groups: false, order_counts: false, l3: false, accounts: false, reference: false, hashes: false, ...caps },
  groups: [],
  window: { label: "w" },
});

describe("panel capabilities", () => {
  it("lists what the feed does not offer", () => {
    const real = feed(0, "real", { reference: true });
    expect(missingCaps(real, undefined)).toEqual([]);
    expect(missingCaps(real, ["reference"])).toEqual([]);
    expect(missingCaps(real, ["groups", "reference", "accounts"])).toEqual(["groups", "accounts"]);
    expect(missingCaps({ ...real, caps: undefined as unknown as FeedDescription["caps"] }, ["groups"])).toEqual(["groups"]);
  });

  it("names the feed on the badge", () => {
    const a = feed(0, "sim");
    const b = feed(1, "sim");
    const real = feed(2, "real");
    expect(badgeOf(a, [a])).toBe("sim");
    expect(badgeOf(a, [a, real])).toBe("sim");
    expect(badgeOf(real, [a, real])).toBe("real");
    expect(badgeOf(a, [a, b])).toBe("a");
    expect(badgeOf(b, [a, b])).toBe("b");
  });
});
