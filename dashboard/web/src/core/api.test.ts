import { describe, expect, it } from "vitest";
import { ApiClient, compareDefaultsOf, compareWindowsOf, DEFAULT_INJECT_LIMITS, injectLimitsOf, paramsOf, seedsOf, type FetchFn, type ServerMeta } from "./api";

function server(routes: Record<string, (init?: RequestInit) => Response>): { fetch: FetchFn; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (input, init) => {
      const key = `${init?.method ?? "GET"} ${input}`;
      calls.push(key);
      const route = routes[key];
      return route ? route(init) : new Response(JSON.stringify({ error: "no such route" }), { status: 404 });
    },
  };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe("ApiClient", () => {
  it("reads the meta, the sessions and the recordings", async () => {
    const { fetch } = server({
      "GET http://h/api/meta": () => json({ version: "0.1.0", presets: [{ id: "sintetico" }] }),
      "GET http://h/api/sessions": () => json({ sessions: [{ id: "s1" }] }),
      "GET http://h/api/recordings": () => json([{ name: "a.mlrec", bytes: 10 }]),
    });
    const client = new ApiClient({ baseUrl: "http://h/", fetch });
    const meta = await client.meta();
    expect(meta.ok && meta.data.presets[0].id).toBe("sintetico");
    const sessions = await client.listSessions();
    expect(sessions.ok && sessions.data.map((session) => session.id)).toEqual(["s1"]);
    const recordings = await client.listRecordings();
    expect(recordings.ok && recordings.data[0].name).toBe("a.mlrec");
    expect(client.recordingUrl("a b.mlrec")).toBe("http://h/api/recordings/a%20b.mlrec");
    expect(await client.available()).toBe(true);
  });

  it("sends JSON bodies", async () => {
    let body: unknown = null;
    const saves: unknown[] = [];
    const { fetch, calls } = server({
      "POST /api/sessions": (init) => {
        body = JSON.parse(String(init?.body));
        return json({ id: "s2" }, 201);
      },
      "DELETE /api/sessions/s2": () => new Response(null, { status: 204 }),
      "POST /api/sessions/s2/save": (init) => {
        saves.push(JSON.parse(String(init?.body)));
        return json({ name: "s2.mlrec", bytes: 10, url: "/api/recordings/s2.mlrec" });
      },
    });
    const client = new ApiClient({ fetch });
    const created = await client.createSession({ preset: "sintetico", speed: 1 });
    expect(created.ok && created.data.id).toBe("s2");
    expect(body).toEqual({ preset: "sintetico", speed: 1 });
    expect((await client.deleteSession("s2")).ok).toBe(true);
    const saved = await client.saveSession("s2");
    expect(saved.ok && saved.data.url).toBe("/api/recordings/s2.mlrec");
    expect((await client.saveSession("s2", "mine.mlrec", true)).ok).toBe(true);
    // The server refuses unknown fields: an unnamed save sends an empty object.
    expect(saves).toEqual([{}, { name: "mine.mlrec", overwrite: true }]);
    expect(calls).toEqual(["POST /api/sessions", "DELETE /api/sessions/s2", "POST /api/sessions/s2/save", "POST /api/sessions/s2/save"]);
  });

  it("never throws: no server, an error status, an answer that is not JSON", async () => {
    const down = new ApiClient({ fetch: () => Promise.reject(new TypeError("Failed to fetch")) });
    const meta = await down.meta();
    expect(meta.ok).toBe(false);
    expect(!meta.ok && meta.error).toMatch(/no server/);
    expect(await down.available()).toBe(false);

    const { fetch } = server({
      "GET /api/meta": () => new Response("<html>", { status: 200 }),
      "POST /api/validate": () => json({ error: "unknown preset" }, 400),
    });
    const odd = new ApiClient({ fetch });
    const notJson = await odd.meta();
    expect(!notJson.ok && notJson.error).toMatch(/not JSON/);
    const invalid = await odd.validate({ x: 1 });
    expect(invalid).toEqual({ ok: false, status: 400, error: "unknown preset" });
    const missing = await odd.listSessions();
    expect(!missing.ok && missing.status).toBe(404);
  });

  it("gives up on a server that does not answer", async () => {
    const slow = new ApiClient({
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        }),
    });
    const result = await slow.meta();
    expect(!result.ok && result.error).toMatch(/no answer in 20 ms/);
  });

  it("validates overrides and reads the answer of §5", async () => {
    let body: unknown = null;
    const { fetch } = server({
      "POST /api/validate": (init) => {
        body = JSON.parse(String(init?.body));
        return json({ ok: false, errors: [{ param: "population.zi", message: "must be > 0" }, { message: "general" }], outside: ["population.mm", 3] });
      },
    });
    const client = new ApiClient({ fetch });
    const result = await client.validate({ "population.zi": 0 }, "c99h1");
    expect(body).toEqual({ preset: "c99h1", overrides: { "population.zi": 0 } });
    expect(result).toEqual({
      ok: true,
      data: { ok: false, errors: [{ param: "population.zi", message: "must be > 0" }, { message: "general" }], outside: ["population.mm"] },
    });
  });
});

