import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canManageLibrary, canSimulate, staticSiteOf, useDeployment, type FetchText } from "../../app/deployment";
import { useApp } from "../../app/appState";
import { useUi } from "../../app/uiState";
import type { ApiClient, ApiResult, RecordingRow, ServerMeta } from "../../core/api";
import { useLibrary } from "./libraryState";

const opened: unknown[] = [];
vi.mock("../../app/sources", () => ({
  createSource: async (choice: unknown) => {
    opened.push(choice);
    return { kind: "recording", close() {} };
  },
  rememberChoice: () => undefined,
}));

const ok = <T>(data: T): ApiResult<T> => ({ ok: true, data });
const refused = (status: number, code?: string, data?: Record<string, unknown>): ApiResult<never> => ({ ok: false, status, error: `refused ${status}`, ...(code ? { code } : {}), ...(data ? { data } : {}) }) as ApiResult<never>;

const ROW = (name: string, extra: Partial<RecordingRow> = {}): RecordingRow => ({ name, url: `/api/recordings/${name}`, bytes: 1000, source: "sim", verification: { state: "unverified" }, ...extra }) as RecordingRow;

/** A server whose answers the test writes, and the calls it got, in order. */
function server(meta: ApiResult<ServerMeta>, answers: Partial<Record<keyof ApiClient, (...args: never[]) => Promise<ApiResult<unknown>>>> = {}) {
  const calls: string[] = [];
  const handler: ProxyHandler<object> = {
    get(_target, key: string) {
      if (key === "recordingUrl") return (name: string) => `/api/recordings/${name}`;
      return async (...args: unknown[]) => {
        calls.push(`${key}${args.length > 0 && typeof args[0] === "string" ? ` ${args[0]}` : ""}`);
        if (key === "meta") return meta;
        const answer = (answers as Record<string, (...a: unknown[]) => Promise<ApiResult<unknown>>>)[key];
        if (answer) return answer(...args);
        if (key === "listRecordings") return ok([]);
        if (key === "listSessions") return ok([]);
        return refused(500);
      };
    },
  };
  return { api: new Proxy({}, handler) as ApiClient, calls };
}

const noStatic: FetchText = async () => ({ ok: false, status: 404, text: async () => "" });
const META = { proto: 1, presets: [], limits: { max_live: 1 } } as unknown as ServerMeta;

function use(api: ApiClient, fetchText: FetchText = noStatic): void {
  useDeployment.getState().configure({ api, fetchText });
  useLibrary.getState().setApi(api);
  useLibrary.setState({ selection: null, notice: null, filter: "all", query: "", polling: [] });
}

describe("where the page runs", () => {
  it("is the server, offline by its meta or by the code offline, a static site, or nothing", async () => {
    use(server(ok(META)).api);
    expect(await useDeployment.getState().detect()).toBe("server");
    use(server(ok({ ...META, offline: true })).api);
    expect(await useDeployment.getState().detect()).toBe("offline");
    use(server(refused(403, "offline")).api);
    expect(await useDeployment.getState().detect()).toBe("offline");
    const site = JSON.stringify({ static: true, proto: 1, recordings: "recordings/index.json", count: 2 });
    use(server(refused(404)).api, async (url) => ({ ok: url === "static.json", status: 200, text: async () => site }));
    expect(await useDeployment.getState().detect()).toBe("static");
    expect(useDeployment.getState().site).toMatchObject({ recordings: "recordings/index.json", count: 2 });
    use(server(refused(404)).api);
    expect(await useDeployment.getState().detect()).toBe("none");
    // A refused request says the server is offline after the fact.
    use(server(ok(META)).api);
    await useDeployment.getState().detect();
    useDeployment.getState().markOffline();
    expect(useDeployment.getState().mode).toBe("offline");
  });

  it("asks once unless told to ask again", async () => {
    const { api, calls } = server(ok(META));
    use(api);
    await Promise.all([useDeployment.getState().detect(), useDeployment.getState().detect()]);
    expect(calls.filter((call) => call === "meta")).toHaveLength(1);
    await useDeployment.getState().detect(true);
    expect(calls.filter((call) => call === "meta")).toHaveLength(2);
  });

  it("simulates only on the full server; the library changes on the server, online or offline", () => {
    expect(["server", "offline", "static", "none", "unknown"].map((mode) => [canSimulate(mode as never), canManageLibrary(mode as never)])).toEqual([
      [true, true],
      [false, true],
      [false, false],
      [false, false],
      [false, false],
    ]);
    expect(staticSiteOf({ static: true })).toEqual({ static: true, recordings: "recordings/index.json" });
    expect(staticSiteOf({ static: false })).toBeNull();
    expect(staticSiteOf("static")).toBeNull();
  });
});

