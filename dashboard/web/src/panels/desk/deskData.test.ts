import { describe, expect, it } from "vitest";
import { FEE_SCHEDULES, type SeatState } from "../../core/agents";
import { GROUP_OWN_DESK } from "../../core/protocol";
import { testFeed, testFrame, testStore } from "../flow-by-agent/testing";
import { trackerOf } from "../inventory-pnl/tracker";
import { deskFigures, openOrders, seatLatency } from "./deskData";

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

  it("reads the declared latency of a seat from the session description", () => {
    expect(seatLatency([{ inbound_ns: 2e6, outbound_ns: 3e6 }], 0)).toEqual({ inbound: 2e6, outbound: 3e6 });
    const missing = seatLatency([], 0);
    expect(missing.inbound).toBeNaN();
    expect(missing.outbound).toBeNaN();
  });
});