describe("the Laboratorio in /api/meta", () => {
  const zi = { id: "population.zi", group: "population", kind: "int", unit: "agents", default: 150, ui: [50, 300], calibrated: [100, 200], step: 1 };
  const arb = { id: "population.arb", group: "population", default: 1, ui: [1, 1], fixed: true, note: "the code requires 1" };

  it("reads the controls as one list, per preset or inside the presets", () => {
    const flat = { presets: [], params: [zi, arb, { id: "broken" }] } as unknown as ServerMeta;
    const list = paramsOf(flat, "c99h1");
    expect(list.map((spec) => spec.id)).toEqual(["population.zi", "population.arb"]);
    // A missing kind is guessed from the default; a missing group becomes "other".
    expect(list[1].kind).toBe("int");
    const byPreset = { presets: [], params: { sintetico: [zi], c99h1: [arb] } } as unknown as ServerMeta;
    expect(paramsOf(byPreset, "c99h1").map((spec) => spec.id)).toEqual(["population.arb"]);
    expect(paramsOf(byPreset, "unknown").map((spec) => spec.id)).toEqual(["population.zi"]);
    const inPresets = { presets: [{ id: "c99h1", params: [zi] }] } as unknown as ServerMeta;
    expect(paramsOf(inPresets, "c99h1")[0].calibrated).toEqual([100, 200]);
    expect(paramsOf(null)).toEqual([]);
  });

  it("completes the ranges of the injections with those of the plan", () => {
    expect(injectLimitsOf(null)).toEqual(DEFAULT_INJECT_LIMITS);
    const meta = { presets: [], limits: { inject: { perp_shock: { bp_abs: [2, 100] }, liquidity_withdrawal: { groups: ["mm"] } } } } as unknown as ServerMeta;
    const limits = injectLimitsOf(meta);
    expect(limits.perp_shock.bp_abs).toEqual([2, 100]);
    expect(limits.perp_shock.duration_ns).toEqual(DEFAULT_INJECT_LIMITS.perp_shock.duration_ns);
    expect(limits.liquidity_withdrawal.groups).toEqual(["mm"]);
  });

  it("sends overrides, probes and an action log with a new session", async () => {
    let body: unknown = null;
    const { fetch } = server({
      "POST /api/sessions": (init) => {
        body = JSON.parse(String(init?.body));
        return json({ id: "s3" }, 201);
      },
    });
    await new ApiClient({ fetch }).createSession({ preset: "c99h1", overrides: { "population.zi": 200 }, probes: true, actions: [{ boundary_ns: 0 }] });
    expect(body).toEqual({ preset: "c99h1", overrides: { "population.zi": 200 }, probes: true, actions: [{ boundary_ns: 0 }] });
  });
});

