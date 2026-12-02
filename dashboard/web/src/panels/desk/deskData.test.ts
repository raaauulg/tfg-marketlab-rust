import { describe, expect, it } from "vitest";
import { FEE_SCHEDULES, type SeatState } from "../../core/agents";
import { GROUP_OWN_DESK } from "../../core/protocol";
import { acct, testFeed, testFrame, testStore } from "../flow-by-agent/testing";
import { trackerOf } from "../inventory-pnl/tracker";
import { deskFigures, openOrders, queueAheadBound, seatLatency, seatModelFee, sessionAltered } from "./deskData";

function seat(partial: Partial<SeatState>): SeatState {
  return { seat: "0", position: Number.NaN, cash: Number.NaN, open: [], reports: [], ...partial };
}

describe("own desk", () => {
  it("reads the open orders the server reports", () => {
    const orders = openOrders(
      seat({
        open: [
          { order_id: 7, cid: "a", side: 1, price: 8_500_010, remaining: 300 },
          { order_id: "8", cid: "b", side: -1, remaining: 5 },
          { cid: "no id", side: 1, price: 1, remaining: 1 },
        ],
      }),
    );
    expect(orders).toEqual([
      { id: 7, side: 1, price: 8_500_010, remaining: 300 },
      { id: "8", side: -1, price: null, remaining: 5 },
    ]);
    expect(openOrders(null)).toEqual([]);
  });

  it("values the seat at the mid and charges the fees of its fills", () => {
    const store = testStore(testFeed([["zi", 1]]));
    const tracker = trackerOf(store);
    store.applyFrame(
      testFrame(0, 10, {
        trades: [
          { k: 1, p: 2, q: 10, a: 1, tg: GROUP_OWN_DESK, mg: 0 },
          { k: 2, p: 3, q: 4, a: 1, tg: 0, mg: GROUP_OWN_DESK },
        ],
      }),
      0,
    );
    const mid = 1001;
    // Without a seat report the position and the cash come from the fills.
    const fromFills = deskFigures(null, tracker, FEE_SCHEDULES.vip9, mid);
    expect(fromFills.position).toBe(6);
    expect(fromFills.cash).toBe(-10 * 1002 + 4 * 1003);
    expect(fromFills.byPrice).toBe(-10 * 1002 + 4 * 1003 + 6 * 1001);
    // VIP9: 2.3 bp on 10 020 as taker, 1.1 bp on 4 012 as maker.
    expect(fromFills.fees).toBeCloseTo((2.3 * 10_020 + 1.1 * 4012) / 1e4, 9);
    expect(fromFills.total).toBeCloseTo(fromFills.byPrice - fromFills.fees, 9);
    expect(fromFills.averagePrice).toBe(2);
    // The seat report of the server wins for position and cash.
    const reported = deskFigures(seat({ position: 5, cash: -5000 }), tracker, FEE_SCHEDULES.zero, mid);
    expect(reported.position).toBe(5);
    expect(reported.byPrice).toBe(-5000 + 5 * 1001);
    expect(reported.fees).toBe(0);
  });

  it("reads the seat report after the model's fees and re-prices them under another schedule", () => {
    const store = testStore(testFeed([["zi", 1]]));
    const tracker = trackerOf(store);
    store.applyFrame(testFrame(0, 10, { trades: [{ k: 1, p: 2, q: 10, a: 1, tg: GROUP_OWN_DESK, mg: 0 }] }), 0);
    const mid = 1001;
    // The server's account of the seat already paid the model's 10 bp in base: 0.01 lots, 10.01 tick·lot at
    // the mid.
    const account = seat({ position: 9.99, cash: -10_020 });
    const model = deskFigures(account, tracker, FEE_SCHEDULES.model, mid, 10.01);
    expect(model.fees).toBeCloseTo(10.01, 9);
    expect(model.total).toBeCloseTo(-10_020 + 9.99 * 1001, 9);
    const vip9 = deskFigures(account, tracker, FEE_SCHEDULES.vip9, mid, 10.01);
    expect(vip9.fees).toBeCloseTo((2.3 * 10_020) / 1e4, 9);
    expect(vip9.total).toBeCloseTo(-10_020 + 10 * 1001 - (2.3 * 10_020) / 1e4, 9);
    // From the fills (before any fee) the model's fee is taken; unknown, the total is unknown too.
    const fills = deskFigures(null, tracker, FEE_SCHEDULES.model, mid, 10.01);
    expect(fills.total).toBeCloseTo(-10_020 + 9.99 * 1001, 9);
    expect(deskFigures(null, tracker, FEE_SCHEDULES.model, mid).total).toBeNaN();
  });

  it("values the model's fees of a seat at the mid: those in quote as they are, those in base at the mid", () => {
    // zi (agent 0) and one seat (agent 1), which paid 0.5 tick·lot in quote and 0.01 lots in base.
    const store = testStore(testFeed([["zi", 1]]));
    const block = { ...acct([1, 1], [1, 1], [0, 0], [0, 0]), feeq: Float64Array.from([0, 0.5e-7]), feeb: Float64Array.from([0, 1e-7]) };
    store.applyFrame(testFrame(0, 10, { slow: { acct: block } }), 0);
    expect(seatModelFee(store.agents!, 0, 0.01, 1e-5, 1001 * 0.01)).toBeCloseTo(0.5 + 0.01 * 1001, 9);
    expect(seatModelFee(store.agents!, 1, 0.01, 1e-5, 1001 * 0.01)).toBeNaN();
    const without = testStore(testFeed([["zi", 1]]));
    without.applyFrame(testFrame(0, 10, { slow: { acct: acct([1, 1], [1, 1], [0, 0], [0, 0]) } }), 0);
    expect(seatModelFee(without.agents!, 0, 0.01, 1e-5, 10)).toBeNaN();
  });

  it("reads the declared latency of a seat from the session description", () => {
    expect(seatLatency([{ inbound_ns: 2e6, outbound_ns: 3e6 }], 0)).toEqual({ inbound: 2e6, outbound: 3e6 });
    const missing = seatLatency([], 0);
    expect(missing.inbound).toBeNaN();
    expect(missing.outbound).toBeNaN();
  });

  it("bounds the queue ahead of a resting order by the rest of its level", () => {
    expect(queueAheadBound(342_000 + 100_000, 100_000)).toBe(342_000);
    expect(queueAheadBound(100_000, 100_000)).toBe(0);
    expect(queueAheadBound(50_000, 100_000)).toBe(0);
    expect(queueAheadBound(Number.NaN, 100_000)).toBeNaN();
    expect(queueAheadBound(0, 100_000)).toBeNaN();
  });
});

describe("a session without a desk", () => {
  it("is the reference run only without injections, changed parameters or warnings of a manual scenario", () => {
    const pure = { spec: { overrides: {}, actions: [] }, caveats: [] };
    expect(sessionAltered(pure, false)).toBe(false);
    expect(sessionAltered(null, false)).toBe(false);
    expect(sessionAltered(pure, true)).toBe(true);
    expect(sessionAltered({ spec: { overrides: { "mm.d_ticks": 150 }, actions: [] } }, false)).toBe(true);
    expect(sessionAltered({ spec: { overrides: {}, actions: [{ boundary_ns: 1e9, action: { kind: "perp_shock", bp: 20 } }] } }, false)).toBe(true);
    expect(sessionAltered({ spec: {}, caveats: ["stress"] }, false)).toBe(true);
    expect(sessionAltered({ spec: {}, caveats: ["outside_domain"] }, false)).toBe(true);
  });
});
