import { describe, expect, it } from "vitest";
import { FEE_SCHEDULE_IDS, FEE_SCHEDULES } from "../../core/agents";
import { GROUP_OWN_DESK, GROUP_SEEDED, type FrameMessage } from "../../core/protocol";
import { SyntheticMarket } from "../../core/sources/syntheticMarket";
import { FeedStore } from "../../core/store";
import { acct, testFeed, testFrame, testStore } from "../flow-by-agent/testing";
import { agentRows, pnlTable } from "./pnl";
import { AgentTracker, applyFill, trackerOf } from "./tracker";

/**
 * Groups mm (agents 0 and 1) and zi (agent 2); prices are offsets from 1000 ticks, the mid is 1001.
 * First second: the baseline. Second second: zi buys 3 lots at 1001 from the two mm agents (1 and 2 lots)
 * and 5 lots at 1002 from the initial liquidity; the desk buys 10 lots at 1002 from mm and sells 4 at 1003 to
 * a taker from zi (the desk trades do not touch the accounts of the population in this test: only the desk
 * row and the matrix see them).
 */
function session(): { store: FeedStore; tracker: AgentTracker } {
  const store = testStore(testFeed([["mm", 2], ["zi", 1]]));
  const tracker = trackerOf(store);
  store.applyFrame(testFrame(0, 10, { slow: { acct: acct([1000, 2000, 500], [10, 20, 30], [0, 0, 0], [0, 0, 0]) } }), 0);
  store.applyFrame(
    testFrame(10, 10, {
      trades: [
        { k: 1, p: 1, q: 3, a: 1, tg: 1, mg: 0 },
        { k: 2, p: 2, q: 5, a: 1, tg: 1, mg: GROUP_SEEDED },
        { k: 3, p: 2, q: 10, a: 1, tg: GROUP_OWN_DESK, mg: 0 },
        { k: 4, p: 3, q: 4, a: 1, tg: 1, mg: GROUP_OWN_DESK },
      ],
      slow: { acct: acct([1000 + 1001, 2000 + 2002, 500 - 3003 - 5010], [9, 18, 38], [1001, 2002, 0], [0, 0, 3003 + 5010]) },
    }),
    0,
  );
  return { store, tracker };
}

describe("inventory and P&L", () => {
  it("computes the P&L of every group under each fee schedule as by hand", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    // By hand, in tick·lot: mm gained 3003 in cash and lost 3 lots (worth 3003 at the mid of 1001); zi paid
    // 8013 for 8 lots (worth 8008). Fees on maker notional 3003 (mm) and taker notional 8013 (zi).
    const expected: Record<string, { mm: number; zi: number }> = {
      zero: { mm: 0, zi: -5 },
      retail: { mm: -(10 * 3003) / 1e4, zi: -5 - (10 * 8013) / 1e4 },
      vip9: { mm: -(1.1 * 3003) / 1e4, zi: -5 - (2.3 * 8013) / 1e4 },
      lp_rebate: { mm: (0.8 * 3003) / 1e4, zi: -5 - (2.3 * 8013) / 1e4 },
    };
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(agents, tracker, FEE_SCHEDULES[id]);
      const row = (key: string) => table.rows.find((candidate) => candidate.key === key)!;
      expect(row("mm").inventory).toBe(-3);
      expect(row("zi").inventory).toBe(8);
      expect(row("mm").pnl, id).toBeCloseTo(expected[id].mm, 9);
      expect(row("zi").pnl, id).toBeCloseTo(expected[id].zi, 9);
      // The initial liquidity sold 5 lots for 5010: +5 at the mid, and pays no fees.
      expect(row("seeded").inventory).toBe(-5);
      expect(row("seeded").pnl).toBeCloseTo(5, 9);
      expect(row("seeded").fees).toBe(0);
    }
    expect(pnlTable(agents, tracker, FEE_SCHEDULES.zero).seededKnown).toBe(true);
  });

  it("adds up to zero inventory and minus the fees in a closed market (groups and initial liquidity)", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    // Without the desk, whose counterparties' accounts this test leaves alone.
    tracker.deskSinceBaseline.fills = 0;
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(agents, tracker, FEE_SCHEDULES[id]);
      expect(table.rows.some((row) => row.kind === "desk")).toBe(false);
      expect(table.inventory).toBe(0);
      expect(table.pnl, id).toBeCloseTo(-table.fees, 9);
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
    // Cash −6008 plus 6 lots at 1001, minus 10 bp of 14 032 of notional.
    expect(row.pnl).toBeCloseTo(-6008 + 6006 - (10 * (10 * 1002 + 4 * 1003)) / 1e4, 9);
  });

  it("shows every agent of a group as the change since the first account block", () => {
    const { store, tracker } = session();
    const agents = store.agents!;
    const rows = agentRows(agents, tracker, agents.group("mm")!, FEE_SCHEDULES.vip9);
    expect(rows.map((row) => [row.name, row.inventory])).toEqual([
      ["0", -1],
      ["1", -2],
    ]);
    expect(rows[0].pnl).toBeCloseTo(1001 - 1001 - (1.1 * 1001) / 1e4, 9);
    expect(rows[1].pnl).toBeCloseTo(2002 - 2002 - (1.1 * 2002) / 1e4, 9);
    // The agents add up to their group.
    const group = pnlTable(agents, tracker, FEE_SCHEDULES.vip9).rows.find((row) => row.key === "mm")!;
    expect(rows[0].pnl + rows[1].pnl).toBeCloseTo(group.pnl, 9);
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
    for (const id of FEE_SCHEDULE_IDS) {
      const table = pnlTable(store.agents!, tracker, FEE_SCHEDULES[id]);
      expect(table.rows.filter((row) => row.kind === "group")).toHaveLength(9);
      expect(Math.abs(table.inventory)).toBeLessThan(1e-6);
      const scale = Math.max(1, Math.abs(table.fees));
      expect(Math.abs(table.pnl + table.fees) / scale, id).toBeLessThan(1e-9);
    }
    expect(pnlTable(store.agents!, tracker, FEE_SCHEDULES.retail).fees).toBeGreaterThan(0);
  });
});
