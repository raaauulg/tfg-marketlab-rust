import { describe, expect, it } from "vitest";
import type { RecordingRow, SessionInfo } from "../../core/api";
import { formattersFor, translate, type MessageKey } from "../../i18n";
import { sessionInfoName } from "../../app/sessionModel";
import {
  canVerify,
  descriptionSummary,
  filterCounts,
  filterRows,
  isLibraryRow,
  liveDeskInboundNs,
  liveInjectionsOf,
  liveRows,
  matches,
  notIdenticalReasons,
  recordingFileName,
  sizeParts,
  sourceOf,
  verificationOf,
  visibleFilters,
} from "./library";
import { durationText, horizonText, refusalText, rowName, sizeText, verificationSentence, verificationWord, windowShort } from "./present";

const tEs = (key: MessageKey, params?: Record<string, string | number>) => translate("es", key, params);
const tEn = (key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params);
const fmtEs = formattersFor("es");
const fmtEn = formattersFor("en");

const LOG = "5c0e18c0a7d0e2f1a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d891";

/** A row of `GET /api/recordings` (protocol §7.1), simulated and pure unless told otherwise. */
function row(extra: Partial<RecordingRow> & { name: string }): RecordingRow {
  return {
    url: `/api/recordings/${extra.name}`,
    bytes: 3_400_000,
    modified_s: 1_795_000_000,
    title: null,
    description: null,
    source: "sim",
    model: "c99h1",
    experimental: false,
    preset: "ventana-20260921T12Z",
    window: "20260921T12Z",
    seed: 103,
    horizon_ns: 21_600e9,
    quantum_ns: 100e6,
    warmup_ns: 600e9,
    recorded_ns: 300e9,
    desk: null,
    params: [],
    injections: [],
    hashes: { log_hash: LOG, econ_hash: "2b7e94c1aa", events: 10, at_ns: 300e9, final: false },
    verification: { state: "unverified" },
    ...extra,
  } as RecordingRow;
}

const ROWS: RecordingRow[] = [
  row({ name: "orden-10btc.mlrec", title: "Orden de 10 BTC", description: "compra a mercado", desk: { seats: 1, inbound_ns: 2e6, outbound_ns: 2e6 }, injections: [{ t_ns: 130e9, kind: "large_order", side: 1, qty_base: 10, qty_lots: 10000 }] }),
  row({ name: "referencia.mlrec", title: "Referencia v1.0", window: "20260926T00Z", seed: 101, verification: { state: "identical_reference", reference: "referencia-26sep" } }),
  row({ name: "real-21sep.mlrec", source: "real", seed: null, hashes: null, verification: { state: "not_applicable", reason: "real" } }),
  row({ name: "estres.mlrec", title: "Choque del perp", window: "20260923T18Z", hashes: { log_hash: "3d7eaaaaaaaaa0", econ_hash: null, events: 1, at_ns: 0, final: false } }),
];

