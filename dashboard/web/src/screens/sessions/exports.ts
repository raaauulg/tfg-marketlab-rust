// The exports of a recording, decoded in the browser (in a Worker when the page asks for them, see
// `export.worker.ts`; the functions themselves run anywhere):
//
//   spec   `<name>.spec.json`  the specification in the header of the recording (`hello.session.spec`, with the
//                              horizon, the quantum and the warm-up): what rebuilds the session, as
//                              `marketlab-dash verify --recording` does
//   tape   `<name>.tape.csv`   every trade of feed 0: time, price, quantity, aggressor and the groups of both sides
//   book   `<name>.book.csv`   ten levels a side at the end of every quantum (100 ms), best first
//   studies `<name>.studies.csv` the outputs of the studies chosen, at the end of every quantum
//
// The CSV files are for analysis: one header row of identifiers, a decimal point whatever the language of the page,
// times in ns of session time (as the protocol), prices in the quote asset and quantities in the base asset (the
// units the panels show), an empty cell where there is no value.

import type { FeedDescription, FrameMessage, HelloMessage } from "../../core/protocol";
import { decodeMessage, GROUP_OWN_DESK, GROUP_SEEDED, NO_GROUP } from "../../core/protocol";
import type { RecordingReader } from "../../core/recording/reader";
import { FeedStore, type QuantumInfo } from "../../core/store";
import { StoreStudyAdapter, studySourceOf } from "../../studies/adapter";
import { StudyEngine } from "../../studies/engine";
import type { StudyRun } from "../../studies/run";
import type { StudyDefinition, StudyParams } from "../../studies/types";

/** Levels a side of every row of the book export. */
export const BOOK_LEVELS = 10;

/** The specification of a recording, as its header carries it. */
export function specOf(hello: HelloMessage, description?: string | null): Record<string, unknown> {
  const session = hello.session;
  return {
    format: "marketlab-session-spec/1",
    proto: hello.proto,
    name: session.name,
    ...(description ? { description } : {}),
    model: session.spec.model ?? "c99h1",
    preset: session.spec.preset,
    window: session.spec.window,
    seed: session.spec.seed,
    horizon_ns: session.horizon_ns,
    quantum_ns: session.quantum_ns,
    warmup_ns: session.warmup_ns,
    spec: session.spec,
  };
}

/** The specification as the bytes of its file (pretty JSON, a final newline). */
export function specText(hello: HelloMessage, description?: string | null): string {
  return `${JSON.stringify(specOf(hello, description), null, 2)}\n`;
}

/** A number for a CSV cell: as short as it reads exactly, a decimal point, empty when it is not a number. */
export function cell(value: number, decimals?: number): string {
  if (!Number.isFinite(value)) return "";
  if (decimals === undefined) return String(Number(value.toPrecision(12)));
  const text = value.toFixed(decimals);
  return text.includes(".") ? text.replace(/\.?0+$/, "") || "0" : text;
}

/** Decimals that write a price and a quantity of the feed exactly. */
function decimalsOf(step: number): number {
  let decimals = 0;
  while (decimals < 12 && Math.abs(Math.round(step * 10 ** decimals) - step * 10 ** decimals) > 1e-9) decimals++;
  return decimals;
}

/** The name of a group in the exports: its name in `hello`, or what the reserved ids mean. */
export function groupName(feed: FeedDescription, g: number): string {
  if (g === GROUP_OWN_DESK) return "desk";
  if (g === GROUP_SEEDED) return "seeded";
  if (g === NO_GROUP) return "";
  return feed.groups.find((group) => group.g === g)?.name ?? String(g);
}

export interface ReplayProgress {
  /** Chunks read so far and in all. */
  done: number;
  total: number;
}

export type ProgressFn = (progress: ReplayProgress) => void | Promise<void>;

/** Options of a store that keeps only what the exports read: the touch, the book and the trades of a quantum. */
const EXPORT_STORE = { historyQuanta: 256, tradeCapacity: 65_536, refCapacity: 65_536, candleCapacity: 16, depth: false as const, agents: false as const };

/**
 * Plays every chunk of a recording into a store of feed 0 (its own book, instrument 0), quantum by quantum, and
 * calls `onQuantum` at the end of each one. Frames of other feeds or instruments are left out.
 */
