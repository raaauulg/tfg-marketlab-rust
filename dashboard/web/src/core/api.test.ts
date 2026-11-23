import { describe, expect, it } from "vitest";
import { ApiClient, type FetchFn } from "./api";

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
});
