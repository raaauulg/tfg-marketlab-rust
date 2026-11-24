import { describe, expect, it } from "vitest";
import type { ServerMeta } from "../../core/api";
import REAL_META from "../../../../protocol/fixtures/meta.json";
import { LAST_OPEN_DAY, sessionWindows, windowDay } from "./labState";

describe("windows of a new session", () => {
  it("reads the day of a window token", () => {
    expect(windowDay("20260921T12Z")).toBe("2026-09-21");
    expect(windowDay("synthetic")).toBeNull();
    expect(windowDay(undefined)).toBeNull();
  });

  it("offers the available windows with inputs up to the last open day, and none after it", () => {
    const meta = REAL_META as unknown as ServerMeta;
    const offered = sessionWindows(meta);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.map((preset) => preset.id)).toContain("referencia-26sep");
    for (const preset of offered) expect((windowDay(preset.window) ?? "") <= LAST_OPEN_DAY).toBe(true);
    const later = { ...meta, presets: [...meta.presets, { id: "ventana-20261108T00Z", window: "20261108T00Z", available: true }, { id: "off", window: "20261001T00Z", available: false }] };
    expect(sessionWindows(later).map((preset) => preset.id)).not.toContain("ventana-20261108T00Z");
    expect(sessionWindows(later).map((preset) => preset.id)).not.toContain("off");
  });
});
