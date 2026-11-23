import { describe, expect, it } from "vitest";
import { formattersFor, translate, type MessageKey } from "../../i18n";
import { refusalOf, refusalText } from "./refusals";

const t = (key: MessageKey, params?: Record<string, string | number>) => translate("es", key, params);
const fmt = formattersFor("es");
const units = { lotSize: 1e-5, base: "BTC" };
const text = (ack: Parameters<typeof refusalOf>[0], context?: Parameters<typeof refusalOf>[1]) => refusalText(refusalOf(ack, context), t, fmt, units);

describe("refusals of the session", () => {
  it("are translated by their code, in the units of the page", () => {
    expect(text({ t: "ack", id: 1, ok: false, reason: "qty", code: "out_of_range", data: { field: "qty", min: 1000, max: 5_000_000 } })).toBe("tamaño fuera del rango 0,01 BTC–50 BTC.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "late", code: "too_late", data: { earliest_ns: 133e9 } })).toBe("No llega a tiempo: el primer instante posible es 00:02:13.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "x", code: "invalid_overrides", data: { errors: [{ param: "population.mm", message: "m" }] } })).toBe("Valores no válidos: population.mm.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "x", code: "busy" })).toMatch(/reconstrucción en marcha/);
  });

  it("say that a shock already built cannot be withdrawn, and show the server's text for an unknown code", () => {
    expect(text({ t: "ack", id: 1, ok: false, reason: "built", code: "not_scheduled" }, "unschedule_perp_shock")).toBe("Un choque ya construido en el mundo no se retira.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "something new", code: "brand_new" })).toBe("something new");
    expect(text({ t: "ack", id: 1, ok: false, reason: "plain" })).toBe("plain");
  });
});
