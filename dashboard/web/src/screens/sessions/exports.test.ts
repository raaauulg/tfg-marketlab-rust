import { describe, expect, it } from "vitest";
import { decodeMessage, type FrameMessage } from "../../core/protocol";
import { bufferSource } from "../../core/recording/bytes";
import { RecordingReader } from "../../core/recording/reader";
import { STUDIES } from "../../studies/registry";
import { BOOK_LEVELS, bookHeader, cell, estimateExports, specOf, specText, studiesCsv, studyColumn, tapeAndBook, TAPE_HEADER } from "./exports";

interface FileSystem {
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const readFileSync = (path: string): Uint8Array => new Uint8Array(fs.readFileSync(path));
const FIXTURES = new URL("../../../../protocol/fixtures/", import.meta.url).pathname;
const open = (name: string) => RecordingReader.open(bufferSource(readFileSync(`${FIXTURES}${name}`)));

/** Every frame of feed 0 of a recording, decoded, in order (an independent reading of the same file). */
async function frames(reader: RecordingReader): Promise<FrameMessage[]> {
  const out: FrameMessage[] = [];
  for (let i = 0; i < reader.chunks.length; i++) {
    for (const bytes of await reader.chunk(i)) {
      const message = decodeMessage(bytes);
      if (message.t === "f" && message.feed === 0 && ((message as FrameMessage).inst ?? 0) === 0) out.push(message as FrameMessage);
    }
  }
  return out;
}

describe("exports of a recording", () => {
  it("writes a number for a CSV cell with a decimal point and nothing for a missing value", () => {
    expect(cell(84887.27, 2)).toBe("84887.27");
    expect(cell(0.1, 5)).toBe("0.1");
    expect(cell(12, 2)).toBe("12");
    expect(cell(Number.NaN)).toBe("");
    expect(cell(-0.25)).toBe("-0.25");
    expect(cell(1 / 3)).toBe("0.333333333333");
  });

  it("the specification is the one of the header, with horizon, quantum and warm-up", async () => {
    const reader = await open("synthetic-2s-seed1.mlrec");
    const spec = specOf(reader.hello, "una descripción");
    expect(spec).toMatchObject({ preset: "sintetico", seed: 1, horizon_ns: reader.hello.session.horizon_ns, quantum_ns: 100_000_000, description: "una descripción" });
    expect(spec.spec).toEqual(reader.hello.session.spec);
    expect(JSON.parse(specText(reader.hello))).toEqual(specOf(reader.hello));
  });

  it("the tape has every trade of feed 0 and the book one row of ten levels a side per quantum", async () => {
    const reader = await open("synthetic-25s-seed1-per-quantum.mlrec");
    const out = await tapeAndBook(reader);
    const tape = out.tape.join("").trimEnd().split("\n");
    const book = out.book.join("").trimEnd().split("\n");
    expect(tape[0]).toBe(TAPE_HEADER);
    expect(book[0]).toBe(bookHeader());
    expect(book[0].split(",")).toHaveLength(1 + 4 * BOOK_LEVELS);

    // Against the frames read independently: the trades in order and one book row per quantum.
    const all = await frames(reader);
    const trades = all.flatMap((frame) => (frame.tr ? Array.from(frame.tr.ts, (ts, i) => ({ ts, p: frame.tr!.p[i], q: frame.tr!.q[i], a: frame.tr!.a[i] })) : []));
    expect(out.trades).toBe(trades.length);
    expect(tape).toHaveLength(trades.length + 1);
    const feed = reader.hello.session.feeds[0];
    trades.forEach((trade, i) => {
      const [t, price, qty, aggressor] = tape[i + 1].split(",");
      expect(Number(t)).toBe(Math.round(trade.ts));
      expect(Number(price)).toBeCloseTo((feed.price_base + trade.p) * feed.tick_size, 6);
      expect(Number(qty)).toBeCloseTo(trade.q * feed.lot_size, 9);
      expect(aggressor).toBe(trade.a > 0 ? "buy" : "sell");
    });
    const quanta = all.reduce((sum, frame) => sum + frame.n, 0);
    expect(out.rows).toBe(quanta);
    expect(book).toHaveLength(quanta + 1);

    // Each row is the book at the end of its quantum: the touch is the L1 of the frame, and the levels are ordered.
    let row = 1;
    for (const frame of all) {
      for (let k = 0; k < frame.n; k++, row++) {
        const cells = book[row].split(",");
        expect(Number(cells[0])).toBe((frame.q0 + k + 1) * reader.quantumNs);
        if (frame.l1) {
          expect(Number(cells[1])).toBeCloseTo((feed.price_base + frame.l1.bb[k]) * feed.tick_size, 6);
          expect(Number(cells[1 + 2 * BOOK_LEVELS])).toBeCloseTo((feed.price_base + frame.l1.ba[k]) * feed.tick_size, 6);
          expect(Number(cells[2])).toBeCloseTo(frame.l1.bq[k] * feed.lot_size, 9);
        }
        const bids = Array.from({ length: BOOK_LEVELS }, (_, i) => cells[1 + 2 * i]).filter(Boolean).map(Number);
        const asks = Array.from({ length: BOOK_LEVELS }, (_, i) => cells[1 + 2 * BOOK_LEVELS + 2 * i]).filter(Boolean).map(Number);
        expect([...bids].sort((a, b) => b - a)).toEqual(bids);
        expect([...asks].sort((a, b) => a - b)).toEqual(asks);
        if (bids.length && asks.length) expect(bids[0]).toBeLessThan(asks[0]);
      }
    }
  });

  it("the studies export has one column per output and one row per quantum, as the engine computes them", async () => {
    const reader = await open("synthetic-25s-seed1-per-quantum.mlrec");
    const chosen = [{ id: "book-imbalance" }, { id: "vpin" }, { id: "book-imbalance" }];
    const out = await studiesCsv(reader, STUDIES, chosen);
    const imbalance = STUDIES.get("book-imbalance")!;
    const vpin = STUDIES.get("vpin")!;
    // The repeated study is one run.
    expect(out.columns).toEqual([
      "t_ns",
      ...imbalance.outputs.map((output) => studyColumn(imbalance, imbalance.presets[0].params, output.id)),
      ...vpin.outputs.map((output) => studyColumn(vpin, vpin.presets[0].params, output.id)),
    ]);
    const lines = out.lines.join("").trimEnd().split("\n");
    const quanta = (await frames(reader)).reduce((sum, frame) => sum + frame.n, 0);
    expect(lines).toHaveLength(quanta + 1);
    expect(out.rows).toBe(quanta);
    // The book imbalance is defined from the first quantum: a number in [-1, 1] on every row.
    const at = out.columns.indexOf(studyColumn(imbalance, imbalance.presets[0].params, imbalance.outputs[0].id));
    for (const line of lines.slice(1)) {
      const value = Number(line.split(",")[at]);
      expect(value).toBeGreaterThanOrEqual(-1);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it("estimates the sizes from the recording, and the estimate of the book and the tape is near what is written", async () => {
    const bytes = readFileSync(`${FIXTURES}synthetic-25s-seed1-per-quantum.mlrec`);
    const reader = await RecordingReader.open(bufferSource(bytes));
    const out = await tapeAndBook(reader);
    const written = out.tape.join("").length + out.book.join("").length;
    const estimate = estimateExports(bytes.length, reader.durationNs, reader.quantumNs, 4, 1000);
    expect(estimate.mlrec).toBe(bytes.length);
    expect(estimate.tapeBook / written).toBeGreaterThan(0.5);
    expect(estimate.tapeBook / written).toBeLessThan(2);
  });
});
