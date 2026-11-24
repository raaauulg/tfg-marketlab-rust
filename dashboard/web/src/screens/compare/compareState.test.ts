// The choice of the bar and the refusals of the server, with a fake client of the API: a window the server does
// not offer (an address can name one) still asks the server, and its refusal is told for what it is.

import { beforeEach, describe, expect, it } from "vitest";
import type { ApiClient, ServerMeta } from "../../core/api";
import { useCompare } from "./compareState";

const COMPARE = { available: true, from_s: 600, to_s: 1500, grid_s: 5, max_s: 21_600 };
const META: ServerMeta = {
  presets: [{ id: "ventana-20260921T12Z", window: "20260921T12Z", default: true, seeds: [{ seed: 103, role: "reference" }, { seed: 7502, role: "other" }], compare: COMPARE }],
};

function fakeApi(refusal: { status: number; error: string; code?: string }): { api: ApiClient; requests: unknown[] } {
  const requests: unknown[] = [];
  const api = {
    meta: async () => ({ ok: true, data: META }),
    listSessions: async () => ({ ok: true, data: [] }),
    deleteSession: async () => ({ ok: true, data: null }),
    createCompareSession: async (request: unknown) => {
      requests.push(request);
      return { ok: false, ...refusal };
    },
  } as unknown as ApiClient;
  return { api, requests };
}

describe("the choice of the comparison", () => {
  beforeEach(() => {
    useCompare.setState({ preset: null, span: null, seed: null, phase: "idle", failure: null, meta: null, windows: [] });
  });

  it("chooses the default window, its default span and its seed of reference", async () => {
    useCompare.getState().setApi(fakeApi({ status: 400, error: "x" }).api);
    await useCompare.getState().loadMeta();
    const state = useCompare.getState();
    expect(state.preset).toBe("ventana-20260921T12Z");
    expect(state.span).toEqual({ fromS: 600, toS: 1500 });
    expect(state.seed).toBe(103);
  });

  it("asks the server for a window it does not offer and tells a sealed one as sealed", async () => {
    const { api, requests } = fakeApi({ status: 400, error: 'unknown preset "ventana-20261110T12Z": window 20261110T12Z: sealed data', code: "sealed" });
    useCompare.getState().setApi(api);
    useCompare.setState({ preset: "ventana-20261110T12Z" });
    await useCompare.getState().loadMeta();
    expect(useCompare.getState().span).toEqual({ fromS: 600, toS: 1500 });
    expect(await useCompare.getState().open()).toBe(false);
    expect(requests).toEqual([{ preset: "ventana-20261110T12Z", from_s: 600, to_s: 1500, speed: 1 }]);
    expect(useCompare.getState().phase).toBe("failed");
    expect(useCompare.getState().failure).toMatchObject({ kind: "sealed", window: "20261110T12Z" });
  });

  it("tells a full server apart, so that the screen can offer to close the session there", async () => {
    useCompare.getState().setApi(fakeApi({ status: 409, error: "1 live session(s) already: the limit is 1 (close one first)" }).api);
    await useCompare.getState().loadMeta();
    await useCompare.getState().open();
    expect(useCompare.getState().failure?.kind).toBe("busy");
  });
});
