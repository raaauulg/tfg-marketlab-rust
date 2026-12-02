// The label of a comparison session in the language of the page, from its window, span and seed (the name the
// server gives it has no words, protocol §6.2).

import { describe, expect, it } from "vitest";
import type { HelloMessage } from "../../core/protocol";
import { translate } from "../../i18n";
import { compareSessionLabel } from "./present";

const hello = {
  t: "hello",
  session: {
    name: "2026-09-21 12:00 UTC · 600–1500 s · 103",
    spec: { preset: "ventana-20260921T12Z", window: "20260921T12Z", seed: 103, seats: [], overrides: {}, actions: [] },
    compare: { from_ns: 600e9, to_ns: 1500e9, grid_ns: 5e9 },
    feeds: [],
  },
} as unknown as HelloMessage;

describe("the label of a comparison session", () => {
  it("is composed in each language, without the words of the server", () => {
    expect(compareSessionLabel(hello, (key, params) => translate("es", key, params))).toBe("21-sep 12Z · real frente a simulado · 00:10:00–00:25:00 · semilla 103");
    expect(compareSessionLabel(hello, (key, params) => translate("en", key, params))).toBe("21 Sep 12Z · real vs simulated · 00:10:00–00:25:00 · seed 103");
  });

  it("is null for a session that is not a comparison", () => {
    const live = { t: "hello", session: { name: "x", spec: { window: "20260921T12Z", seed: 1 }, feeds: [] } } as unknown as HelloMessage;
    expect(compareSessionLabel(live, (key, params) => translate("es", key, params))).toBeNull();
    expect(compareSessionLabel(null, (key, params) => translate("es", key, params))).toBeNull();
  });
});