describe("the library", () => {
  beforeEach(() => {
    opened.length = 0;
    vi.useRealTimers();
    // The page is not here: putting a source on view is only noted.
    useApp.setState({ start: () => undefined } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("lists a static site from its index, with each url relative to the site, and plays one without ranges", async () => {
    const site = JSON.stringify({ static: true, recordings: "recordings/index.json" });
    const index = [ROW("a.mlrec", { url: "recordings/a.mlrec" }), ROW("b.mlrec", { url: "recordings/b.mlrec", source: "real" })];
    vi.stubGlobal("fetch", async (url: string) => ({ ok: url === "recordings/index.json", status: 200, json: async () => index }));
    const { api, calls } = server(refused(404));
    use(api, async () => ({ ok: true, status: 200, text: async () => site }));
    await useLibrary.getState().refresh();
    expect(useLibrary.getState().load).toBe("ok");
    expect(useLibrary.getState().rows.map((row) => row.url)).toEqual(["recordings/a.mlrec", "recordings/b.mlrec"]);
    expect(calls).toEqual(["meta"]);
    const { playRecording } = await import("./libraryState");
    await playRecording(useLibrary.getState().rows[0]);
    expect(opened.at(-1)).toMatchObject({ kind: "recording", url: "recordings/a.mlrec" });
    expect(useUi.getState().screen).toBe("mercado");
  });

  it("imports, and on «exists» offers to replace", async () => {
    let tries = 0;
    const { api } = server(ok(META), {
      importRecording: async () => (tries++ === 0 ? refused(409, "exists") : ok(ROW("x.mlrec"))),
    });
    use(api);
    const file = new File([new Uint8Array([1, 2, 3])], "x.mlrec");
    expect(await useLibrary.getState().importFile(file)).toBe(false);
    expect(useLibrary.getState().notice).toMatchObject({ kind: "exists", name: "x.mlrec" });
    expect(await useLibrary.getState().importFile(file, true)).toBe(true);
    expect(useLibrary.getState().notice).toMatchObject({ kind: "info", key: "import", name: "x.mlrec" });
    expect(useLibrary.getState().selection).toEqual({ kind: "recording", name: "x.mlrec" });
  });

  it("keeps the code and the data of a refusal (too_large with its limit)", async () => {
    const { api } = server(ok(META), { importRecording: async () => refused(413, "too_large", { max_bytes: 1024 }) });
    use(api);
    await useLibrary.getState().importFile(new File([new Uint8Array([1])], "big.mlrec"));
    expect(useLibrary.getState().notice).toMatchObject({ kind: "refused", action: "import", refusal: { code: "too_large", data: { max_bytes: 1024 } } });
  });

  it("renames and removes a row", async () => {
    const { api } = server(ok(META), {
      listRecordings: async () => ok([ROW("a.mlrec"), ROW("b.mlrec")]),
      updateRecording: async () => ok(ROW("c.mlrec", { description: "nota" })),
      deleteRecording: async () => ok(null),
    });
    use(api);
    await useLibrary.getState().refresh();
    expect(await useLibrary.getState().update("a.mlrec", { name: "c.mlrec", description: "nota" })).toBeNull();
    expect(useLibrary.getState().rows.map((row) => row.name)).toEqual(["b.mlrec", "c.mlrec"]);
    expect(useLibrary.getState().selection).toEqual({ kind: "recording", name: "c.mlrec" });
    expect(await useLibrary.getState().remove("c.mlrec")).toBe(true);
    expect(useLibrary.getState().rows.map((row) => row.name)).toEqual(["b.mlrec"]);
    expect(useLibrary.getState().selection).toBeNull();
  });

  it("follows a verification until it ends", async () => {
    vi.useFakeTimers();
    const states = [
      { state: "running", progress: 0.5 },
      { state: "reproducible", wall_s: 3 },
    ];
    const { api } = server(ok(META), {
      listRecordings: async () => ok([ROW("v.mlrec")]),
      verifyRecording: async () => ok(ROW("v.mlrec", { verification: { state: "running", progress: 0 } })),
      recordingInfo: async () => ok(ROW("v.mlrec", { verification: states.shift() as RecordingRow["verification"] })),
    });
    use(api);
    await useLibrary.getState().refresh();
    await useLibrary.getState().verify("v.mlrec");
    expect(useLibrary.getState().rows[0].verification?.state).toBe("running");
    await vi.advanceTimersByTimeAsync(600);
    expect(useLibrary.getState().rows[0].verification).toMatchObject({ state: "running", progress: 0.5 });
    await vi.advanceTimersByTimeAsync(600);
    expect(useLibrary.getState().rows[0].verification?.state).toBe("reproducible");
    expect(useLibrary.getState().polling).toEqual([]);
  });

  it("opens a recording again, and on a full server asks before closing the open session", async () => {
    let full = true;
    const { api, calls } = server(ok(META), {
      listRecordings: async () => ok([ROW("s.mlrec")]),
      listSessions: async () => ok(full ? [{ id: "old", state: "running" }] : []),
      deleteSession: async () => {
        full = false;
        return ok(null);
      },
      createSessionFromRecording: async () => (full ? refused(409) : ok({ id: "new" })),
    });
    use(api);
    await useLibrary.getState().refresh();
    await useLibrary.getState().reopen("s.mlrec", true, "laboratorio");
    expect(useLibrary.getState().notice).toMatchObject({ kind: "confirmReopen", name: "s.mlrec", withActions: true, target: "laboratorio" });
    await useLibrary.getState().reopen("s.mlrec", true, "laboratorio", true);
    expect(calls.filter((call) => call.startsWith("deleteSession"))).toEqual(["deleteSession old"]);
    expect(opened.at(-1)).toMatchObject({ kind: "live", sessionId: "new" });
    expect(useUi.getState().screen).toBe("laboratorio");
    expect(useLibrary.getState().notice).toBeNull();
  });

  it("on a 409 max_live asks before closing the open session; any other refusal is shown", async () => {
    let code = "max_live";
    const { api } = server(ok(META), {
      listRecordings: async () => ok([ROW("s.mlrec")]),
      // Nothing open when it looks, and full when it asks (a session opened elsewhere meanwhile).
      listSessions: async () => ok([]),
      createSessionFromRecording: async () => refused(409, code, { max_live: 1, live: 1 }),
    });
    use(api);
    await useLibrary.getState().refresh();
    await useLibrary.getState().reopen("s.mlrec", false, "mercado");
    expect(useLibrary.getState().notice).toMatchObject({ kind: "confirmReopen", name: "s.mlrec", withActions: false, target: "mercado" });
    code = "busy";
    await useLibrary.getState().reopen("s.mlrec", false, "mercado");
    expect(useLibrary.getState().notice).toMatchObject({ kind: "refused", action: "reopen", refusal: { code: "busy" } });
  });

  it("after a save takes the row the server answers, and reads the list again from an older server", async () => {
    const before = useApp.getState();
    useApp.setState({ kind: "live", hello: { session: { id: "s-1" } } } as never);
    let answer: RecordingRow = ROW("guardada.mlrec", { description: "nota", injections: [{ t_ns: 1e9, kind: "perp_shock", bp: 50 }] });
    const { api, calls } = server(ok(META), {
      listRecordings: async () => ok([ROW("vieja.mlrec")]),
      saveSession: async () => ok(answer),
    });
    use(api);
    await useLibrary.getState().refresh();
    const lists = () => calls.filter((call) => call === "listRecordings").length;
    expect(lists()).toBe(1);
    expect(await useLibrary.getState().saveCurrent("guardada.mlrec", " nota ")).toBe(true);
    expect(lists()).toBe(1);
    expect(useLibrary.getState().rows.map((r) => r.name)).toEqual(["guardada.mlrec", "vieja.mlrec"]);
    expect(useLibrary.getState().rows[0]).toEqual(answer);
    expect(useLibrary.getState().selection).toEqual({ kind: "recording", name: "guardada.mlrec" });
    expect(useLibrary.getState().notice).toMatchObject({ kind: "info", key: "save", name: "guardada.mlrec" });
    // The answer of a server before the row: its name, size and url only.
    answer = { name: "otra.mlrec", bytes: 10, url: "/api/recordings/otra.mlrec" };
    expect(await useLibrary.getState().saveCurrent("otra.mlrec", "")).toBe(true);
    expect(lists()).toBe(2);
    expect(useLibrary.getState().selection).toEqual({ kind: "recording", name: "otra.mlrec" });
    useApp.setState({ kind: before.kind, hello: before.hello } as never);
  });

  it("does not open a real tape again", async () => {
    const { api, calls } = server(ok(META), { listRecordings: async () => ok([ROW("r.mlrec", { source: "real" })]) });
    use(api);
    await useLibrary.getState().refresh();
    await useLibrary.getState().reopen("r.mlrec", false, "mercado");
    expect(calls.some((call) => call.startsWith("createSessionFromRecording"))).toBe(false);
  });
});
