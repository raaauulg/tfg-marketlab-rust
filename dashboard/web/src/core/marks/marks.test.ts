import { beforeEach, describe, expect, it } from "vitest";
import { ALERT_MARK_LIMIT, useMarks } from "./index";

describe("marks", () => {
  beforeEach(() => useMarks.getState().clear());

  it("keep at most the limit of alert marks, the latest ones, and leave the other marks alone", () => {
    const { add } = useMarks.getState();
    add({ id: "warm", kind: "warmup", tsNs: 0, endNs: 600e9 });
    for (let i = 0; i < ALERT_MARK_LIMIT + 20; i++) add({ id: `a${i}`, kind: "alert", tsNs: (i + 1) * 1e9, severity: "warning" });
    const marks = useMarks.getState().marks;
    const alerts = marks.filter((mark) => mark.kind === "alert");
    expect(alerts).toHaveLength(ALERT_MARK_LIMIT);
    expect(alerts[0].id).toBe("a20");
    expect(marks.some((mark) => mark.id === "warm")).toBe(true);
  });
});
