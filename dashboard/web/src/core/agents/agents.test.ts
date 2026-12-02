import { describe, expect, it } from "vitest";
import {
  decodeMessage,
  EMPTY_PRICE,
  encodeMessage,
  GROUP_OWN_DESK,
  GROUP_SEEDED,
  NO_GROUP,
  latencyBin,
  LATENCY_TO_AGENT,
  LATENCY_TO_EXCHANGE,
  type FeedDescription,
  type FrameMessage,
  type SlowBlock,
} from "../protocol";
import { SyntheticMarket } from "../sources/syntheticMarket";
import { FeedStore } from "../store";
import { TradeRing } from "../store/trades";
import {
  AccountSeries,
  AgentStore,
  DeskState,
  FAMILIES,
  FEE_SCHEDULE_IDS,
  FEE_SCHEDULES,
  familyOfGroup,
  familyToken,
  feesOn,
  FlowRing,
  groupSlot,
  LatencyHistograms,
  LiquidityOwners,
  OWNER_SLOT_OTHER,
  OWNER_SLOT_SEEDED,
  OWNER_SLOTS,
  slotGroupId,
  TakerVolume,
  type AgentGroup,
} from "./index";

const viaWire = (frame: FrameMessage): FrameMessage => decodeMessage(encodeMessage(frame)) as FrameMessage;

function feed(groups: Array<[string, number]>): FeedDescription {
  let first = 0;
  return {
    feed: 0,
    label: "test",
    source: "sim",
    symbol: "BTCUSDT",
    tick_size: 0.01,
    lot_size: 0.00001,
    price_base: 1000,
    caps: { interactive: false, groups: true, order_counts: true, l3: true, accounts: true, reference: true, hashes: true },
    groups: groups.map(([name, count], g) => {
      const group = { g, name, kind: name, count, first_agent: first, latency: { inbound: 0, outbound: 0 } };
      first += count;
      return group;
    }),
    window: { label: "test" },
  };
}

function groupsOf(description: FeedDescription): AgentGroup[] {
  return [...new AgentStore(description, { historyQuanta: 8, accountBlocks: 8 }).groups];
}

describe("families and fees", () => {
  it("maps the groups of the model to their family and its colour token", () => {
    expect(["zi", "qj", "mm", "mmq", "noise", "tf", "fund", "rs", "arb"].map(familyOfGroup)).toEqual([
      "background", "background", "makers", "makers", "noise", "noise", "perp", "perp", "perp",
    ]);
    expect(familyOfGroup("unknown")).toBeNull();
    expect(FAMILIES.map(familyToken)).toEqual(["--fam-1", "--fam-2", "--fam-3", "--fam-4", "--fam-own"]);
  });

  it("charges maker and taker notional in basis points", () => {
    expect(feesOn(FEE_SCHEDULES.retail, 1e6, 2e6)).toBeCloseTo(3000, 9);
    expect(feesOn(FEE_SCHEDULES.vip9, 1e6, 2e6)).toBeCloseTo(110 + 460, 9);
    expect(feesOn(FEE_SCHEDULES.lp_rebate, 1e6, 2e6)).toBeCloseTo(-80 + 460, 9);
    expect(feesOn(FEE_SCHEDULES.zero, 1e6, 2e6)).toBe(0);
  });
});

describe("FlowRing", () => {
  it("keeps the counts per quantum, group and kind, and forgets the oldest quanta", () => {
    const ring = new FlowRing(4, 3);
    for (let q = 0; q < 6; q++) {
      ring.push({
        endNs: 0,
        tradeFrom: 0,
        tradeTo: 0,
        slow: null,
        flowCount: (group, kind) => (group === 1 ? (kind === 0 ? q : kind === 2 ? 100_000 : 0) : group === 2 && kind === 1 ? 1 : 0),
      });
    }
    expect(ring.total).toBe(6);
    expect(ring.first).toBe(2);
    expect(ring.at(5, 1, 0)).toBe(5);
    expect(ring.at(1, 1, 0)).toBe(0); // no longer retained
    expect(ring.at(3, 1, 2)).toBe(65_535); // saturated
    expect(ring.at(3, -1, 1)).toBe(1);
    expect(ring.at(3, 2, -1)).toBe(1);
    expect(ring.sum(0, 100, 1, 0)).toBe(2 + 3 + 4 + 5);
    expect(ring.sum(4, 6, -1, 1)).toBe(2);
    expect([...ring.series(1, 6, 1, 0)]).toEqual([0, 2, 3, 4, 5]);
    ring.clear();
    expect(ring.sum(0, 100, -1, -1)).toBe(0);
  });
});

