// The P&L table against what the server sends: the recordings of `protocol/fixtures/` and of `__fixtures__/`
// were written by the server from real sessions of the model (the latter, `marketlab-dash record --preset
// sintetico --seed 1 --duration 20s --seats 1`, with the desk buying 20 000 lots at 4 s and selling 8 000 at 11 s:
// its seat holds 10^7 BTC, so its balances are where the rounding of the account blocks shows). The group rows are recomputed by hand from the raw account columns
// (`slow.acct`, asset units). The accounts and the tape (lots and tick·lot) are two independent records of the
// same trades, and the table adds both (the groups from the accounts, the initial liquidity from the tape), so
// a mistake of units would leave a gap of the size of the traded volume.
//
// The model's exchange takes its fees from the balances (the buyer pays in the base asset, the seller in the
// quote; 0 to 10 bp by group in `configs/c99h1/c99h1.yaml`), and the server sends each agent's cumulative fees
// per asset (`acct.feeq`, `acct.feeb`). The tape gives those fees a second time, group by group: what the trades
// moved minus what the balances moved. With them the books close to the cent under every schedule, with no
// remainder: the inventories add up to minus the base taken as fees, and the P&L to minus the fees of the
// schedule (under "model", the quote taken plus the base taken valued at the mid).
// Without the directory the tests are skipped.

import { describe, expect, it } from "vitest";
import { FEE_SCHEDULE_IDS, FEE_SCHEDULES, feesOn } from "../../core/agents";
import { GROUP_OWN_DESK, type FrameMessage, type SlowBlock } from "../../core/protocol";
import { decodeMessage } from "../../core/protocol";
import { bufferSource } from "../../core/recording/bytes";
import { RecordingReader } from "../../core/recording/reader";
import { FeedStore } from "../../core/store";
import { booksClose, pnlTable } from "./pnl";
import { trackerOf } from "./tracker";

interface FileSystem {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const DIRECTORIES = env.MLF_FIXTURES
  ? [env.MLF_FIXTURES.endsWith("/") ? env.MLF_FIXTURES : `${env.MLF_FIXTURES}/`]
  : [new URL("../../../../protocol/fixtures/", import.meta.url).pathname, new URL("./__fixtures__/", import.meta.url).pathname];
const recordings = DIRECTORIES.flatMap((directory) =>
  fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith(".mlrec")).sort().map((name) => directory + name) : [],
);

type Acct = NonNullable<SlowBlock["acct"]>;

/** Highest fee rate of the model (10 bp). */
const MAX_RATE = 10 / 1e4;
/** One cent, in quote units. */
const CENT = 0.01;
/**
 * Rounding allowed for a sum of differences of account columns, against the magnitude of the values subtracted:
 * each f64 sent is off by up to half an ulp (EPSILON / 2 of its size) and every subtraction, product and addition
 * rounds once more; four EPSILON of the magnitude covers them with margin.
 */
const ROUNDING = 4 * Number.EPSILON;

/** What the tape says a group did, in asset units: base and cash moved, and base bought. */
interface Flow {
  base: number;
  cash: number;
  bought: number;
}

const noFlow = (): Flow => ({ base: 0, cash: 0, bought: 0 });

async function replay(path: string): Promise<{ store: FeedStore; first: Acct; last: Acct; seededTrades: number; flows: Map<number, Flow> }> {
  const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(path))));
  const feed = reader.hello.session.feeds[0];
  const store = new FeedStore(feed, reader.quantumNs, { historyQuanta: 1 << 16, depth: false });
  trackerOf(store);
  let first: Acct | null = null;
  let last: Acct | null = null;
  let seededTrades = 0;
  // Per group: the flows since the first account block, and those still pending the next block.
  const flows = new Map<number, Flow>();
  let pending = new Map<number, Flow>();
  const add = (into: Map<number, Flow>, g: number, base: number, cash: number) => {
    const flow = into.get(g) ?? noFlow();
    flow.base += base;
    flow.cash += cash;
    if (base > 0) flow.bought += base;
    into.set(g, flow);
  };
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
          const price = (feed.price_base + tr.p[i]) * feed.tick_size;
          const [buyer, seller] = tr.a[i] > 0 ? [tr.tg[i], tr.mg[i]] : [tr.mg[i], tr.tg[i]];
          add(pending, buyer, base, -base * price);
          add(pending, seller, -base, base * price);
        }
      }
      const acct = frame.slow?.acct;
      if (acct) {
        // The trades of a frame happened before its account block.
        if (first) {
          for (const [g, flow] of pending) {
            const total = flows.get(g) ?? noFlow();
            total.base += flow.base;
            total.cash += flow.cash;
            total.bought += flow.bought;
            flows.set(g, total);
          }
        }
        pending = new Map();
        first ??= acct;
        last = acct;
      }
    }
  }
  if (!first || !last) throw new Error(`${name} has no account block`);
  return { store, first, last, seededTrades, flows };
}

