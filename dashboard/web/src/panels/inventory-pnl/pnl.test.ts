import { describe, expect, it } from "vitest";
import { FEE_SCHEDULE_IDS, FEE_SCHEDULES, feesOn } from "../../core/agents";
import { GROUP_OWN_DESK, GROUP_SEEDED, type FrameMessage } from "../../core/protocol";
import { SyntheticMarket } from "../../core/sources/syntheticMarket";
import { FeedStore } from "../../core/store";
import { acct, testFeed, testFrame, testStore } from "../flow-by-agent/testing";
import { agentRows, booksClose, pnlTable } from "./pnl";
import { AgentTracker, applyFill, trackerOf } from "./tracker";

/** Quote units (USDT) per tick·lot and base units (BTC) per lot of the test feed (tick 0.01, lot 1e-5). */
const Q = 0.01 * 0.00001;
const B = 0.00001;

/**
 * An account block written in tick·lot and lots, sent in asset units as the protocol does (the fees in quote in
 * tick·lot, those in base in lots).
 */
function assetAcct(quote: number[], base: number[], mkr: number[], tkr: number[], fee?: { q: number[]; b: number[] }) {
  const q = (values: number[]) => values.map((value) => value * Q);
  const b = (values: number[]) => values.map((value) => value * B);
  const block = acct(q(quote), b(base), q(mkr), q(tkr));
  return fee ? { ...block, feeq: Float64Array.from(q(fee.q)), feeb: Float64Array.from(b(fee.b)) } : block;
}

/**
 * Groups mm (agents 0 and 1) and zi (agent 2); prices are offsets from 1000 ticks, the mid is 1001.
 * First second: the baseline. Second second: zi buys 3 lots at 1001 from the two mm agents (1 and 2 lots)
 * and 5 lots at 1002 from the initial liquidity; the desk buys 10 lots at 1002 from mm and sells 4 at 1003 to
 * a taker from zi (the desk trades do not touch the accounts of the population in this test: only the desk
 * row and the matrix see them). The simulator charges zi, the buyer, 10 bp of the 8 lots it receives in base
 * (0.008 lots, worth 8.008 at the mid); mm sold as makers, at 0 bp. Without `withFee` the source sends no fees
 * (and charged none).
 */
function session(withFee = true): { store: FeedStore; tracker: AgentTracker } {
  const store = testStore(testFeed([["mm", 2], ["zi", 1]]));
  const tracker = trackerOf(store);
  const fee = (quote: number[], base: number[]) => (withFee ? { q: quote, b: base } : undefined);
  store.applyFrame(testFrame(0, 10, { slow: { acct: assetAcct([1000, 2000, 500], [10, 20, 30], [0, 0, 0], [0, 0, 0], fee([0, 0, 0], [0, 0, 0])) } }), 0);
  store.applyFrame(
    testFrame(10, 10, {
      trades: [
        { k: 1, p: 1, q: 3, a: 1, tg: 1, mg: 0 },
        { k: 2, p: 2, q: 5, a: 1, tg: 1, mg: GROUP_SEEDED },
        { k: 3, p: 2, q: 10, a: 1, tg: GROUP_OWN_DESK, mg: 0 },
        { k: 4, p: 3, q: 4, a: 1, tg: 1, mg: GROUP_OWN_DESK },
      ],
      slow: {
        acct: assetAcct(
          [1000 + 1001, 2000 + 2002, 500 - 3003 - 5010],
          [9, 18, withFee ? 38 - 0.008 : 38],
          [1001, 2002, 0],
          [0, 0, 3003 + 5010],
          fee([0, 0, 0], [0, 0, 0.008]),
        ),
      },
    }),
    0,
  );
  return { store, tracker };
}