describe("TakerVolume", () => {
  function ringOf(rows: Array<{ ts: number; q: number; a: number; tg: number; mg: number }>): TradeRing {
    const ring = new TradeRing(16);
    ring.append({
      ts: Float64Array.from(rows, (row) => row.ts),
      p: new Int32Array(rows.length),
      q: Float64Array.from(rows, (row) => row.q),
      a: Int8Array.from(rows, (row) => row.a),
      tg: Uint8Array.from(rows, (row) => row.tg),
      mg: Uint8Array.from(rows, (row) => row.mg),
      pb: new Int32Array(rows.length),
      pa: new Int32Array(rows.length),
      fl: new Uint8Array(rows.length),
    });
    return ring;
  }

  it("adds up the aggressor volume by group and the taker × maker matrix", () => {
    const trades = ringOf([
      { ts: 10, q: 5, a: 1, tg: 0, mg: 1 },
      { ts: 20, q: 7, a: -1, tg: 0, mg: 2 },
      { ts: 30, q: 2, a: 1, tg: 2, mg: 1 },
      { ts: 40, q: 9, a: 1, tg: 255, mg: 255 }, // a feed without groups
      { ts: 50, q: 4, a: -1, tg: 1, mg: 0 },
    ]);
    const volume = new TakerVolume(8, 3);
    volume.push(trades, 0, 3);
    volume.push(trades, 3, 3); // a quantum without trades
    volume.push(trades, 3, 5);
    expect(volume.total).toBe(3);
    expect(volume.at(0, 0, 1)).toBe(5);
    expect(volume.at(0, 0, -1)).toBe(7);
    expect(volume.at(0, 0, 0)).toBe(12);
    expect(volume.at(1, 0, 0)).toBe(0);
    expect(volume.at(2, 1, -1)).toBe(4);
    expect(volume.sum(0, 3, 0)).toEqual([5, 7]);
    expect([...volume.cumulative.subarray(0, 6)]).toEqual([5, 7, 0, 4, 2, 0]);
    // The trade without groups lands in the slot of the unknown group.
    expect(volume.at(2, NO_GROUP, 1)).toBe(9);
    expect(volume.unattributed).toBe(9);
    // Rows are takers, columns makers.
    // The 3 × 3 block of the groups of the feed (the reserved slots follow).
    const groupsBlock = (matrix: Float64Array): number[] =>
      [0, 1, 2].flatMap((taker) => [...matrix.subarray(taker * volume.slots, taker * volume.slots + 3)]);
    expect(groupsBlock(volume.matrix)).toEqual([0, 5, 7, 4, 0, 0, 0, 2, 0]);
    expect(groupsBlock(volume.matrixTrades)).toEqual([0, 1, 1, 1, 0, 0, 0, 1, 0]);
    expect(groupsBlock(volume.matrixBetween(trades, 20, 50))).toEqual([0, 0, 7, 0, 0, 0, 0, 2, 0]);
    expect([...volume.matrixBetween(trades, 0, 1e9)]).toEqual([...volume.matrix]);
  });
});