describe("library rows", () => {
  it("knows the source of each row; an unreadable file has none", () => {
    expect(ROWS.map(sourceOf)).toEqual(["sim", "sim", "real", "sim"]);
    expect(sourceOf({ name: "x.mlrec", error: "truncated" } as RecordingRow)).toBeNull();
    // A row of draft 7, which only knew simulated sessions.
    expect(sourceOf({ name: "old.mlrec" } as RecordingRow)).toBe("sim");
  });

  it("searches by name, title, description, window (token and label) and hash, every word", () => {
    const label = (token: string | null) => windowShort(token, tEs);
    expect(filterRows(ROWS, "all", "orden", label).map((r) => r.name)).toEqual(["orden-10btc.mlrec"]);
    expect(filterRows(ROWS, "all", "26-sep", label).map((r) => r.name)).toEqual(["referencia.mlrec"]);
    expect(filterRows(ROWS, "all", "20260923", label).map((r) => r.name)).toEqual(["estres.mlrec"]);
    expect(filterRows(ROWS, "all", "5c0e18", label).map((r) => r.name)).toEqual(["orden-10btc.mlrec", "referencia.mlrec"]);
    // The short hash as the table shows it: its two ends.
    expect(matches(ROWS[0], "5c0e…91", label)).toBe(true);
    expect(matches(ROWS[0], "5c0e…92", label)).toBe(false);
    expect(filterRows(ROWS, "all", "orden mercado", label).length).toBe(1);
    expect(filterRows(ROWS, "all", "orden real", label).length).toBe(0);
    expect(filterRows(ROWS, "all", "  ", label).length).toBe(4);
  });

  it("filters by source and offers «Comparaciones» only when there is one", () => {
    const label = (token: string | null) => windowShort(token, tEs);
    const counts = filterCounts(ROWS);
    expect(counts).toEqual({ all: 4, sim: 3, real: 1, compare: 0 });
    expect(visibleFilters(counts)).toEqual(["all", "sim", "real"]);
    expect(filterRows(ROWS, "real", "", label).map((r) => r.name)).toEqual(["real-21sep.mlrec"]);
    const withCompare = [...ROWS, row({ name: "cmp.mlrec", source: "compare" })];
    expect(visibleFilters(filterCounts(withCompare))).toEqual(["all", "sim", "real", "compare"]);
  });

  it("puts the session on view first and leaves the ended ones out", () => {
    const sessions = [
      { id: "a", state: "running" },
      { id: "b", state: "finished" },
      { id: "c", state: "running", compare: { window: "x" } },
      { id: "d", state: "finished" },
    ] as unknown as SessionInfo[];
    const rows = liveRows(sessions, "d");
    expect(rows.map((r) => [r.id, r.onView, r.source])).toEqual([
      ["d", true, "sim"],
      ["a", false, "sim"],
      ["c", false, "compare"],
    ]);
  });

  it("reads the injections and the desk of a live session; nothing from a server before them", () => {
    const info = {
      id: "s-1",
      spec: { seats: [{ inbound_ns: 2e6, outbound_ns: 3e6 }], actions: [{ boundary_ns: 1e9, action: { kind: "large_order" } }] },
      injections: [{ t_ns: 1e9, kind: "large_order", seat: 0, side: 1, qty_lots: 100000, qty_base: 1 }, { kind: 3 }, null],
    } as unknown as SessionInfo;
    expect(liveInjectionsOf(info)).toEqual([{ t_ns: 1e9, kind: "large_order", seat: 0, side: 1, qty_lots: 100000, qty_base: 1 }]);
    expect(liveDeskInboundNs(info)).toBe(2e6);
    const older = { id: "s-2", spec: { seats: [], actions: [] } } as unknown as SessionInfo;
    expect(liveInjectionsOf(older)).toEqual([]);
    expect(liveDeskInboundNs(older)).toBeNull();
  });

  it("shortens a long description for the table, at a space, on one paragraph", () => {
    expect(descriptionSummary("compra a mercado")).toBe("compra a mercado");
    expect(descriptionSummary("dos\nlíneas\t de texto ")).toBe("dos líneas de texto");
    const long = "Referencia sin mesa ni inyecciones, para contrastar con la grabación del escalón del perpetuo: veinte segundos con la semilla 2 bastan";
    const short = descriptionSummary(long);
    expect([...short].length).toBeLessThanOrEqual(111);
    expect(short.endsWith("…")).toBe(true);
    expect(long.startsWith(short.slice(0, -1))).toBe(true);
    expect(long[[...short].length - 1]).toMatch(/[\s,;:.]/);
    expect(descriptionSummary("x".repeat(200), 20)).toBe(`${"x".repeat(20)}…`);
  });

  it("names a session of the server in the language of the page; a name given by hand as it is", () => {
    const info = { id: "s-1", name: "Synthetic perpetual · seed 1", preset: "sintetico", seed: 1 };
    expect(sessionInfoName(info, tEs)).toBe("Perpetuo sintético · semilla 1");
    expect(sessionInfoName(info, tEn)).toBe("Synthetic perpetual · seed 1");
    expect(sessionInfoName({ ...info, name: "Mi prueba" }, tEs)).toBe("Mi prueba");
    expect(sessionInfoName({ ...info, seed: 2 }, tEs)).toBe("Synthetic perpetual · seed 1");
    expect(sessionInfoName({}, tEs)).toBeUndefined();
  });

  it("tells a whole row from the answer of a save of an older server", () => {
    expect(isLibraryRow(ROWS[0])).toBe(true);
    expect(isLibraryRow({ name: "x.mlrec", bytes: 10, url: "/api/recordings/x.mlrec" })).toBe(false);
  });

  it("makes a file name from what was typed", () => {
    expect(recordingFileName("Orden de 10 BTC")).toBe("Orden-de-10-BTC.mlrec");
    expect(recordingFileName("Retirada de liquidez 50 %")).toBe("Retirada-de-liquidez-50.mlrec");
    expect(recordingFileName("sesión.mlrec")).toBe("sesion.mlrec");
    expect(recordingFileName("  ")).toBe("");
  });

  it("writes sizes and durations in the language of the page", () => {
    expect(sizeParts(950)).toEqual({ value: 950, decimals: 0, unit: "B" });
    expect(sizeText(4_000, fmtEs, tEs)).toBe("4,0 kB");
    expect(sizeText(3_400_000, fmtEs, tEs)).toBe("3,4 MB");
    expect(sizeText(3_400_000, fmtEn, tEn)).toBe("3.4 MB");
    expect(sizeText(1_234_000_000, fmtEs, tEs)).toBe("1,2 GB");
    expect(durationText(267e9, fmtEs, tEs)).toBe("04:27");
    expect(durationText(null, fmtEs, tEs)).toBe("—");
    expect(horizonText(21_600e9, fmtEs, tEs)).toBe("6 h");
    expect(horizonText(600e9, fmtEn, tEn)).toBe("10 min");
    expect(horizonText(90e9, fmtEn, tEn)).toBe("90 s");
  });

  it("names a session made with the default name in the language of the page", () => {
    const named = row({ name: "x.mlrec", title: "Synthetic perpetual · seed 1", preset: "sintetico", seed: 1 });
    expect(rowName(named, tEs)).toMatch(/· semilla 1$/);
    expect(rowName(named, tEn)).toMatch(/· seed 1$/);
    expect(rowName(ROWS[0], tEs)).toBe("Orden de 10 BTC");
    expect(rowName(row({ name: "sin-titulo.mlrec" }), tEs)).toBe("sin-titulo");
  });
});