export async function replayFeed0(
  reader: RecordingReader,
  hooks: { setup?(store: FeedStore): void; onQuantum?(store: FeedStore, q: number, info: QuantumInfo): void },
  onProgress?: ProgressFn,
): Promise<FeedStore> {
  const feed = reader.hello.session.feeds.find((candidate) => candidate.feed === 0) ?? reader.hello.session.feeds[0];
  if (!feed) throw new Error("the recording has no feed");
  const store = new FeedStore(feed, reader.quantumNs, EXPORT_STORE);
  hooks.setup?.(store);
  const onQuantum = hooks.onQuantum;
  if (onQuantum) store.onQuantum((q, info) => onQuantum(store, q, info));
  const total = reader.chunks.length;
  for (let index = 0; index < total; index++) {
    for (const bytes of await reader.chunk(index)) {
      const message = decodeMessage(bytes);
      if (message.t !== "f") continue;
      const frame = message as FrameMessage;
      if (frame.feed !== feed.feed || (frame.inst ?? 0) !== 0) continue;
      store.applyFrame(frame, 0);
    }
    await onProgress?.({ done: index + 1, total });
  }
  return store;
}

/** The header row of the book export: `t_ns`, then price and quantity of each bid level, then of each ask level. */
export function bookHeader(levels = BOOK_LEVELS): string {
  const columns = ["t_ns"];
  for (const side of ["bid", "ask"]) for (let i = 1; i <= levels; i++) columns.push(`${side}${i}_px`, `${side}${i}_qty`);
  return columns.join(",");
}

export const TAPE_HEADER = "t_ns,price,qty,aggressor,taker_group,maker_group,own";

export interface TapeAndBook {
  tape: string[];
  book: string[];
  trades: number;
  rows: number;
}

/**
 * The tape and the book of feed 0 of a recording, as the lines of two CSV files (each ending with a newline). One
 * book row per quantum, at its end; the trades in the order they happened.
 */
export async function tapeAndBook(reader: RecordingReader, onProgress?: ProgressFn, levels = BOOK_LEVELS): Promise<TapeAndBook> {
  const feed = reader.hello.session.feeds.find((candidate) => candidate.feed === 0) ?? reader.hello.session.feeds[0];
  const tick = feed.tick_size;
  const lot = feed.lot_size;
  const base = feed.price_base;
  const priceDecimals = decimalsOf(tick);
  const qtyDecimals = decimalsOf(lot);
  const groups = new Map<number, string>();
  const nameOf = (g: number): string => {
    let name = groups.get(g);
    if (name === undefined) {
      name = groupName(feed, g);
      groups.set(g, name);
    }
    return name;
  };
  const out: TapeAndBook = { tape: [`${TAPE_HEADER}\n`], book: [`${bookHeader(levels)}\n`], trades: 0, rows: 0 };
  let tapeLines: string[] = [];
  let bookLines: string[] = [];
  const flush = (): void => {
    if (tapeLines.length) out.tape.push(`${tapeLines.join("\n")}\n`);
    if (bookLines.length) out.book.push(`${bookLines.join("\n")}\n`);
    tapeLines = [];
    bookLines = [];
  };
  const row: string[] = new Array(1 + 4 * levels);
  await replayFeed0(
    reader,
    {
      onQuantum(store, _q, info) {
      const trades = store.trades;
      for (let seq = info.tradeFrom; seq < info.tradeTo; seq++) {
        const i = seq & trades.mask;
        const aggressor = trades.a[i] > 0 ? "buy" : trades.a[i] < 0 ? "sell" : "";
        tapeLines.push(
          `${Math.round(trades.ts[i])},${cell((base + trades.p[i]) * tick, priceDecimals)},${cell(trades.q[i] * lot, qtyDecimals)},${aggressor},${nameOf(trades.tg[i])},${nameOf(trades.mg[i])},${trades.fl[i] & 1 ? 1 : 0}`,
        );
        out.trades++;
      }
      row[0] = String(Math.round(info.endNs));
      const bids = store.book.bids;
      const asks = store.book.asks;
      for (let k = 0; k < levels; k++) {
        const b = bids.length - 1 - k;
        row[1 + 2 * k] = b >= 0 ? cell((base + bids.prices[b]) * tick, priceDecimals) : "";
        row[2 + 2 * k] = b >= 0 ? cell(bids.qtys[b] * lot, qtyDecimals) : "";
        const a = k;
        const at = 1 + 2 * levels + 2 * k;
        row[at] = a < asks.length ? cell((base + asks.prices[a]) * tick, priceDecimals) : "";
        row[at + 1] = a < asks.length ? cell(asks.qtys[a] * lot, qtyDecimals) : "";
      }
      bookLines.push(row.join(","));
      out.rows++;
      if (bookLines.length >= 2000) flush();
      },
    },
    async (progress) => {
      flush();
      await onProgress?.(progress);
    },
  );
  flush();
  return out;
}