describe("AccountSeries", () => {
  it("turns the balances into inventory and profit and loss per group, under each fee schedule", () => {
    const description = feed([["mm", 2], ["zi", 1]]);
    const series = new AccountSeries(groupsOf(description), 2, 8);
    const block = (
      quote: number[],
      base: number[],
      mkr: number[],
      tkr: number[],
      fee?: { q: number[]; b: number[] },
    ): NonNullable<SlowBlock["acct"]> => ({
      quote: Float64Array.from(quote),
      base: Float64Array.from(base),
      mkr: Float64Array.from(mkr),
      tkr: Float64Array.from(tkr),
      ...(fee ? { feeq: Float64Array.from(fee.q), feeb: Float64Array.from(fee.b) } : {}),
    });
    const none = { q: [0, 0, 0], b: [0, 0, 0] };
    // Baseline: whatever the agents start with.
    series.push(block([1000, 2000, 500], [10, 20, 30], [0, 0, 0], [0, 0, 0], none), 1, 100);
    // The two market makers sold 3 lots at 101 to the zi agent, as makers; the simulator charged no fee.
    series.push(block([1101, 2202, 197], [9, 18, 33], [101, 202, 0], [0, 0, 303], none), 2, 102);
    expect(series.hasFee).toBe(true);
    expect(series.total).toBe(2);
    expect([...series.t.tail(2)]).toEqual([1, 2]);
    expect(series.inventoryAt(0, 0)).toBe(0);
    expect(series.inventoryAt(0, 1)).toBe(-3);
    expect(series.inventoryAt(1, 1)).toBe(3);
    expect(series.inventoryAt(-1, 1)).toBe(0);
    // Makers: +303 of cash, short 3 lots marked at 102.
    expect(series.pnl(0, 1, FEE_SCHEDULES.zero)).toBe(303 - 3 * 102);
    expect(series.pnl(1, 1, FEE_SCHEDULES.zero)).toBe(-303 + 3 * 102);
    expect(series.pnl([0, 1], 1, FEE_SCHEDULES.zero)).toBe(0);
    expect(series.pnl(0, 1, FEE_SCHEDULES.retail)).toBeCloseTo(-3 - 0.303, 9);
    expect(series.pnl(0, 1, FEE_SCHEDULES.lp_rebate)).toBeCloseTo(-3 + 0.02424, 9);
    expect(series.pnl(1, 1, FEE_SCHEDULES.vip9)).toBeCloseTo(3 - 0.06969, 9);
    expect(series.feesAt(-1, 1, FEE_SCHEDULES.retail)).toBeCloseTo(0.606, 9);
    expect([...series.pnlSeries(0, FEE_SCHEDULES.zero, 0, 2)]).toEqual([0, -3]);
    expect([...series.inventorySeries(1, 0, 2)]).toEqual([0, 3]);
    expect(series.pnl(0, 5, FEE_SCHEDULES.zero)).toBeNaN();
    // The model's schedule reads the balances as they are; its fees are those the simulator charged (none).
    expect(series.pnl(0, 1, FEE_SCHEDULES.model)).toBe(303 - 3 * 102);
    expect(series.feesAt(-1, 1, FEE_SCHEDULES.model)).toBe(0);
    // A third block where the simulator charged 0.3 to the makers (inside their quote) and 0.01 base to zi:
    // the model's P&L pays them, an accounting schedule gives them back and takes its own. The base fee is
    // valued at the mid of the block, 102.
    series.push(
      block([1101 - 0.1, 2202 - 0.2, 197], [9, 18, 33 - 0.01], [101, 202, 0], [0, 0, 303], { q: [0.1, 0.2, 0], b: [0, 0, 0.01] }),
      3,
      102,
    );
    expect(series.feesAt(0, 2, FEE_SCHEDULES.model)).toBeCloseTo(0.3, 12);
    expect(series.feesAt(1, 2, FEE_SCHEDULES.model)).toBeCloseTo(1.02, 12);
    expect(series.feeBaseAt(-1, 2)).toBeCloseTo(0.01, 12);
    // Over the whole market: the inventories lack the base kept, the P&L the fees of the schedule, exactly.
    expect(series.inventoryAt(-1, 2)).toBeCloseTo(-0.01, 12);
    for (const id of FEE_SCHEDULE_IDS) {
      const schedule = FEE_SCHEDULES[id];
      expect(series.pnl(-1, 2, schedule) + series.feesAt(-1, 2, schedule), id).toBeCloseTo(0, 9);
    }
    expect(series.pnl(0, 2, FEE_SCHEDULES.model)).toBeCloseTo(303 - 3 * 102 - 0.3, 9);
    expect(series.pnl(1, 2, FEE_SCHEDULES.model)).toBeCloseTo(-303 + 3 * 102 - 0.01 * 102, 9);
    expect(series.pnl(0, 2, FEE_SCHEDULES.retail)).toBeCloseTo(-3 - 0.303, 9);
    expect(series.pnl(1, 2, FEE_SCHEDULES.zero)).toBeCloseTo(3 - 0.01 * 102 + 1.02, 9);
    series.clear();
    expect(series.hasFee).toBe(false);
    expect(series.total).toBe(0);
    // After a clear the next block is the new baseline.
    series.push(block([1, 1, 1], [5, 5, 5], [0, 0, 0], [0, 0, 0]), 9, 100);
    expect(series.inventoryAt(0, 0)).toBe(0);
    // Without the model's fees only the model's schedule can be read.
    expect(series.hasFee).toBe(false);
    expect(series.pnl(0, 0, FEE_SCHEDULES.model)).toBe(0);
    expect(series.feesAt(0, 0, FEE_SCHEDULES.model)).toBeNaN();
    expect(series.pnl(0, 0, FEE_SCHEDULES.retail)).toBeNaN();
  });
});

