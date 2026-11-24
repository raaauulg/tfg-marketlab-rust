import { describe, expect, it } from "vitest";
import type { ServerMeta } from "../core/api";
import type { EventMessage, HelloMessage } from "../core/protocol";
import { SyntheticMarket } from "../core/sources";
import { translate, type Lang } from "../i18n";
import { horizonUnitOf } from "../panels/lab-parameters/NewSession";
import { modelShort, modelTag, presetLabel, sessionModelOf, sessionName, windowText } from "./sessionModel";

const tr = (lang: Lang) => (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate(lang, key, params);
const es = tr("es");
const en = tr("en");

/** A `hello` of a server session: its preset, model, window label and name. */
function helloOf(session: { preset: string; model?: string; window: string; label: string; name: string; seed: number; experimental?: boolean }): HelloMessage {
  const hello = new SyntheticMarket({ seed: session.seed }).hello();
  const feeds = hello.session.feeds.map((feed) => ({ ...feed, window: { label: session.label } }));
  const spec = { ...hello.session.spec, preset: session.preset, window: session.window, seed: session.seed, ...(session.model ? { model: session.model } : {}) };
  return { ...hello, session: { ...hello.session, name: session.name, spec, feeds, ...(session.experimental ? { experimental: true } : {}) } };
}

const META: ServerMeta = {
  presets: [{ id: "sintetico", model: "c99h1" }, { id: "v11-sintetico", model: "v11" }],
  models: [
    { id: "c99h1", label: "C99H1", experimental: false, presets: ["sintetico"] },
    { id: "v11", label: "MarketLab 1.1", experimental: true, presets: ["v11-sintetico"] },
  ],
};

describe("the model of the session on screen", () => {
  const c99h1 = helloOf({ preset: "sintetico", model: "c99h1", window: "synthetic", label: "Synthetic perpetual", name: "Synthetic perpetual · seed 1", seed: 1 });
  const v11 = helloOf({ preset: "v11-sintetico", model: "v11", window: "synthetic", label: "Synthetic perpetual · 1.1", name: "Synthetic perpetual · 1.1 · seed 1", seed: 1 });

  it("keeps the words of version 1.0 for the reference model, with or without the server", () => {
    for (const meta of [META, null]) {
      const model = sessionModelOf(c99h1, null, meta);
      expect(model).toEqual({ id: "c99h1", reference: true, experimental: false });
      expect(modelShort(model.id, meta, es)).toBe("v1.0");
      expect(modelTag(model, meta, es)).toBe("v1.0");
    }
    // a recording of an earlier draft names no model: the reference
    const legacy = helloOf({ preset: "sintetico", window: "synthetic", label: "Synthetic perpetual", name: "x", seed: 1 });
    expect(sessionModelOf(legacy, null, null).reference).toBe(true);
  });

  it("names another model by itself and knows it is experimental from the session or from the server", () => {
    // the server's models
    expect(sessionModelOf(v11, null, META)).toEqual({ id: "v11", reference: false, experimental: true });
    // without the server: the hello (draft 7 after this fix) or the verify event says so
    expect(sessionModelOf({ ...v11, session: { ...v11.session, experimental: true } } as HelloMessage, null, null).experimental).toBe(true);
    const verify: EventMessage = { t: "ev", ts: 90e9, kind: "verify", match: true, model: "v11", experimental: true, reference: "v11-synthetic-90s-seed1" };
    expect(sessionModelOf(v11, verify, null).experimental).toBe(true);
    // nothing says it: absent is false, and it is still not the reference model
    expect(sessionModelOf(v11, null, null)).toEqual({ id: "v11", reference: false, experimental: false });
    const model = sessionModelOf(v11, null, META);
    expect(modelTag(model, META, es)).toBe("v1.1 experimental");
    expect(modelTag(model, META, en)).toBe("v1.1 experimental");
    expect(`${es("verify.model.match")}${es("verify.model.of", { model: modelTag(model, META, es) })}`).toBe("Idéntico a su referencia · v1.1 experimental");
    // a model the dictionary does not know: the server's label
    expect(modelShort("x", { presets: [], models: [{ id: "x", label: "Hybrid" }] }, es)).toBe("Hybrid");
    expect(modelShort("x", null, es)).toBe("x");
  });

  it("writes the Laboratorio's words with the name of the model", () => {
    expect(es("lab.params.resetAll", { model: "v1.0" })).toBe("Restablecer v1.0");
    expect(es("lab.params.none", { model: "v1.0" })).toBe("Sin cambios: la v1.0");
    expect(es("agents.desk.statusPure", { model: "v1.0" })).toBe("Sesión pura, idéntica a la v1.0");
    expect(en("lab.ab.a.base", { model: "v1.0" })).toBe("v1.0 unchanged");
    expect(es("lab.params.resetAll", { model: "v1.1" })).toBe("Restablecer v1.1");
    expect(es("lab.ab.a.base", { model: "v1.1" })).toBe("v1.1 sin cambios");
  });

  it("labels presets, windows and default names in the language of the page", () => {
    expect(presetLabel("sintetico", "Synthetic perpetual", es)).toBe("Perpetuo sintético");
    expect(presetLabel("sintetico", "Synthetic perpetual", en)).toBe("Synthetic perpetual");
    expect(presetLabel("v11-sintetico", "Synthetic perpetual · 1.1", es)).toBe("Perpetuo sintético · v1.1");
    expect(presetLabel("ventana-20260921T12Z", "2026-09-21 12:00 UTC", es)).toBe("2026-09-21 12:00 UTC");
    expect(windowText(v11, es)).toBe("Perpetuo sintético");
    expect(sessionName(c99h1, es)).toBe("Perpetuo sintético · semilla 1");
    expect(sessionName(c99h1, en)).toBe("Synthetic perpetual · seed 1");
    expect(sessionName(v11, es)).toBe("Perpetuo sintético · v1.1 · semilla 1");
    const real = helloOf({ preset: "referencia-26sep", window: "20260926T00Z", label: "2026-09-26 00:00 UTC", name: "2026-09-26 00:00 UTC · seed 101", seed: 101 });
    expect(sessionName(real, es)).toBe("2026-09-26 00:00 UTC · semilla 101");
    expect(windowText(real, es)).toBe("2026-09-26 00:00 UTC");
    // a name given by hand is the reader's own
    const named = helloOf({ preset: "sintetico", window: "synthetic", label: "Synthetic perpetual", name: "mi prueba", seed: 1 });
    expect(sessionName(named, es)).toBe("mi prueba");
  });

  it("writes the horizon of a new session in seconds when the window's is not a whole number of minutes", () => {
    expect(horizonUnitOf(3600)).toBe(60);
    expect(horizonUnitOf(600, 3600)).toBe(60);
    expect(horizonUnitOf(90)).toBe(1);
    expect(horizonUnitOf(3600, 90)).toBe(1);
    expect(horizonUnitOf(3600, Number.NaN)).toBe(60);
  });
});
