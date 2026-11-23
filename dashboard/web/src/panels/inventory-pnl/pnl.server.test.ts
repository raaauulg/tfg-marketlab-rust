// The P&L table against what the server sends: the recordings of `protocol/fixtures/` were written by the
// server from real sessions of the model. The group rows are recomputed by hand from the raw account columns
// (`slow.acct`, asset units). The accounts and the tape (lots and tick·lot) are two independent records of the
// same trades, and the table adds both (the groups from the accounts, the initial liquidity from the tape), so
// a mistake of units would leave a gap of the size of the traded volume. What is left instead is what the
// simulator itself charged: the model's exchange takes its fees from the balances (the buyer pays in the base
// asset, the seller in the quote; 0 to 10 bp by group in `configs/c99h1/c99h1.yaml`), so with the zero schedule
// the table adds up to minus those fees, between 0 and 10 bp of what the groups bought and sold; with any other
// schedule, to that minus the schedule's own fees.
// Without the directory the tests are skipped.

import { describe, expect, it } from "vitest";
import { FEE_SCHEDULE_IDS, FEE_SCHEDULES, feesOn } from "../../core/agents";
import type { FrameMessage, SlowBlock } from "../../core/protocol";
import { decodeMessage } from "../../core/protocol";
import { bufferSource } from "../../core/recording/bytes";
import { RecordingReader } from "../../core/recording/reader";
import { FeedStore } from "../../core/store";
import { pnlTable } from "./pnl";
import { trackerOf } from "./tracker";

interface FileSystem {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const DIRECTORY = env.MLF_FIXTURES ?? new URL("../../../../protocol/fixtures/", import.meta.url).pathname;
const recordings = fs.existsSync(DIRECTORY) ? fs.readdirSync(DIRECTORY).filter((name) => name.endsWith(".mlrec")).sort() : [];

type Acct = NonNullable<SlowBlock["acct"]>;

/** Highest fee rate of the model (10 bp). */
const MAX_RATE = 10 / 1e4;

interface Volume {
  /** Base bought and quote received by the groups (the agents, not the initial liquidity or the desk), in asset units. */
  baseBought: number;
  quoteReceived: number;
}

async function replay(name: string): Promise<{ store: FeedStore; first: Acct; last: Acct; seededTrades: number; volume: Volume }> {
  const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(DIRECTORY + name))));
  const feed = reader.hello.session.feeds[0];
  const store = new FeedStore(feed, reader.quantumNs, { historyQuanta: 1 << 16, depth: false });
  trackerOf(store);
  let first: Acct | null = null;
  let last: Acct | null = null;
  let seededTrades = 0;
  const volume: Volume = { baseBought: 0, quoteReceived: 0 };
  const isAgent = (g: number) => g < 253;
  for (let index = 0; index < reader.chunks.length; index++) {
    for (const bytes of await reader.chunk(index)) {
      const message = decodeMessage(bytes);
      if (message.t !== "f") continue;
      const frame = message as FrameMessage;
      store.applyFrame(frame, 0);
      const tr = frame.tr;
      if (tr) {
        for (let i = 0; i < tr.q.length; i++) {
          if (tr.mg[i] === 254) seededTrades++;
          const base = tr.q[i] * feed.lot_size;
          const quote = (feed.price_base + tr.p[i]) * feed.tick_size * base;
          const [buyer, seller] = tr.a[i] > 0 ? [tr.tg[i], tr.mg[i]] : [tr.mg[i], tr.tg[i]];
          if (isAgent(buyer)) volume.baseBought += base;
          if (isAgent(seller)) volume.quoteReceived += quote;
        }
      }
      const acct = frame.slow?.acct;
      if (acct) {
        first ??= acct;
        last = acct;
      }
    }
  }
  if (!first || !last) throw new Error(`${name} has no account block`);
  return { store, first, last, seededTrades, volume };
}

describe.skipIf(recordings.length === 0)("P&L against the server's accounts", () => {
  for (const name of recordings) {
    it(`closes the books of ${name} up to the simulator's own fees, in asset units`, async () => {
      const { store, first, last, seededTrades, volume } = await replay(name);
      const agents = store.agents!;
      const tracker = trackerOf(store);
      expect(tracker.complete).toBe(true);
      const mid = agents.accounts.mid.last();
      // The mid is a price in USDT per BTC (tens of thousands), not a tick count (millions).
      expect(mid).toBeGreaterThan(1_000);
      expect(mid).toBeLessThan(1_000_000);
      for (const id of FEE_SCHEDULE_IDS) {
        const schedule = FEE_SCHEDULES[id];
        const table = pnlTable(agents, tracker, schedule);
        expect(table.seededKnown).toBe(true);
        // Each group, by hand from the raw columns of the first and the last block.
        for (const group of agents.groups) {
          let inventory = 0;
          let cash = 0;
          let maker = 0;
          let taker = 0;
          for (let agent = group.firstAgent; agent < group.firstAgent + group.count; agent++) {
            inventory += last.base[agent] - first.base[agent];
            cash += last.quote[agent] - first.quote[agent];
            maker += last.mkr[agent] - first.mkr[agent];
            taker += last.tkr[agent] - first.tkr[agent];
          }
          const row = table.rows.find((candidate) => candidate.key === group.name)!;
          const fees = feesOn(schedule, maker, taker);
          expect(row.inventory).toBeCloseTo(inventory, 9);
          expect(row.fees).toBeCloseTo(fees, 6);
          expect(row.pnl, `${id} ${group.name}`).toBeCloseTo(cash + inventory * mid - fees, 6);
        }
        // The accounts of the groups and the tape of the initial liquidity add up, but for the fees the
        // simulator took: in base from the buyers, in quote (part of the cash) from the sellers.
        const baseFees = -table.inventory;
        expect(baseFees, id).toBeGreaterThanOrEqual(-1e-12);
        expect(baseFees, id).toBeLessThanOrEqual(MAX_RATE * volume.baseBought + 1e-12);
        const charged = -(table.pnl + table.fees);
        expect(charged, id).toBeGreaterThanOrEqual(baseFees * mid - 1e-6);
        expect(charged, id).toBeLessThanOrEqual(MAX_RATE * (volume.baseBought * mid + volume.quoteReceived) + 1e-6);
        // The same total under every schedule: the schedules only add their own fees.
        const zero = pnlTable(agents, tracker, FEE_SCHEDULES.zero);
        expect(table.pnl + table.fees, id).toBeCloseTo(zero.pnl, 6);
      }
      const retail = pnlTable(agents, tracker, FEE_SCHEDULES.retail);
      expect(retail.fees).toBeGreaterThan(0);
      if (seededTrades > 0) expect(retail.rows.find((row) => row.kind === "seeded")!.inventory).not.toBe(0);
    });
  }
});