describe("reserved group ids", () => {
  it("keeps the own desk, the seeded liquidity and unknown groups in slots of their own", () => {
    expect(groupSlot(2, 3)).toBe(2);
    expect(groupSlot(GROUP_OWN_DESK, 3)).toBe(3);
    expect(groupSlot(GROUP_SEEDED, 3)).toBe(4);
    expect(groupSlot(NO_GROUP, 3)).toBe(5);
    expect(groupSlot(7, 3)).toBe(-1);
    expect(slotGroupId(4, 3)).toBe(GROUP_SEEDED);

    const ring = new FlowRing(4, 3);
    ring.push({ endNs: 0, tradeFrom: 0, tradeTo: 0, slow: null, flowCount: (group, kind) => (group === GROUP_OWN_DESK && kind === 3 ? 2 : group === 0 ? 1 : 0) });
    expect(ring.at(0, GROUP_OWN_DESK, 3)).toBe(2);
    expect(ring.at(0, -1, -1)).toBe(2 + 4);

    const trades = new TradeRing(8);
    trades.append({
      ts: Float64Array.of(1, 2, 3),
      p: new Int32Array(3),
      q: Float64Array.of(4, 5, 6),
      a: Int8Array.of(1, -1, 1),
      tg: Uint8Array.of(GROUP_OWN_DESK, 1, NO_GROUP),
      mg: Uint8Array.of(GROUP_SEEDED, GROUP_OWN_DESK, NO_GROUP),
      pb: Int32Array.of(0, EMPTY_PRICE, 0),
      pa: new Int32Array(3),
      fl: Uint8Array.of(1, 0, 0),
    });
    const volume = new TakerVolume(4, 3);
    volume.push(trades, 0, 3);
    expect(volume.at(0, GROUP_OWN_DESK, 1)).toBe(4);
    expect(volume.at(0, NO_GROUP, 0)).toBe(6);
    expect(volume.unattributed).toBe(6);
    expect(volume.matrix[groupSlot(GROUP_OWN_DESK, 3) * volume.slots + groupSlot(GROUP_SEEDED, 3)]).toBe(4);
    expect(volume.matrix[1 * volume.slots + groupSlot(GROUP_OWN_DESK, 3)]).toBe(5);

    const owners = new LiquidityOwners(groupsOf(feed([["mm", 2], ["zi", 1]])), 2);
    owners.set({ s: Int8Array.of(1, 1, 1, 1), p: Int32Array.of(5, 5, 5, 5), g: Uint8Array.of(0, GROUP_OWN_DESK, GROUP_SEEDED, NO_GROUP), q: Float64Array.of(1, 2, 3, 4) }, 1);
    const byFamily = new Float64Array(OWNER_SLOTS);
    expect(owners.familiesAt(1, 5, byFamily)).toBe(true);
    expect(byFamily[FAMILIES.indexOf("makers")]).toBe(1);
    expect(byFamily[FAMILIES.indexOf("own")]).toBe(2);
    expect(byFamily[OWNER_SLOT_SEEDED]).toBe(3);
    expect(byFamily[OWNER_SLOT_OTHER]).toBe(4);
  });
});

describe("LatencyHistograms", () => {
  const lat = (rows: Array<[number, number, number, number]>): NonNullable<SlowBlock["lat"]> => ({
    g: Uint8Array.from(rows, (row) => row[0]),
    dir: Uint8Array.from(rows, (row) => row[1]),
    bin: Uint8Array.from(rows, (row) => row[2]),
    c: Uint32Array.from(rows, (row) => row[3]),
  });

  it("accumulates per group and direction, with a window of recent blocks", () => {
    const hist = new LatencyHistograms(2, 2);
    const twoMs = latencyBin(2e6);
    const fiftyMs = latencyBin(50e6);
    hist.add(lat([[0, LATENCY_TO_AGENT, twoMs, 10], [1, LATENCY_TO_EXCHANGE, fiftyMs, 4]]));
    hist.add(lat([[0, LATENCY_TO_AGENT, twoMs, 5], [0, LATENCY_TO_AGENT, twoMs + 1, 5], [7, 0, 3, 2]]));
    hist.add(lat([[0, LATENCY_TO_AGENT, twoMs + 2, 1]]));
    expect(hist.count(0, LATENCY_TO_AGENT)).toBe(21);
    expect(hist.count(0, LATENCY_TO_AGENT, "recent")).toBe(11); // the first block left the window
    expect(hist.count(1, LATENCY_TO_EXCHANGE)).toBe(4);
    expect(hist.count(1, LATENCY_TO_EXCHANGE, "recent")).toBe(0);
    expect(hist.count(1, LATENCY_TO_AGENT)).toBe(0);
    expect(hist.dropped).toBe(2);
    expect(hist.histogram(0, LATENCY_TO_AGENT)[twoMs]).toBe(15);
    // The median of group 0 lies in the bin of 2 ms.
    const median = hist.quantileNs(0, LATENCY_TO_AGENT, 0.5);
    expect(latencyBin(median)).toBe(twoMs);
    expect(hist.quantileNs(0, LATENCY_TO_AGENT, 1)).toBeGreaterThan(median);
    expect(hist.quantileNs(1, LATENCY_TO_AGENT, 0.5)).toBeNaN();
    hist.clear();
    expect(hist.count(0, LATENCY_TO_AGENT)).toBe(0);
    expect(hist.count(0, LATENCY_TO_AGENT, "recent")).toBe(0);
  });
});