describe("inventory and P&L", () => {
  it("computes the P&L of every group under each fee schedule as by hand", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    // By hand, in tick·lot (the table is in asset units: divided by Q and B below): mm gained 3003 in cash and
    // lost 3 lots (worth 3003 at the mid of 1001); zi paid 8013 for 8 lots, of which the simulator kept 0.008
    // (7.992 lots, worth 8008 − 8.008 at the mid). Under the model's schedule that is the P&L, and its fees
    // are the 0.008 lots at the mid; under an accounting one, zi gets those 0.008 lots back (8 lots at the mid:
    // −5) and pays the schedule's fees on maker notional 3003 (mm) and taker notional 8013 (zi).
    const zi = -5 - 8.008;
    const expected: Record<string, { mm: number; zi: number; ziFees: number }> = {
      model: { mm: 0, zi, ziFees: 8.008 },
      zero: { mm: 0, zi: -5, ziFees: 0 },
      retail: { mm: -(10 * 3003) / 1e4, zi: -5 - (10 * 8013) / 1e4, ziFees: (10 * 8013) / 1e4 },
      vip9: { mm: -(1.1 * 3003) / 1e4, zi: -5 - (2.3 * 8013) / 1e4, ziFees: (2.3 * 8013) / 1e4 },
      lp_rebate: { mm: (0.8 * 3003) / 1e4, zi: -5 - (2.3 * 8013) / 1e4, ziFees: (2.3 * 8013) / 1e4 },
    };
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(agents, tracker, FEE_SCHEDULES[id]);
      const row = (key: string) => table.rows.find((candidate) => candidate.key === key)!;
      expect(table.modelFees).toBe(true);
      expect(row("mm").inventory / B).toBeCloseTo(-3, 9);
      expect(row("zi").inventory / B).toBeCloseTo(7.992, 9);
      expect(row("zi").fees / Q, id).toBeCloseTo(expected[id].ziFees, 6);
      expect(row("mm").pnl / Q, id).toBeCloseTo(expected[id].mm, 6);
      expect(row("zi").pnl / Q, id).toBeCloseTo(expected[id].zi, 6);
      // The initial liquidity sold 5 lots for 5010: +5 at the mid, and pays no fees.
      expect(row("seeded").inventory / B).toBeCloseTo(-5, 9);
      expect(row("seeded").pnl / Q).toBeCloseTo(5, 6);
      expect(row("seeded").fees).toBe(0);
    }
    expect(pnlTable(agents, tracker, FEE_SCHEDULES.zero).seededKnown).toBe(true);
  });

  it("adds up to what the exchange kept in a closed market (groups and initial liquidity)", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    // Without the desk, whose counterparties' accounts this test leaves alone.
    tracker.deskAtBlock.fills = 0;
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(agents, tracker, FEE_SCHEDULES[id]);
      expect(table.rows.some((row) => row.kind === "desk")).toBe(false);
      // The inventories lack the base kept as fees and the P&L the fees of the schedule, exactly.
      expect(table.inventory / B).toBeCloseTo(-0.008, 9);
      expect(table.feeBase / B).toBeCloseTo(0.008, 9);
      expect((table.pnl + table.fees) / Q, id).toBeCloseTo(0, 9);
      expect(booksClose(table), id).toBe(true);
    }
    // A remainder of a cent is not rounding: the books do not close.
    const table = pnlTable(agents, tracker, FEE_SCHEDULES.retail);
    expect(booksClose({ ...table, pnl: table.pnl - 0.01 })).toBe(false);
    expect(booksClose({ ...table, inventory: table.inventory - B })).toBe(false);
  });

  it("takes the tape as it stood at the latest account block, so the books close between blocks", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    tracker.deskAtBlock.fills = 0;
    const before = pnlTable(agents, tracker, FEE_SCHEDULES.model);
    // zi buys 7 more lots from the initial liquidity; the accounts will only say so in the next block.
    store.applyFrame(testFrame(20, 5, { trades: [{ k: 1, p: 1, q: 7, a: 1, tg: 1, mg: GROUP_SEEDED }] }), 0);
    expect(tracker.seeded.lots).toBe(-12);
    const between = pnlTable(agents, tracker, FEE_SCHEDULES.model);
    expect(between.inventory).toBeCloseTo(before.inventory, 12);
    expect(between.pnl).toBeCloseTo(before.pnl, 9);
    expect(booksClose(between)).toBe(true);
  });

  it("reads only the balances as they are when the source sends no fees", () => {
    const { store, tracker } = session(false);
    const agents = store.agents!;
    const table = pnlTable(agents, tracker, FEE_SCHEDULES.model);
    expect(table.modelFees).toBe(false);
    const row = (key: string) => table.rows.find((candidate) => candidate.key === key)!;
    expect(row("zi").pnl / Q).toBeCloseTo(-5, 6);
    expect(row("zi").fees).toBeNaN();
    expect(booksClose(table)).toBe(false);
    expect(pnlTable(agents, tracker, FEE_SCHEDULES.retail).rows.find((candidate) => candidate.key === "zi")!.pnl).toBeNaN();
  });

  it("reads the desk from the accounts of its seats when they have them", () => {
    // mm (agents 0 and 1), zi (agent 2) and one seat (agent 3). The seat buys 10 lots at 1002 from mm as taker
    // and pays 10 bp of them in base (0.01 lots, 10.01 at the mid of 1001).
    const store = testStore(testFeed([["mm", 2], ["zi", 1]]));
    const tracker = trackerOf(store);
    store.applyFrame(testFrame(0, 10, { slow: { acct: assetAcct([1000, 2000, 500, 50_000], [10, 20, 30, 0], [0, 0, 0, 0], [0, 0, 0, 0], { q: [0, 0, 0, 0], b: [0, 0, 0, 0] }) } }), 0);
    store.applyFrame(
      testFrame(10, 10, {
        trades: [{ k: 1, p: 2, q: 10, a: 1, tg: GROUP_OWN_DESK, mg: 0 }],
        slow: { acct: assetAcct([1000 + 10_020, 2000, 500, 50_000 - 10_020], [0, 20, 30, 10 - 0.01], [10_020, 0, 0, 0], [0, 0, 0, 10_020], { q: [0, 0, 0, 0], b: [0, 0, 0, 0.01] }) },
      }),
      0,
    );
    const agents = store.agents!;
    const desk = (id: keyof typeof FEE_SCHEDULES) => pnlTable(agents, tracker, FEE_SCHEDULES[id]).rows.find((row) => row.kind === "desk")!;
    // Mid 1001: −10 020 of cash and 9.99 lots worth 9 999.99.
    expect(desk("model").inventory / B).toBeCloseTo(9.99, 9);
    expect(desk("model").pnl / Q).toBeCloseTo(-10_020 + 9.99 * 1001, 6);
    expect(desk("model").fees / Q).toBeCloseTo(10.01, 6);
    expect(desk("vip9").pnl / Q).toBeCloseTo(-10_020 + 10 * 1001 - feesOn(FEE_SCHEDULES.vip9, 0, 10_020), 6);
    expect(desk("vip9").fees / Q).toBeCloseTo(feesOn(FEE_SCHEDULES.vip9, 0, 10_020), 6);
  });

  it("closes the books under every schedule when the seat holds 10^7 BTC, within the rounding of its balances", () => {
    // As above, but the seat starts with 10^7 BTC (10^12 lots) and a mid of 85 000 USDT (8.5 million ticks), as
    // the server's seats do: the f64 of its balance is off by about 10^-9 BTC, worth about 10^-4 USDT at the mid.
    const store = testStore(testFeed([["mm", 2], ["zi", 1]], { price_base: 8_500_000 }));
    const tracker = trackerOf(store);
    const none = { q: [0, 0, 0, 0], b: [0, 0, 0, 0] };
    const lots = 1e12;
    const px = 8_500_002;
    store.applyFrame(testFrame(0, 10, { slow: { acct: assetAcct([1000, 2000, 500, 1e15], [10, 20, 30, lots], [0, 0, 0, 0], [0, 0, 0, 0], none) } }), 0);
    store.applyFrame(
      testFrame(10, 10, {
        trades: [{ k: 1, p: 2, q: 10, a: 1, tg: GROUP_OWN_DESK, mg: 0 }],
        slow: {
          acct: assetAcct([1000 + 10 * px, 2000, 500, 1e15 - 10 * px], [0, 20, 30, lots + 10 - 0.01], [10 * px, 0, 0, 0], [0, 0, 0, 10 * px], {
            q: [0, 0, 0, 0],
            b: [0, 0, 0, 0.01],
          }),
        },
      }),
      0,
    );
    const agents = store.agents!;
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(agents, tracker, FEE_SCHEDULES[id]);
      expect(table.rows.some((row) => row.kind === "desk")).toBe(true);
      // The rounding allowed is far below a cent, and the books close within it, "zero" included.
      expect(table.rounding.quote, id).toBeLessThan(0.01);
      expect(Math.abs(table.pnl + table.fees), id).toBeLessThanOrEqual(table.rounding.quote);
      expect(booksClose(table), id).toBe(true);
      // Twice the rounding is a missing account, not rounding.
      expect(booksClose({ ...table, pnl: table.pnl - 2 * table.rounding.quote - 1e-9 }), id).toBe(false);
    }
  });

  it("follows the desk from the tape: position, cash, notional and average price", () => {
    const { tracker } = session();
    const desk = tracker.desk;
    expect(desk.fills).toBe(2);
    expect(desk.lots).toBe(6);
    expect(desk.cash).toBe(-10 * 1002 + 4 * 1003);
    expect(desk.takerNotional).toBe(10 * 1002);
    expect(desk.makerNotional).toBe(4 * 1003);
    expect(desk.position).toEqual({ lots: 6, price: 2 });
    expect(tracker.fills.map((fill) => [fill.side, fill.lots, fill.maker])).toEqual([
      [1, 10, false],
      [-1, 4, true],
    ]);
    const { store } = session();
    const row = pnlTable(store.agents!, trackerOf(store), FEE_SCHEDULES.retail).rows.find((candidate) => candidate.kind === "desk")!;
    // Cash −6008 plus 6 lots at 1001, minus 10 bp of 14 032 of notional (tick·lot; the row is in USDT).
    expect(row.inventory / B).toBeCloseTo(6, 9);
    expect(row.pnl / Q).toBeCloseTo(-6008 + 6006 - (10 * (10 * 1002 + 4 * 1003)) / 1e4, 6);
  });

  it("shows every agent of a group as the change since the first account block", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    const rows = agentRows(agents, tracker, agents.group("mm")!, FEE_SCHEDULES.vip9);
    expect(rows.map((row) => [row.name, Math.round(row.inventory / B)])).toEqual([
      ["0", -1],
      ["1", -2],
    ]);
    expect(rows[0].pnl / Q).toBeCloseTo(1001 - 1001 - (1.1 * 1001) / 1e4, 6);
    expect(rows[1].pnl / Q).toBeCloseTo(2002 - 2002 - (1.1 * 2002) / 1e4, 6);
    // The agents add up to their group.
    const group = pnlTable(agents, tracker, FEE_SCHEDULES.vip9).rows.find((row) => row.key === "mm")!;
    expect((rows[0].pnl + rows[1].pnl) / Q).toBeCloseTo(group.pnl / Q, 6);
  });

  it("keeps a position at average cost", () => {
    let position = { lots: 0, price: Number.NaN };
    position = applyFill(position, 1, 10, 100);
    position = applyFill(position, 1, 10, 110);
    expect(position).toEqual({ lots: 20, price: 105 });
    position = applyFill(position, -1, 5, 200);
    expect(position).toEqual({ lots: 15, price: 105 });
    position = applyFill(position, -1, 25, 90);
    expect(position).toEqual({ lots: -10, price: 90 });
    position = applyFill(position, 1, 10, 80);
    expect(position.lots).toBe(0);
    expect(position.price).toBeNaN();
  });

  it("knows it missed the start when it is attached to a store that already ran", () => {
    const store = testStore(testFeed([["mm", 2], ["zi", 1]]));
    store.applyFrame(testFrame(0, 10, { slow: { acct: acct([1, 2, 3], [1, 2, 3], [0, 0, 0], [0, 0, 0]) } }), 0);
    const late = new AgentTracker(store);
    expect(late.complete).toBe(false);
    expect(pnlTable(store.agents!, late, FEE_SCHEDULES.zero).seededKnown).toBe(false);
    late.dispose();
  });

  it("closes the books of the synthetic market under every schedule", () => {
    const market = new SyntheticMarket({ seed: 7 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { historyQuanta: 2048, depth: false });
    const tracker = trackerOf(store);
    for (let i = 0; i < 60; i++) store.applyFrame(market.nextFrame(10) as FrameMessage, 0);
    const model = pnlTable(store.agents!, tracker, FEE_SCHEDULES.model);
    expect(model.inventory).toBeLessThan(0);
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(store.agents!, tracker, FEE_SCHEDULES[id]);
      expect(table.rows.filter((row) => row.kind === "group")).toHaveLength(9);
      // Asset units: the groups (accounts) and the initial liquidity (tape) add up in BTC and USDT, but for
      // what the exchange kept: the same base under every schedule, and exactly the fees of the schedule.
      expect(table.inventory, id).toBeCloseTo(model.inventory, 12);
      expect(table.inventory + table.feeBase, id).toBeCloseTo(0, 10);
      expect(table.pnl + table.fees, id).toBeCloseTo(0, 6);
      expect(booksClose(table), id).toBe(true);
    }
    expect(pnlTable(store.agents!, tracker, FEE_SCHEDULES.retail).fees).toBeGreaterThan(0);
  });
});
