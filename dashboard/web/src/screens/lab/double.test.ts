import { afterEach, describe, expect, it } from "vitest";
import { paramsOf } from "../../core/api";
import { decodeMessage, GROUP_OWN_DESK, type EventMessage, type FrameMessage, type HelloMessage, type ServerMessage } from "../../core/protocol";
import type { FeedSink } from "../../core/sources";
import { doubleApi, LabDoubleSource, thinningOf, validateOverrides } from "./double";

function sinkOf(messages: ServerMessage[]): FeedSink {
  return {
    pending: 0,
    message: (bytes) => messages.push(decodeMessage(bytes)),
    status: () => undefined,
    discontinuity: () => undefined,
  };
}

const opened: LabDoubleSource[] = [];
afterEach(() => {
  for (const source of opened.splice(0)) source.close();
});

function open(options: ConstructorParameters<typeof LabDoubleSource>[0]): { source: LabDoubleSource; messages: ServerMessage[] } {
  const messages: ServerMessage[] = [];
  const source = new LabDoubleSource(options);
  opened.push(source);
  source.open(sinkOf(messages));
  source.pause();
  return { source, messages };
}

const hellos = (messages: ServerMessage[]) => messages.filter((m): m is HelloMessage => m.t === "hello");
const frames = (messages: ServerMessage[]) => messages.filter((m): m is FrameMessage => m.t === "f");
const actions = (messages: ServerMessage[]) => messages.filter((m): m is EventMessage => m.t === "ev" && m.kind === "action");

