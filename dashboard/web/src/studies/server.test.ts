// Three studies against an independent reference, over recordings written by the server.
//
// The order-to-trade ratio (exact and banded proxy), the weighted imbalance `imbw` and the resilience run here
// as the application runs them: the recording is read by the front end's reader, applied to a `FeedStore` and
// fed to the studies by the store adapter. `scripts/studies-reference/reference.mjs` computes the same outputs
// on its own: its own reader of the recording, its own book rebuilt from the level rows of the frames, its own
// bands, windows and events, written from the definitions and sharing no code with `src/studies/` or the store.
// VPIN, imb1/imb5, TI and OFI have their own reference in `golden.test.ts` (the study's pipeline itself).
//
// The recordings: `testing/server/sintetico-60s-seed1.mlrec` (the synthetic preset, seed 1, 60 s, written by
// `marketlab-dash record`), the recordings of `protocol/fixtures/`, and those of the directory named by
// `STUDIES_SERVER_RECORDINGS`, when it is set (longer sessions, such as the reference one, kept out of the repo).

import { describe, expect, it } from "vitest";
import { features, orderTradeRatio, readRecording, resilience } from "../../scripts/studies-reference/reference.mjs";
import { decodeMessage, type FrameMessage } from "../core/protocol";
import { bufferSource } from "../core/recording/bytes";
import { RecordingReader } from "../core/recording/reader";
import { FeedStore } from "../core/store";
import { StoreStudyAdapter, studySourceOf } from "./adapter";
import { StudyEngine } from "./engine";
import { STUDIES } from "./registry";

interface FileSystem {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

const pathOf = (relative: string) => new URL(relative, import.meta.url).pathname;
const listed = (directory: string | undefined) =>
  directory && fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith(".mlrec")).sort().map((name) => `${directory.replace(/\/$/, "")}/${name}`) : [];
const RECORDINGS = [pathOf("./testing/server/sintetico-60s-seed1.mlrec"), ...listed(pathOf("../../../protocol/fixtures/")), ...listed(env.STUDIES_SERVER_RECORDINGS)];

/** Outputs of the studies, quantum by quantum, as the application computes them. */
async function application(path: string): Promise<Map<number, Record<string, number[]>>> {
  const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(path))));
  const feed = reader.hello.session.feeds[0];
  const store = new FeedStore(feed, reader.quantumNs, { historyQuanta: 1 << 16, depth: false, agents: false });
  const engine = new StudyEngine(studySourceOf(feed, reader.quantumNs), STUDIES);
  new StoreStudyAdapter(store, engine);
  const runs = {
    otr: engine.acquire("order-trade-ratio"),
    imbalance: engine.acquire("book-imbalance"),
    resilience: engine.acquire("resilience"),
  };
  const out = new Map<number, Record<string, number[]>>();
  engine.listen((input) => {
    if (!input) return;
    out.set(input.q, {
      otr: [...runs.otr.values],
      imbalance: [...runs.imbalance.values],
      resilience: [...runs.resilience.values],
    });
  });
  for (let index = 0; index < reader.chunks.length; index++) {
    for (const bytes of await reader.chunk(index)) {
      const message = decodeMessage(bytes);
      if (message.t === "f" && message.feed === 0) store.applyFrame(message as FrameMessage, 0);
    }
  }
  return out;
}

/** True when two values agree to a relative 1e-9 (an absolute 1e-12 near 0), NaN with NaN. */
function close(a: number, b: number): boolean {
  if (a !== a || b !== b) return a !== a && b !== b;
  return Math.abs(a - b) <= Math.max(1e-12, 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
}

describe("studies against an independent reference, over recordings of the server", () => {
  for (const path of RECORDINGS) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    it(`order-to-trade ratio, imbw and resilience agree on ${name}`, async () => {
      const mine = await application(path);
      const recording = readRecording(path);
      const rows = features(recording, { bandBp: 5, rangeBp: 5, decayBp: 1 });
      const window = Math.round(60e9 / recording.hello.session.quantum_ns);
      const otr = orderTradeRatio(rows, window);
      const res = resilience(recording, rows, { minNotional: 25_000, horizonS: 10, recoverFraction: 0.8, baselineS: 1, events: 10 });
      expect(rows.length).toBeGreaterThan(0);
      expect(mine.size).toBe(rows.length);

      const differences: string[] = [];
      const compare = (what: string, q: number, a: number, b: number) => {
        if (!close(a, b) && differences.length < 5) differences.push(`${what} at quantum ${q}: application ${a}, reference ${b}`);
      };
      rows.forEach((row, i) => {
        const got = mine.get(row.q);
        if (!got) {
          differences.push(`quantum ${row.q} missing in the application`);
          return;
        }
        compare("otr exact", row.q, got.otr[0], otr.exact[i]);
        compare("otr proxy", row.q, got.otr[1], otr.proxy[i]);
        compare("imbw", row.q, got.imbalance[2], row.imbw);
        compare("resilience score", row.q, got.resilience[0], res.score[i]);
        compare("resilience last", row.q, got.resilience[1], res.last[i]);
        compare("resilience midRev", row.q, got.resilience[2], res.midRev[i]);
        compare("resilience tQueue", row.q, got.resilience[3], res.tQueue[i]);
        compare("resilience tDepth1", row.q, got.resilience[4], res.tDepth1[i]);
        compare("resilience tDepth5", row.q, got.resilience[5], res.tDepth5[i]);
      });
      expect(differences).toEqual([]);

      // The comparison is not vacuous: the proxy counts updates, imbw moves, and large trades were followed.
      expect(rows.reduce((sum, row) => sum + row.updates, 0)).toBeGreaterThan(0);
      if (rows.length >= 100) expect(new Set(rows.map((row) => row.imbw).filter((x) => x === x)).size).toBeGreaterThan(10);
      if (rows.length >= 600) expect(res.events.length).toBeGreaterThanOrEqual(3);
    }, 120_000);
  }
});
