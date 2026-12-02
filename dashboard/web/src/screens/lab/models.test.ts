import { describe, expect, it } from "vitest";
import { DEFAULT_MODEL, modelOfPreset, modelsOf, type ServerMeta } from "../../core/api";
import { translate } from "../../i18n";
import { modelName, presetChip } from "./models";

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("es", key, params);

describe("the models of the server in the Laboratorio", () => {
  it("takes a server before draft 7 for one with the reference model alone", () => {
    const meta: ServerMeta = { presets: [{ id: "sintetico" }, { id: "referencia-26sep" }] };
    expect(modelsOf(meta)).toEqual([{ id: DEFAULT_MODEL, presets: ["sintetico", "referencia-26sep"] }]);
    expect(modelOfPreset(meta.presets[0])).toBe(DEFAULT_MODEL);
  });

  it("names the models and keeps the chip of the reference model", () => {
    const meta: ServerMeta = {
      presets: [{ id: "sintetico", model: "c99h1" }, { id: "v11-sintetico", model: "v11" }, { id: "otro", model: "x" }],
      models: [
        { id: "c99h1", label: "C99H1", presets: ["sintetico"] },
        { id: "v11", label: "MarketLab 1.1", experimental: true, presets: ["v11-sintetico"] },
        { id: "x", label: "Hybrid", experimental: true, presets: ["otro"] },
      ],
    };
    expect(modelsOf(meta).map((model) => model.id)).toEqual(["c99h1", "v11", "x"]);
    expect(modelOfPreset(meta.presets[1])).toBe("v11");
    expect(modelName("v11", meta, t)).toBe("MarketLab 1.1 · experimental");
    expect(modelName("x", meta, t)).toBe("Hybrid · experimental");
    expect(presetChip(undefined, 0, meta, t)).toBe("v1.0");
    expect(presetChip("c99h1", 2, meta, t)).toBe("v1.0 con cambios");
    expect(presetChip("v11", 0, meta, t)).toBe("v1.1 experimental");
    expect(presetChip("v11", 1, meta, t)).toBe("v1.1 experimental con cambios");
    expect(presetChip("x", 0, meta, t)).toBe("Hybrid · experimental");
    expect(presetChip("x", 1, meta, t)).toBe("Hybrid · experimental con cambios");
  });
});