describe("the Laboratorio's double", () => {
  it("validates overrides as the server does", () => {
    expect(validateOverrides({ "zi.p_cancel": 0.3 })).toEqual({ ok: true, errors: [], outside: [] });
    expect(validateOverrides({ "population.zi": 200 })).toEqual({ ok: true, errors: [], outside: ["population.zi"] });
    const refused = validateOverrides({ "population.mm": 40, "population.arb": 2, "population.qj": 80.5 });
    expect(refused.ok).toBe(false);
    expect(refused.errors.map((error) => error.param)).toEqual(["population.mm", "population.arb", "population.qj"]);
    expect(thinningOf({})).toBe(0);
    expect(thinningOf({ "population.mm": 10 })).toBeGreaterThan(0);
  });

  it("answers /api/meta and /api/validate", async () => {
    const api = doubleApi();
    const meta = await api.meta();
    expect(meta.ok).toBe(true);
    if (!meta.ok) return;
    // A preset of its own, listed first, with the catalog of a server preset and its own seed and window.
    expect(meta.data.server).toBe("marketlab-dash (double)");
    expect(meta.data.presets[0]).toMatchObject({ id: "doble", window: "double", seed: 7 });
    const specs = paramsOf(meta.data, "doble");
    expect(specs.length).toBe(32);
    expect(specs.find((spec) => spec.id === "population.arb")?.fixed).toBe(true);
    expect(specs.find((spec) => spec.id === "seed")?.default).toBe(7);
    const answer = await api.validate({ "latency.perp_high": 300 }, "doble");
    expect(answer.ok && answer.data.outside).toEqual(["latency.perp_high"]);
  });

  it("fills an own order against the book and reports the seat", async () => {
    const { source, messages } = open({ prefillSeconds: 20, seats: 1 });
    expect(hellos(messages)[0].session.spec.seats.length).toBe(1);
    const ack = source.inject({ kind: "large_order", seat: 0, side: -1, qty: 200_000 });
    source.step(15);
    expect((await ack).ok).toBe(true);
    const own = frames(messages).flatMap((frame) => Array.from(frame.tr?.tg ?? [])).filter((group) => group === GROUP_OWN_DESK);
    expect(own.length).toBeGreaterThan(0);
    const seats = frames(messages).flatMap((frame) => frame.slow?.seats ?? []);
    expect(seats.at(-1)?.pos).toBe(-200_000);
    const record = actions(messages).at(-1)!;
    expect(record.ok).toBe(true);
    expect((record.action as { cid?: string }).cid).toMatch(/^desk-0-/);
  });

  it("keeps a passive limit passive: refused if it would cross, resting otherwise", async () => {
    const { source, messages } = open({ prefillSeconds: 20, seats: 1 });
    const crossing = source.inject({ kind: "large_order", seat: 0, side: 1, qty: 100_000, limit_price: 9_000_000, post_only: true });
    source.step(2);
    const refused = await crossing;
    expect(refused).toMatchObject({ ok: false, code: "would_cross", data: { field: "limit_price" } });
    expect((refused.data as { touch: number }).touch).toBeLessThan(9_000_000);
    const resting = source.inject({ kind: "large_order", seat: 0, side: 1, qty: 100_000, limit_price: 8_000_000, post_only: true });
    source.step(2);
    expect((await resting).ok).toBe(true);
    const seats = frames(messages).flatMap((frame) => frame.slow?.seats ?? []);
    source.step(15);
    const later = frames(messages).flatMap((frame) => frame.slow?.seats ?? []);
    expect([...seats, ...later].at(-1)?.pos).toBe(0);
    expect((await source.inject({ kind: "large_order", seat: 0, side: 1, qty: 100_000, post_only: true })).code).toBe("bad_request");
  });

  it("refuses a shock it cannot reach in time, with the earliest instant", async () => {
    const { source, messages } = open({ prefillSeconds: 20 });
    const ack = await source.inject({ kind: "perp_shock", bp: -5, at_ns: 21e9 });
    expect(ack.ok).toBe(false);
    expect(ack.reason).toMatch(/earliest instant/);
    expect(actions(messages).at(-1)?.ok).toBe(false);
    expect((await source.inject({ kind: "perp_shock", bp: 500 })).ok).toBe(false);
  });

  it("holds an order and a withdrawal for their instant, and withdraws what is held", async () => {
    const { source, messages } = open({ prefillSeconds: 20, seats: 1 });
    const order = await source.inject({ kind: "large_order", seat: 0, side: 1, qty: 1000, at_ns: 22e9 });
    expect(order.ok).toBe(true);
    // Accepted at once, as the server does, with its instant; the action event comes when it is applied.
    expect(order.data).toEqual({ scheduled: true, at_ns: 22e9 });
    const withdrawal = await source.inject({ kind: "liquidity_withdrawal", groups: ["mm"], fraction: 0.5, duration_ns: 10e9, at_ns: 23e9 });
    expect(withdrawal.ok).toBe(true);
    expect(actions(messages).filter((m) => m.ok)).toHaveLength(0);
    expect((await source.command("unschedule", { at_ns: 23e9, kind: "liquidity_withdrawal" })).ok).toBe(true);
    const again = await source.command("unschedule", { at_ns: 23e9, kind: "liquidity_withdrawal" });
    expect(again.code).toBe("not_scheduled");
    source.step(40);
    const applied = actions(messages).filter((m) => m.ok);
    expect(applied).toHaveLength(1);
    const record = applied[0].action as { boundary_ns: number; action: { kind: string } };
    expect(record.action.kind).toBe("large_order");
    expect(record.boundary_ns).toBeGreaterThanOrEqual(22e9);
  });

  it("refuses with stable codes, and will not withdraw a shock already built", async () => {
    const { source } = open({ prefillSeconds: 20, scenario: "shock" });
    const range = await source.inject({ kind: "liquidity_withdrawal", groups: ["mm"], fraction: 2, duration_ns: 10e9 });
    expect(range.code).toBe("out_of_range");
    expect(range.data).toMatchObject({ field: "fraction" });
    const shock = (source.hello().session.spec.actions as Array<{ at_ns: number; action: { kind: string } }>).find((record) => record.action.kind === "perp_shock")!;
    const refused = await source.command("unschedule", { at_ns: shock.at_ns, kind: "perp_shock" });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/cannot be withdrawn/);
    expect(refused).toMatchObject({ code: "not_scheduled", data: { built: true } });
  });

  it("refuses a respec with an invalid value and keeps a twin on fork", async () => {
    const { source, messages } = open({ prefillSeconds: 20 });
    const refused = await source.command("respec", { overrides: { "population.mm": 99 }, twin: true });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/population\.mm/);
    expect((await source.fork(true)).ok).toBe(true);
    expect(hellos(messages).at(-1)!.session.feeds.map((feed) => feed.feed)).toEqual([0, 1]);
    source.step(3);
    const twin = frames(messages).filter((frame) => frame.feed === 1);
    expect(twin[0].book?.key).toBe(true);
    expect(twin.at(-1)!.q0 + twin.at(-1)!.n).toBe(frames(messages).filter((frame) => frame.feed === 0).at(-1)!.q0 + 1);
  });
});