describe("comparison sessions (protocol §6)", () => {
  const meta = {
    presets: [
      { id: "sintetico", seed: 1, compare: { available: false, missing: "no real tape", from_s: 600, to_s: 1500, grid_s: 5, max_s: 21600 } },
      {
        id: "ventana-20260921T12Z",
        window: "20260921T12Z",
        seed: 103,
        seeds: [
          { seed: 103, role: "reference", note: "original seed" },
          { seed: 7502, role: "other", note: "campaign seed" },
          { role: "other" },
        ],
        compare: { available: true, missing: null, from_s: 600, to_s: 1500, grid_s: 5, max_s: 21600 },
      },
      { id: "ventana-x", available: false, missing: "inputs missing", compare: { available: true } },
      { id: "old" },
    ],
    compare: { from_s: 600, to_s: 1500, grid_s: 5, depth: { mode: "band", band_bp: 25 }, notes: ["a", 3] },
  } as unknown as ServerMeta;

  it("reads the windows, their seeds and the defaults of /api/meta", () => {
    const windows = compareWindowsOf(meta);
    expect(windows.map((window) => [window.id, window.compare.available, window.compare.missing])).toEqual([
      ["sintetico", false, "no real tape"],
      ["ventana-20260921T12Z", true, null],
      ["ventana-x", false, "inputs missing"],
    ]);
    expect(windows[2].compare).toMatchObject({ from_s: 600, to_s: 1500, grid_s: 5, max_s: 21600 });
    expect(seedsOf(windows[1])).toEqual([
      { seed: 103, role: "reference", note: "original seed" },
      { seed: 7502, role: "other", note: "campaign seed" },
    ]);
    expect(seedsOf(windows[0])).toEqual([{ seed: 1, role: "reference" }]);
    expect(compareDefaultsOf(meta)).toEqual({ from_s: 600, to_s: 1500, grid_s: 5, depth: { mode: "band", band_bp: 25 }, notes: ["a"] });
    expect(compareDefaultsOf(null)).toEqual({ from_s: 600, to_s: 1500, grid_s: 5 });
  });

  it("creates a comparison session with compare: true and a longer wait", async () => {
    let body: unknown = null;
    let aborted = false;
    const client = new ApiClient({
      timeoutMs: 5,
      fetch: async (_input, init) => {
        body = JSON.parse(String(init?.body));
        // Slower than the ordinary timeout of the client: the comparison waits longer.
        await new Promise((resolve) => setTimeout(resolve, 30));
        aborted = init?.signal?.aborted === true;
        return json({ id: "c1", compare: { from_ns: 600e9, to_ns: 1500e9, sim: { cached: false, end_ns: 0 }, real: { cached: true, end_ns: 1500e9 } } }, 201);
      },
    });
    const created = await client.createCompareSession({ preset: "ventana-20260921T12Z", from_s: 600, to_s: 1500, seed: 7502 });
    expect(body).toEqual({ preset: "ventana-20260921T12Z", from_s: 600, to_s: 1500, seed: 7502, compare: true });
    expect(aborted).toBe(false);
    expect(created.ok && created.data.compare?.real?.cached).toBe(true);
  });

  it("gives back the reason and the code of a refusal of the guard", async () => {
    const client = new ApiClient({ fetch: async () => json({ error: "window 20261108T00Z: sealed data", code: "sealed", data: { window: "20261108T00Z" } }, 400) });
    const refused = await client.createCompareSession({ preset: "ventana-20261108T00Z" });
    expect(refused).toEqual({ ok: false, status: 400, error: "window 20261108T00Z: sealed data", code: "sealed" });
    const plain = new ApiClient({ fetch: async () => json({ error: "no" }, 400) });
    expect(await plain.createCompareSession({ preset: "x" })).toEqual({ ok: false, status: 400, error: "no" });
  });
});
