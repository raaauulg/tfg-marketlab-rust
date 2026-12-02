import { describe, expect, it } from "vitest";
import { formattersFor, translate, type MessageKey } from "../../i18n";
import { outcomeOf } from "./labState";
import { noAnswerOf, noAnswerText, refusalOf, refusalText } from "./refusals";

const t = (key: MessageKey, params?: Record<string, string | number>) => translate("es", key, params);
const fmt = formattersFor("es");
const units = { lotSize: 1e-5, base: "BTC", tickSize: 0.01 };
const text = (ack: Parameters<typeof refusalOf>[0], context?: Parameters<typeof refusalOf>[1]) => refusalText(refusalOf(ack, context), t, fmt, units);

describe("refusals of the session", () => {
  it("are translated by their code, in the units of the page", () => {
    expect(text({ t: "ack", id: 1, ok: false, reason: "qty", code: "out_of_range", data: { field: "qty", min: 1000, max: 5_000_000 } })).toBe("tamaño fuera del rango 0,01 BTC–50 BTC.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "late", code: "too_late", data: { earliest_ns: 133e9 } })).toBe("No llega a tiempo: el primer instante posible es 00:02:13.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "x", code: "invalid_overrides", data: { errors: [{ param: "mm.gain_fast", message: "m" }, { param: "brand.new", message: "m" }] } })).toBe("Valores no válidos: ganancia rápida, brand.new.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "x", code: "busy" })).toMatch(/reconstrucción en marcha/);
    expect(text({ t: "ack", id: 1, ok: false, reason: "x", code: "would_cross", data: { field: "limit_price", touch: 8_488_550 } })).toBe(
      "Cruzaría el libro al aplicarse (el mejor precio contrario estaba en 84\u202f885,50): una límite pasiva no toma liquidez.",
    );
    expect(text({ t: "ack", id: 1, ok: false, reason: "x", code: "overlap", data: { field: "at_ns", other: { at_ns: 300e9, until_ns: 310e9, groups: ["mm", "mmq"] } } })).toBe(
      "Se solapa con otra retirada de mm, mmq (00:05:00–00:05:10): dos retiradas de un mismo grupo no pueden pisarse.",
    );
  });

  it("say that a shock already built cannot be withdrawn, and show the server's text for an unknown code", () => {
    expect(text({ t: "ack", id: 1, ok: false, reason: "built", code: "not_scheduled" }, "unschedule_perp_shock")).toBe("Un choque ya construido en el mundo no se retira.");
    expect(text({ t: "ack", id: 1, ok: false, reason: "something new", code: "brand_new" })).toBe("something new");
    expect(text({ t: "ack", id: 1, ok: false, reason: "plain" })).toBe("plain");
  });

  it("say when a held action was refused at its instant", () => {
    const refusal = { ...refusalOf({ t: "ack", id: 0, ok: false, reason: "x", code: "would_cross", data: { field: "limit_price", touch: 8_488_550 } }), context: "held" as const, atNs: 250e9 };
    expect(refusalText(refusal, t, fmt, units)).toBe("Al llegar su instante (00:04:10): Cruzaría el libro al aplicarse (el mejor precio contrario estaba en 84\u202f885,50): una límite pasiva no toma liquidez.");
  });

  it("tell a missing answer from a refusal", () => {
    expect(noAnswerOf({ t: "ack", id: 1, ok: false, reason: "timeout" })).toBe("timeout");
    expect(noAnswerOf({ t: "ack", id: 1, ok: false, reason: "disconnected" })).toBe("lost");
    expect(noAnswerOf({ t: "ack", id: 1, ok: false, reason: "not connected" })).toBe("offline");
    // The server's refusals carry a code, whatever their text.
    expect(noAnswerOf({ t: "ack", id: 1, ok: false, reason: "timeout", code: "bad_request" })).toBeNull();
    expect(noAnswerOf({ t: "ack", id: 1, ok: true })).toBeNull();
    expect(noAnswerText("timeout", t)).not.toMatch(/rechazad/i);
    expect(noAnswerText("offline", t)).toMatch(/No se ha enviado/);
    // What the page keeps of each answer: a rebuild that timed out is not taken as refused.
    expect(outcomeOf({ t: "ack", id: 1, ok: false, reason: "timeout" })).toEqual({ state: "unanswered", why: "timeout" });
    expect(outcomeOf({ t: "ack", id: 1, ok: false, reason: "busy", code: "busy" })).toMatchObject({ state: "refused", refusal: { code: "busy" } });
    expect(outcomeOf({ t: "ack", id: 1, ok: true }, "orden")).toEqual({ state: "sent", text: "orden" });
  });
});
