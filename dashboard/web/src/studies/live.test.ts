import { describe, expect, it } from "vitest";
import { useAlertLog, useAlertRules } from "../alerts/store";
import type { AlertRule } from "../alerts/types";
import { useMarks } from "../core/marks";
import { SyntheticMarket } from "../core/sources/syntheticMarket";
import { FeedStore } from "../core/store";
import { applicationSinks, attachLive, detachLive, useLive } from "./live";

function store(seed: number) {
  const market = new SyntheticMarket({ seed });
  const hello = market.hello();
  return { market, store: new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false, agents: false }) };
}

describe("live studies", () => {
  it("runs the alert rules of the application on the store and records their firings", () => {
    // A rule that fires at once: the spread of the synthetic market is one tick, so |imb1| ≥ 0 always holds.
    const always: AlertRule = {
      id: "test-always",
      name: "always",
      mode: "all",
      conditions: [{ study: "book-imbalance", output: "imb1", abs: true, op: "gt", threshold: { kind: "absolute", value: -1 } }],
      sustainS: 0,
      cooldownS: 0,
      severity: "critical",
      actions: { notify: true, mark: true, pause: false },
      enabled: true,
      builtin: false,
      published: false,
    };
    useAlertRules.getState().setAll([...useAlertRules.getState().rules, always]);
    const { market, store: feedStore } = store(4);
    const live = attachLive(feedStore, applicationSinks());
    expect(useLive.getState().live).toBe(live);
    expect(live.engine.runs.length).toBeGreaterThan(3);
    for (let i = 0; i < 100; i++) feedStore.applyFrame(market.nextFrame(1), 0);
    expect(live.engine.quanta).toBe(100);
    const firings = useAlertLog.getState().firings.filter((f) => f.ruleId === "test-always");
    expect(firings.length).toBe(1);
    expect(useAlertLog.getState().unread).toBeGreaterThanOrEqual(1);
    expect(useMarks.getState().marks.some((mark) => mark.kind === "alert" && mark.severity === "critical")).toBe(true);

    // Removing the rule releases it at once.
    useAlertRules.getState().remove("test-always");
    expect(live.alerts.status("test-always")).toBeUndefined();

    // A new store replaces everything and clears the alert marks of the old one.
    const next = store(5);
    const other = attachLive(next.store, applicationSinks());
    expect(other).not.toBe(live);
    expect(useMarks.getState().marks.some((mark) => mark.kind === "alert")).toBe(false);
    for (let i = 0; i < 5; i++) feedStore.applyFrame(market.nextFrame(1), 0);
    expect(live.engine.quanta).toBe(100);
    detachLive();
    expect(useLive.getState().live).toBeNull();
  });
});