describe("verification states", () => {
  it("shows each state of the server with its word", () => {
    const states: Array<[RecordingRow["verification"], string, string]> = [
      [{ state: "unverified" }, "unverified", "sin verificar"],
      [{ state: "running", progress: 0.42 }, "running", "verificando 42 %"],
      [{ state: "reproducible" }, "reproducible", "reproducible"],
      [{ state: "identical_reference", reference: "referencia-26sep" }, "identical", "idéntica a la v1.0"],
      [{ state: "mismatch", rows: [{ ok: false }, { ok: true }] } as never, "mismatch", "no coincide"],
      [{ state: "error", message: "preset not available" }, "error", "no verificable aquí"],
    ];
    for (const [verification, kind, word] of states) {
      const view = verificationOf(row({ name: "v.mlrec", verification }));
      expect(view.kind).toBe(kind);
      expect(verificationWord(view, fmtEs, tEs)).toBe(word);
    }
    expect(verificationOf(ROWS[2])).toMatchObject({ kind: "none", reason: "real" });
    expect(verificationOf({ name: "bad.mlrec", error: "truncated", verification: { state: "not_applicable", reason: "unreadable" } } as RecordingRow).kind).toBe("unreadable");
  });

  it("never calls an experimental model or another model «identical to v1.0»", () => {
    const experimental = row({ name: "e.mlrec", model: "c99h1x", experimental: true, verification: { state: "identical_reference", reference: "referencia-26sep" } });
    expect(verificationOf(experimental).kind).toBe("reproducible");
    expect(verificationSentence(experimental, fmtEs, tEs)).toContain("Un modelo experimental nunca se marca «idéntica a la v1.0»");
    const other = row({ name: "o.mlrec", model: "c11", verification: { state: "identical_reference" } });
    expect(verificationOf(other).kind).toBe("reproducible");
  });

  it("says why a reproducible recording is not identical", () => {
    const reproducible = { ...ROWS[0], verification: { state: "reproducible" as const } };
    expect(notIdenticalReasons(reproducible)).toEqual(["desk", "injections"]);
    expect(verificationSentence(reproducible, fmtEs, tEs)).toBe(
      "Reproducible. Reejecutada desde su registro da el mismo hash. No es «idéntica a la v1.0»: lleva mesa e inyecciones.",
    );
    expect(notIdenticalReasons(row({ name: "p.mlrec", seed: 7 }))).toEqual(["spec"]);
    expect(verificationSentence(ROWS[1], fmtEn, tEn)).toContain("referencia-26sep");
  });

  it("offers to verify a simulated recording with hashes that is not being verified", () => {
    expect(canVerify(ROWS[0])).toBe(true);
    expect(canVerify(ROWS[2])).toBe(false);
    expect(canVerify(row({ name: "r.mlrec", verification: { state: "running", progress: 0.1 } }))).toBe(false);
    expect(canVerify(row({ name: "n.mlrec", hashes: null, verification: { state: "not_applicable", reason: "no_hashes" } }))).toBe(false);
  });
});