describe("LiquidityOwners", () => {
  it("answers who holds a level, by group and by family", () => {
    const description = feed([["zi", 1], ["mm", 1], ["mmq", 1], ["other", 1]]);
    const owners = new LiquidityOwners(groupsOf(description), 4);
    owners.set(
      {
        s: Int8Array.of(1, 1, 1, -1, -1),
        p: Int32Array.of(-5, -5, -5, -4, -4),
        g: Uint8Array.of(1, 2, 0, 3, 1),
        q: Float64Array.of(10, 20, 5, 7, 3),
      },
      1e9,
    );
    expect(owners.size).toBe(2);
    expect(owners.atNs).toBe(1e9);
    const byGroup = new Float64Array(4);
    expect(owners.groupsAt(1, -5, byGroup)).toBe(true);
    expect([...byGroup]).toEqual([5, 10, 20, 0]);
    const byFamily = new Float64Array(FAMILIES.length + 1);
    expect(owners.familiesAt(1, -5, byFamily)).toBe(true);
    // background, makers, noise, perp, own, no family
    expect([...byFamily]).toEqual([5, 30, 0, 0, 0, 0]);
    expect(owners.familiesAt(-1, -4, byFamily)).toBe(true);
    expect([...byFamily]).toEqual([0, 3, 0, 0, 0, 7]);
    // The same price on the other side is another level.
    expect(owners.familiesAt(-1, -5, byFamily)).toBe(false);
    owners.set({ s: Int8Array.of(1), p: Int32Array.of(-6), g: Uint8Array.of(0), q: Float64Array.of(1) }, 2e9);
    expect(owners.groupsAt(1, -5, byGroup)).toBe(false);
    expect(owners.size).toBe(1);
  });
});

describe("DeskState", () => {
  it("keeps the latest state of every seat and a history of position and cash", () => {
    const desk = new DeskState(8);
    desk.set([{ seat: 0, pos: 12, cash: -1200, open: [{ cid: "a", side: 1, price: 100, qty: 3 }], reports: [] }], 1);
    desk.set([{ seat: 0, pos: Float64Array.of(12, 15), cash: Float64Array.of(-1500) }, { seat: "b" }], 2);
    expect(desk.seats.map((seat) => seat.seat)).toEqual(["0", "b"]);
    expect(desk.seat("0")).toMatchObject({ position: 15, cash: -1500, open: [], reports: [] });
    expect(desk.seat("b")!.position).toBeNaN();
    expect([...desk.historyOf("0")!.position.tail(2)]).toEqual([12, 15]);
    expect([...desk.historyOf("0")!.t.tail(2)]).toEqual([1, 2]);
    expect(desk.historyOf("zzz")).toBeNull();
  });
});