describe.skipIf(recordings.length === 0)("P&L against the server's accounts", () => {
  for (const path of recordings) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    it(`closes the books of ${name} to the cent under every schedule, with no remainder`, async () => {
      const { store, first, last, seededTrades, flows } = await replay(path);
      const agents = store.agents!;
      const tracker = trackerOf(store);
      expect(tracker.complete).toBe(true);
      expect(agents.accounts.hasFee).toBe(true);
      expect(first.feeq).toBeDefined();
      expect(first.feeb).toBeDefined();
      const mid = agents.accounts.mid.last();
      // The mid is a price in USDT per BTC (tens of thousands), not a tick count (millions).
      expect(mid).toBeGreaterThan(1_000);
      expect(mid).toBeLessThan(1_000_000);

      // Each group, and the desk (the seats follow the population), by hand from the raw columns, and its fees a
      // second time from the tape.
      interface Group {
        name: string;
        g: number;
        from: number;
        to: number;
        inventory: number;
        cash: number;
        maker: number;
        taker: number;
        feeq: number;
        feeb: number;
        /** Size of the values subtracted, in base and in quote units (for the rounding). */
        baseSize: number;
        quoteSize: number;
      }
      const population = agents.groups.reduce((max, group) => Math.max(max, group.firstAgent + group.count), 0);
      const parts = agents.groups.map((group) => ({ name: group.name, g: group.g, from: group.firstAgent, to: group.firstAgent + group.count }));
      const deskTraded = flows.has(GROUP_OWN_DESK);
      if (last.quote.length > population) parts.push({ name: "desk", g: GROUP_OWN_DESK, from: population, to: last.quote.length });
      const groups: Group[] = [];
      let quoteFees = 0;
      let baseFees = 0;
      let baseSize = 0;
      let quoteSize = 0;
      for (const part of parts) {
        const sums: Group = { ...part, inventory: 0, cash: 0, maker: 0, taker: 0, feeq: 0, feeb: 0, baseSize: 0, quoteSize: 0 };
        for (let agent = part.from; agent < part.to; agent++) {
          sums.baseSize += Math.abs(last.base[agent]) + Math.abs(first.base[agent]);
          sums.quoteSize += Math.abs(last.quote[agent]) + Math.abs(first.quote[agent]);
          sums.inventory += last.base[agent] - first.base[agent];
          sums.cash += last.quote[agent] - first.quote[agent];
          sums.maker += last.mkr[agent] - first.mkr[agent];
          sums.taker += last.tkr[agent] - first.tkr[agent];
          sums.feeq += last.feeq![agent] - first.feeq![agent];
          sums.feeb += last.feeb![agent] - first.feeb![agent];
        }
        groups.push(sums);
        const flow = flows.get(part.g) ?? noFlow();
        // What the trades moved minus what the balances moved: the fees, in quote and in base, which the
        // server sends as they are.
        const quoteFee = flow.cash - sums.cash;
        const baseFee = flow.base - sums.inventory;
        const baseRounding = 1e-12 + ROUNDING * sums.baseSize;
        expect(baseFee, part.name).toBeLessThanOrEqual(MAX_RATE * flow.bought + baseRounding);
        expect(Math.abs(sums.feeq - quoteFee), part.name).toBeLessThan(1e-6 + ROUNDING * sums.quoteSize);
        expect(Math.abs(sums.feeb - baseFee), part.name).toBeLessThan(baseRounding);
        quoteFees += sums.feeq;
        baseFees += sums.feeb;
        baseSize += sums.baseSize;
        quoteSize += sums.quoteSize;
      }
      if (deskTraded) expect(groups.find((group) => group.name === "desk")?.feeb, "desk").toBeGreaterThan(0);
      expect(quoteFees).toBeGreaterThan(0);
      expect(baseFees).toBeGreaterThan(0);

      let largest = 0;
      for (const id of FEE_SCHEDULE_IDS) {
        const schedule = FEE_SCHEDULES[id];
        const table = pnlTable(agents, tracker, schedule);
        expect(table.seededKnown).toBe(true);
        expect(table.modelFees).toBe(true);
        expect(table.rows.some((row) => row.kind === "desk"), id).toBe(deskTraded);
        for (const group of groups) {
          const row = table.rows.find((candidate) => candidate.key === group.name);
          if (!row && group.name === "desk" && !deskTraded) continue;
          if (!row) throw new Error(`no row for ${group.name}`);
          const model = group.feeq + group.feeb * mid;
          const fees = schedule.model ? model : feesOn(schedule, group.maker, group.taker);
          expect(row.inventory).toBeCloseTo(group.inventory, 9);
          expect(row.fees, `${id} ${group.name}`).toBeCloseTo(fees, 6);
          // quote + feeq + (base + feeb)·mid − S, from the first block (under "model", the balances as they are).
          expect(row.pnl, `${id} ${group.name}`).toBeCloseTo(group.cash + group.inventory * mid + model - fees, 6);
        }
        // The inventories lack exactly the base the exchange took from the groups, and the P&L exactly the fees
        // of the schedule: no remainder, to the cent.
        expect(Math.abs(table.inventory + baseFees), id).toBeLessThan(1e-12 + ROUNDING * baseSize);
        expect(table.feeBase, id).toBeCloseTo(baseFees, 12);
        expect(Math.abs(table.pnl + table.fees), id).toBeLessThan(CENT / 100);
        largest = Math.max(largest, Math.abs(table.pnl + table.fees));
        expect(booksClose(table), id).toBe(true);
      }
      // Under "model" the market loses the quote taken plus the base taken valued at the mid.
      const model = pnlTable(agents, tracker, FEE_SCHEDULES.model);
      expect(Math.abs(model.pnl + quoteFees + baseFees * mid)).toBeLessThan(CENT / 100);
      expect(Math.abs(model.fees - (quoteFees + baseFees * mid))).toBeLessThan(CENT / 100);

      const retail = pnlTable(agents, tracker, FEE_SCHEDULES.retail);
      expect(retail.fees).toBeGreaterThan(0);
      if (seededTrades > 0) expect(retail.rows.find((row) => row.kind === "seeded")!.inventory).not.toBe(0);
      if (env.MLF_REPORT) console.log(JSON.stringify({ name, quoteFees, baseFees, mid, pnl: model.pnl, largest, baseSize, quoteSize }));
    });
  }
});