describe("refusals of the server, by their code", () => {
  it("words each code of the library in both languages", () => {
    expect(refusalText({ code: "exists", error: "x" }, fmtEs, tEs)).toBe("Ya hay una grabación con ese nombre.");
    expect(refusalText({ code: "too_large", error: "x", data: { max_bytes: 1_073_741_824 } }, fmtEs, tEs)).toBe("El fichero pesa más de lo que admite el servidor (1,1 GB).");
    expect(refusalText({ code: "too_large", error: "x" }, fmtEn, tEn)).toBe("The file is larger than the server takes.");
    expect(refusalText({ code: "unreadable", error: "truncated chunk 3" }, fmtEn, tEn)).toBe("The file is not a complete recording: truncated chunk 3");
    expect(refusalText({ code: "bad_name", error: "x" }, fmtEs, tEs)).toMatch(/^Ese nombre no vale/);
    expect(refusalText({ code: "busy", error: "x", data: { name: "otra.mlrec" } }, fmtEs, tEs, "esta.mlrec")).toBe("Se está verificando «otra.mlrec»: espera a que termine.");
    expect(refusalText({ code: "offline", error: "x" }, fmtEn, tEn)).toBe("The server runs offline: it does not simulate.");
    expect(refusalText({ code: "max_live", error: "x", data: { max_live: 1, live: 1 } }, fmtEs, tEs)).toBe("El servidor ya tiene abiertas las sesiones en directo que admite (1): cierra una antes.");
    expect(refusalText({ code: "max_live", error: "x", data: { max_live: 2, live: 2 } }, fmtEn, tEn)).toBe("The server already has as many live sessions open as it takes (2): close one first.");
    expect(refusalText({ code: "max_live", error: "x" }, fmtEn, tEn)).toBe("The server already has as many live sessions open as it takes: close one first.");
    // A code the page does not know: the server's own text.
    expect(refusalText({ code: "teapot", error: "I am a teapot" }, fmtEs, tEs)).toBe("I am a teapot");
  });
});