describe("AgentStore fed by a FeedStore", () => {
  it("fills every store from the frames of the synthetic market", () => {
    const market = new SyntheticMarket({ seed: 12 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    const agents = store.agents!;
    expect(agents.groups.length).toBe(9);
    expect(agents.groupsOfFamily("perp").map((g) => agents.group(g)!.name)).toEqual(["fund", "rs", "arb"]);
    expect(agents.group("mmq")!.family).toBe("makers");

    const flow = new Map<string, number>();
    let lots = 0;
    for (let i = 0; i < 80; i++) {
      const frame = market.nextFrame(5);
      for (let j = 0; j < frame.flow!.c.length; j++) {
        const key = `${frame.flow!.g[j]}:${frame.flow!.kind[j]}`;
        flow.set(key, (flow.get(key) ?? 0) + frame.flow!.c[j]);
      }
      for (const q of frame.tr!.q) lots += q;
      store.applyFrame(viaWire(frame), 0);
    }
    const quanta = 400;
    expect(agents.flow.total).toBe(quanta);
    expect(agents.takers.total).toBe(quanta);
    for (const [key, count] of flow) {
      const [g, kind] = key.split(":").map(Number);
      expect(agents.flow.sum(0, quanta, g, kind)).toBe(count);
    }
    expect(agents.flow.sum(0, quanta, -1, -1)).toBe([...flow.values()].reduce((a, b) => a + b, 0));

    // Every trade of the synthetic market names its taker and maker groups.
    const taken = agents.takers.cumulative.reduce((a, b) => a + b, 0);
    expect(taken).toBe(lots);
    expect(agents.takers.matrix.reduce((a, b) => a + b, 0)).toBe(lots);
    expect(agents.takers.unattributed).toBe(0);

    // One block per simulated second; the first one is the baseline.
    expect(agents.accounts.total).toBe(40);
    expect(agents.slowVersion).toBe(41); // the 40 blocks and the reset of the first frame
    const last = agents.accounts.total - 1;
    expect(agents.accounts.t.at(last)).toBe(40);
    // Asset units: the mid in USDT per BTC, the inventory in BTC, the money in USDT.
    expect(agents.accounts.mid.at(last)).toBeCloseTo((store.feed.price_base + store.touch.mid.last()) * store.feed.tick_size, 6);
    // Trades only move inventory and money between groups: summed over all of them, nothing is created but
    // the fees the exchange keeps (in base from the buyers, at most 10 bp of what they bought).
    expect(agents.accounts.hasFee).toBe(true);
    const basePaid = -agents.accounts.inventoryAt(-1, last);
    expect(basePaid).toBeGreaterThan(0);
    expect(basePaid).toBeLessThan(1e-3 * lots * store.feed.lot_size);
    expect(agents.accounts.feeBaseAt(-1, last)).toBeCloseTo(basePaid, 10);
    // Under every schedule the market as a whole loses exactly the fees of the schedule.
    for (const id of FEE_SCHEDULE_IDS) {
      const schedule = FEE_SCHEDULES[id];
      expect(agents.accounts.pnl(-1, last, schedule) + agents.accounts.feesAt(-1, last, schedule), id).toBeCloseTo(0, 6);
    }
    expect(agents.accounts.feesAt(-1, last, FEE_SCHEDULES.retail)).toBeGreaterThan(0);
    expect(agents.accounts.inventoryAt(agents.group("mm")!.g, last)).not.toBe(0);

    expect(agents.latency.count(agents.group("zi")!.g, LATENCY_TO_AGENT)).toBeGreaterThan(100);
    const median = agents.latency.quantileNs(agents.group("mm")!.g, LATENCY_TO_AGENT, 0.5);
    expect(median).toBeGreaterThan(0.1e6);
    expect(median).toBeLessThan(0.4e6);

    // The best bid is owned by someone, and the owners hold what the block said.
    const bids = store.book.bids;
    const byFamily = new Float64Array(OWNER_SLOTS);
    expect(agents.owners.size).toBe(40); // the 20 best levels of each side
    expect(agents.owners.atNs).toBe(40e9);
    expect(agents.owners.familiesAt(1, bids.prices[bids.bestIndex], byFamily)).toBe(true);
    expect(byFamily.reduce((a, b) => a + b, 0)).toBe(bids.qtys[bids.bestIndex]);
    expect(byFamily[OWNER_SLOT_OTHER]).toBe(0);
  });

  it("starts again when the feed jumps, and is absent for a feed without groups", () => {
    const market = new SyntheticMarket({ seed: 12 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    for (let i = 0; i < 30; i++) store.applyFrame(market.nextFrame(1), 0);
    expect(store.agents!.accounts.total).toBe(3);
    for (let i = 0; i < 20; i++) market.nextFrame(1); // lost
    store.applyFrame(market.nextFrame(1), 0); // key frame at quantum 50
    expect(store.baseQ).toBe(50);
    expect(store.agents!.flow.total).toBe(1);
    expect(store.agents!.accounts.total).toBe(0);
    expect(store.agents!.owners.size).toBe(0);

    const tape = new FeedStore({ ...hello.session.feeds[0], groups: [] }, hello.session.quantum_ns, { depth: false });
    expect(tape.agents).toBeNull();
    const off = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false, agents: false });
    expect(off.agents).toBeNull();
  });
});
