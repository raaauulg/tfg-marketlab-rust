import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, ApiResult, CreateSessionRequest, ServerMeta } from "../../core/api";
import type { HelloMessage } from "../../core/protocol";
import REAL_META from "../../../../protocol/fixtures/meta.json";
import { useApp } from "../../app/appState";
import { LAST_OPEN_DAY, requestOf, requestProblem, sessionWindows, useLab, windowDay } from "./labState";

const opened: string[] = [];
vi.mock("../../app/sources", () => ({
  createSource: async (choice: { sessionId: string }) => {
    opened.push(choice.sessionId);
    return { kind: "live", close() {} };
  },
  rememberChoice: () => undefined,
}));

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

/** A server of one live session (`max_live` 1) whose answers the test chooses, and what it was asked, in order. */
function fakeServer(answers: { validate?: ApiResult<unknown>; create?: ApiResult<unknown>[]; remove?: ApiResult<unknown>; live?: number }) {
  const calls: string[] = [];
  const created: CreateSessionRequest[] = [];
  const creates = [...(answers.create ?? [{ ok: true, data: { id: "s-new" } }])];
  const api = {
    validate: async () => {
      calls.push("validate");
      return answers.validate ?? { ok: true, data: { ok: true, errors: [], outside: [] } };
    },
    listSessions: async () => {
      calls.push("list");
      return { ok: true, data: Array.from({ length: answers.live ?? 1 }, (_, i) => ({ id: `s${i}`, state: "running" })) };
    },
    deleteSession: async () => {
      calls.push("delete");
      return answers.remove ?? { ok: true, data: null };
    },
    createSession: async (request: CreateSessionRequest) => {
      calls.push("create");
      created.push(request);
      return creates.shift() ?? { ok: true, data: { id: "s-new" } };
    },
  } as unknown as ApiClient;
  return { api, calls, created };
}

const meta = { ...(REAL_META as unknown as ServerMeta), limits: { ...((REAL_META as unknown as ServerMeta).limits ?? {}), max_live: 1 } } as ServerMeta;
const synthetic = meta.presets.find((preset) => preset.id === "sintetico");
const hello = {
  t: "hello",
  session: {
    id: "s-old",
    name: "old",
    kind: "live",
    quantum_ns: 1e8,
    horizon_ns: 3600e9,
    warmup_ns: 0,
    spec: { preset: "sintetico", window: "synthetic", seed: 3, seats: [{}], overrides: { "population.zi": 170, label: "x" }, probes: true, actions: [] },
    feeds: [],
  },
} as unknown as HelloMessage;

describe("a new session in place of the current one", () => {
  beforeEach(() => {
    opened.length = 0;
    // What the page puts on view is the app's business: here it is only noted.
    useApp.setState({ hello, kind: "live", session: { source: { kind: "live" } }, start: () => null } as never);
  });

  it("knows the request that opens the current session again, and the horizons a window admits", () => {
    expect(requestOf(hello.session)).toEqual({ preset: "sintetico", seed: 3, duration_s: 3600, overrides: { "population.zi": 170 }, probes: true, seats: 1 });
    expect(synthetic?.max_duration_s).toBe(3600);
    expect(requestProblem({ preset: "sintetico", duration_s: 7200 }, meta)).toMatch(/at most 3600 s/);
    expect(requestProblem({ preset: "sintetico", duration_s: 1800 }, meta)).toBeNull();
    expect(requestProblem({ preset: "nada", duration_s: 60 }, meta)).toMatch(/unknown preset/);
  });

  it("closes nothing for a horizon longer than the window's", async () => {
    const server = fakeServer({});
    useLab.setState({ api: server.api, meta });
    await useLab.getState().startSession({ preset: "sintetico", duration_s: 7200 }, true);
    expect(server.calls).toEqual([]);
    expect(useLab.getState().newSession).toMatchObject({ state: "failed" });
  });

  it("closes nothing when the server does not answer the check of the values", async () => {
    const server = fakeServer({ validate: { ok: false, error: "network" } });
    useLab.setState({ api: server.api, meta });
    await useLab.getState().startSession({ preset: "sintetico", duration_s: 1800 }, true);
    expect(server.calls).toEqual(["validate"]);
    expect(useLab.getState().newSession).toEqual({ state: "failed", reason: "network" });
  });

  it("creates nothing when the current one could not be closed", async () => {
    const server = fakeServer({ remove: { ok: false, error: "busy", status: 500 } });
    useLab.setState({ api: server.api, meta });
    await useLab.getState().startSession({ preset: "sintetico", duration_s: 1800 }, true);
    expect(server.calls).toEqual(["validate", "list", "delete"]);
    expect(useLab.getState().newSession).toEqual({ state: "failed", reason: "busy" });
  });

  it("creates first and closes after when the server has room for one more", async () => {
    const server = fakeServer({ live: 0 });
    useLab.setState({ api: server.api, meta });
    await useLab.getState().startSession({ preset: "sintetico", duration_s: 1800 }, true);
    expect(server.calls).toEqual(["validate", "list", "create", "delete"]);
    expect(opened).toEqual(["s-new"]);
  });

  it("says the current one was closed when the new one fails after it, and opens the previous one again", async () => {
    const server = fakeServer({ create: [{ ok: false, error: "no room", status: 500 }, { ok: true, data: { id: "s-again" } }] });
    useLab.setState({ api: server.api, meta });
    await useLab.getState().startSession({ preset: "sintetico", duration_s: 1800 }, true);
    expect(server.calls).toEqual(["validate", "list", "delete", "create"]);
    const lost = useLab.getState().newSession;
    expect(lost).toMatchObject({ state: "lost", reason: "no room", previous: requestOf(hello.session) });
    await useLab.getState().reopenPrevious();
    expect(server.created.at(-1)).toEqual(requestOf(hello.session));
    expect(opened).toEqual(["s-again"]);
    expect(useLab.getState().newSession).toEqual({ state: "idle" });
  });
});