/** A study of the studies export: its id and its parameters (those of its first preset when absent). */
export interface StudyChoice {
  id: string;
  params?: StudyParams;
}

/** The column of an output: `<study>.<output>`, with the parameters that differ from the first preset. */
export function studyColumn(def: StudyDefinition, params: StudyParams, output: string): string {
  const preset = def.presets[0]?.params ?? {};
  const changed = Object.entries(params)
    .filter(([id, value]) => preset[id] !== value)
    .map(([id, value]) => `${id}=${value}`);
  return `${def.id}.${output}${changed.length ? `[${changed.join(";")}]` : ""}`;
}

export interface StudiesExport {
  lines: string[];
  columns: string[];
  rows: number;
}

/**
 * The outputs of the studies chosen over the whole recording, one row per quantum: the same engine and adapter as
 * the page, fed from the start of the recording, so a value is what the study shows at that instant when the
 * recording is played from its start.
 */
export async function studiesCsv(reader: RecordingReader, definitions: ReadonlyMap<string, StudyDefinition>, chosen: readonly StudyChoice[], onProgress?: ProgressFn): Promise<StudiesExport> {
  const feed = reader.hello.session.feeds.find((candidate) => candidate.feed === 0) ?? reader.hello.session.feeds[0];
  const engine = new StudyEngine(studySourceOf(feed, reader.quantumNs), definitions, { capacity: 2 });
  const runs: StudyRun[] = [];
  const seen = new Set<string>();
  for (const choice of chosen) {
    if (!definitions.has(choice.id)) continue;
    const run = engine.acquire(choice.id, choice.params);
    if (seen.has(run.key)) {
      engine.release(run);
      continue;
    }
    seen.add(run.key);
    runs.push(run);
  }
  const columns = ["t_ns"];
  for (const run of runs) for (const output of run.def.outputs) columns.push(studyColumn(run.def, run.params, output.id));
  const out: StudiesExport = { lines: [`${columns.join(",")}\n`], columns, rows: 0 };
  let lines: string[] = [];
  const flush = (): void => {
    if (lines.length) out.lines.push(`${lines.join("\n")}\n`);
    lines = [];
  };
  const fed: { adapter: StoreStudyAdapter | null } = { adapter: null };
  const parts: string[] = [];
  engine.listen((input, reset) => {
    if (reset || !input) return;
    parts.length = 0;
    parts.push(String(Math.round(input.endNs)));
    for (const run of runs) for (let i = 0; i < run.values.length; i++) parts.push(run.unavailable[i] ? "" : cell(run.values[i]));
    lines.push(parts.join(","));
    out.rows++;
    if (lines.length >= 2000) flush();
  });
  await replayFeed0(
    reader,
    {
      setup(store) {
        // The adapter feeds the engine from the store at the end of every quantum, as in the page.
        fed.adapter = new StoreStudyAdapter(store, engine);
      },
    },
    async (progress) => {
      flush();
      await onProgress?.(progress);
    },
  );
  flush();
  fed.adapter?.dispose();
  for (const run of runs) engine.release(run);
  return out;
}

// ---------- sizes before exporting ----------

/**
 * Sizes measured on recordings of the reference model (a session of 20 s with a desk and the 25 s fixture): a book
 * row of ten levels a side weighs 339–347 bytes, the tape 0.40–0.48 bytes per byte of the recording (the trades are
 * not counted before decoding), a value of a study 11.2–11.3 bytes. The estimates say «≈».
 */
export const BOOK_ROW_BYTES = 345;
export const TAPE_BYTES_PER_RECORDING_BYTE = 0.45;
export const STUDY_VALUE_BYTES = 11;

export interface ExportEstimate {
  mlrec: number;
  spec: number;
  tapeBook: number;
  studies: number;
}

/** What each export of a recording will weigh, about: quanta × bytes of a row, and the tape from the recording's size. */
export function estimateExports(recordingBytes: number, recordedNs: number, quantumNs: number, studyColumns: number, specBytes: number): ExportEstimate {
  const quanta = Math.max(0, Math.round(recordedNs / quantumNs));
  return {
    mlrec: recordingBytes,
    spec: specBytes,
    tapeBook: Math.round(quanta * BOOK_ROW_BYTES + recordingBytes * TAPE_BYTES_PER_RECORDING_BYTE),
    studies: Math.round(quanta * (13 + studyColumns * STUDY_VALUE_BYTES)),
  };
}
