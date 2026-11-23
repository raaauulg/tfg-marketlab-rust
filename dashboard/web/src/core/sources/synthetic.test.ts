import { describe, expect, it } from "vitest";
import { encodeMessage, EMPTY_PRICE, GROUP_SEEDED, LATENCY_TO_AGENT, LATENCY_TO_EXCHANGE, latencyBinFloorNs } from "../protocol";
import { SyntheticMarket } from "./syntheticMarket";

describe("SyntheticMarket", () => {
  it("is deterministic for a seed", () => {
    const a = new SyntheticMarket({ seed: 42 });
    const b = new SyntheticMarket({ seed: 42 });
    const c = new SyntheticMarket({ seed: 43 });
    let same = true;
    let differs = false;
    for (let i = 0; i < 200; i++) {
      const fa = encodeMessage(a.nextFrame(1));
      const fb = encodeMessage(b.nextFrame(1));
      const fc = encodeMessage(c.nextFrame(1));
      if (fa.length !== fb.length || fa.some((byte, j) => byte !== fb[j])) same = false;
      if (fa.length !== fc.length || fa.some((byte, j) => byte !== fc[j])) differs = true;
    }
    expect(same).toBe(true);
    expect(differs).toBe(true);
  });

  it("produces figures close to those of the model", () => {
    const market = new SyntheticMarket({ seed: 1 });
    const quanta = 6000; // ten simulated minutes
    let trades = 0;
    let changed = 0;
    let oneTick = 0;
    let keyFrames = 0;
    let bytes = 0;
    let minLevels = Infinity;
    let maxLevels = 0;
    let nearShare = 0;
    const changedPerQuantum: number[] = [];
    for (let q = 0; q < quanta; q++) {
      const frame = market.nextFrame(1);
      bytes += encodeMessage(frame).length;
      trades += frame.tr!.ts.length;
      if (frame.book!.key) keyFrames++;
      else {
        changed += frame.book!.k.length;
        changedPerQuantum.push(frame.book!.k.length);
      }
      const bb = frame.l1!.bb[0];
      const ba = frame.l1!.ba[0];
      expect(bb).not.toBe(EMPTY_PRICE);
      expect(ba).toBeGreaterThan(bb);
      if (ba - bb === 1) oneTick++;
      if (q % 500 === 0) {
        const { bids, asks } = market.snapshot();
        const levels = bids.length + asks.length;
        minLevels = Math.min(minLevels, levels);
        maxLevels = Math.max(maxLevels, levels);
        const mid = (bb + ba) / 2;
        const near = [...bids, ...asks].filter(([price]) => Math.abs(price - mid) <= 1000).length;
        nearShare += near / levels / (quanta / 500);
      }
    }
    changedPerQuantum.sort((x, y) => x - y);
    const p05 = changedPerQuantum[Math.floor(changedPerQuantum.length * 0.05)];
    const p95 = changedPerQuantum[Math.floor(changedPerQuantum.length * 0.95)];
    expect(minLevels).toBeGreaterThanOrEqual(300);
    expect(maxLevels).toBeLessThanOrEqual(600);
    expect(nearShare).toBeGreaterThan(0.8);
    expect(oneTick / quanta).toBeGreaterThan(0.97);
    expect(p05).toBeGreaterThanOrEqual(10);
    expect(p95).toBeLessThanOrEqual(62);
    expect(trades / 600).toBeGreaterThan(10);
    expect(trades / 600).toBeLessThan(60);
    expect(keyFrames).toBe(120);
    // Printed once so the figures end up in the test log.
    console.info(
      `synthetic 600 s: levels ${minLevels}-${maxLevels}, within 1000 ticks ${(nearShare * 100).toFixed(1)} %, ` +
        `spread 1 tick ${((oneTick / quanta) * 100).toFixed(2)} %, changed levels/quantum p05 ${p05} p95 ${p95} ` +
        `mean ${(changed / changedPerQuantum.length).toFixed(1)}, trades/s ${(trades / 600).toFixed(1)}, ` +
        `bytes/frame ${(bytes / quanta).toFixed(0)}`,
    );
  });

  it("a frame never crosses a key-frame boundary", () => {
    const market = new SyntheticMarket({ seed: 2 });
    let q = 0;
    for (let i = 0; i < 200; i++) {
      const frame = market.nextFrame(7);
      expect(frame.q0).toBe(q);
      if (frame.q0 % 50 === 0) expect(frame.book!.key).toBe(true);
      else expect(frame.book!.key).toBe(false);
      expect(Math.floor(frame.q0 / 50)).toBe(Math.floor((frame.q0 + frame.n - 1) / 50));
      q += frame.n;
    }
  });

  it("plays the nine groups of the model with their real sizes", () => {
    const hello = new SyntheticMarket({ seed: 1 }).hello();
    const feed = hello.session.feeds[0];
    expect(feed.groups.map((group) => [group.name, group.count])).toEqual([
      ["zi", 150], ["qj", 100], ["noise", 40], ["mm", 15], ["mmq", 9], ["fund", 10], ["rs", 10], ["tf", 30], ["arb", 1],
    ]);
    let next = 0;
    for (const [g, group] of feed.groups.entries()) {
      expect(group.g).toBe(g);
      expect(group.first_agent).toBe(next);
      next += group.count;
    }
    expect(next).toBe(365);
    expect(feed.caps).toMatchObject({ groups: true, order_counts: true, accounts: true, l3: true, hashes: true });
    expect(hello.session.warmup_ns).toBe(60e9);
  });

  it("sends order counts by group at the rates of the model", () => {
    const market = new SyntheticMarket({ seed: 4 });
    const seconds = 300;
    const totals = new Map<string, number>();
    for (let q = 0; q < seconds * 10; q++) {
      const flow = market.nextFrame(1).flow!;
      for (let i = 0; i < flow.c.length; i++) {
        expect(flow.k[i]).toBe(0);
        const key = `${flow.g[i]}:${flow.kind[i]}`;
        totals.set(key, (totals.get(key) ?? 0) + flow.c[i]);
      }
    }
    const rate = (g: number, kind: number) => (totals.get(`${g}:${kind}`) ?? 0) / seconds;
    // zi: submits and cancels, no amends. mm: mostly amends. noise, tf and arb only submit.
    expect(rate(0, 0)).toBeGreaterThan(19.55 * 0.7);
    expect(rate(0, 0)).toBeLessThan(19.55 * 1.3);
    expect(rate(0, 1)).toBeGreaterThan(13.1 * 0.7);
    expect(rate(0, 2)).toBe(0);
    expect(rate(3, 2)).toBeGreaterThan(148.18 * 0.7);
    expect(rate(3, 2)).toBeLessThan(148.18 * 1.3);
    expect(rate(3, 3)).toBeGreaterThan(14.19 * 0.7);
    expect(rate(2, 1) + rate(2, 2) + rate(2, 3)).toBe(0);
    expect(rate(8, 0)).toBeGreaterThan(0.1);
    expect(rate(8, 0)).toBeLessThan(0.6);
  });

  it("attaches a low-cadence block every simulated second with balances that add up", () => {
    const market = new SyntheticMarket({ seed: 6 });
    const hello = market.hello();
    const priceBase = hello.session.feeds[0].price_base;
    let blocks = 0;
    let notional = 0;
    // The fees as the model charges them: the buyer in base, the seller in quote; 10 bp, the market makers
    // (groups 3 and 4) 0 bp as makers.
    let baseFees = 0;
    let quoteFees = 0;
    const rate = (group: number, maker: boolean) => (maker && (group === 3 || group === 4) ? 0 : 10) / 1e4;
    const sum = (values: Float64Array) => values.reduce((a, b) => a + b, 0);
    for (let q = 0; q < 600; q++) {
      const frame = market.nextFrame(1);
      const tr = frame.tr!;
      // Asset units: notional in USDT (tick 0.01, lot 1e-5 BTC).
      for (let i = 0; i < tr.ts.length; i++) {
        const price = (priceBase + tr.p[i]) * 0.01;
        const base = tr.q[i] * 1e-5;
        notional += price * base;
        const buyerIsTaker = tr.a[i] > 0;
        const baseFee = base * rate(buyerIsTaker ? tr.tg[i] : tr.mg[i], !buyerIsTaker);
        const quoteFee = price * base * rate(buyerIsTaker ? tr.mg[i] : tr.tg[i], buyerIsTaker);
        baseFees += baseFee;
        quoteFees += quoteFee;
      }
      if ((q + 1) % 10 !== 0) {
        expect(frame.slow).toBeUndefined();
        continue;
      }
      blocks++;
      const slow = frame.slow!;
      const acct = slow.acct!;
      expect(acct.quote.length).toBe(365);
      expect(acct.feeq!.length).toBe(365);
      expect(acct.feeb!.length).toBe(365);
      // Trades only move balances between agents, but for the fees the exchange keeps.
      const quoteStart = 365 * 10 * priceBase * 0.01;
      expect(sum(acct.base)).toBeCloseTo(365 * 10 - baseFees, 6);
      expect(Math.abs(sum(acct.quote) - (quoteStart - quoteFees))).toBeLessThan(1e-9 * quoteStart);
      // ... which the accounts carry per asset: the quote kept from the sellers, the base from the buyers.
      expect(sum(acct.feeq!)).toBeCloseTo(quoteFees, 6);
      expect(sum(acct.feeb!)).toBeCloseTo(baseFees, 12);
      expect(baseFees).toBeGreaterThan(0);
      expect(quoteFees).toBeGreaterThan(0);
      expect(sum(acct.mkr)).toBeCloseTo(notional, 4);
      expect(sum(acct.tkr)).toBeCloseTo(notional, 4);
      expect(slow.hash!.log).toMatch(/^[0-9a-f]{64}$/);
      expect(slow.perf).toMatchObject({ speed: 1, lag_ms: 0 });
      expect(slow.perf!.events_per_s).toBeGreaterThan(50);

      // Every owned level is a level of the book, and the owners of a level hold exactly its quantity.
      const own = slow.own!;
      const { bids, asks } = market.snapshot();
      const book = new Map<string, number>();
      for (const [price, qty] of bids) book.set(`1:${price}`, qty);
      for (const [price, qty] of asks) book.set(`-1:${price}`, qty);
      const owned = new Map<string, number>();
      for (let i = 0; i < own.q.length; i++) {
        const key = `${own.s[i]}:${own.p[i]}`;
        owned.set(key, (owned.get(key) ?? 0) + own.q[i]);
        expect(own.g[i] < 9 || own.g[i] === GROUP_SEEDED).toBe(true);
      }
      expect(owned.size).toBe(40);
      for (const [key, qty] of owned) expect(book.get(key)).toBe(qty);
    }
    expect(blocks).toBe(60);
    expect(notional).toBeGreaterThan(0);
  });

  it("draws latencies around the medians of the configured profiles", () => {
    const market = new SyntheticMarket({ seed: 8 });
    const hist = new Map<string, number[]>();
    for (let q = 0; q < 1200; q++) {
      const lat = market.nextFrame(1).slow?.lat;
      if (!lat) continue;
      for (let i = 0; i < lat.c.length; i++) {
        const key = `${lat.g[i]}:${lat.dir[i]}`;
        const bins = hist.get(key) ?? hist.set(key, new Array<number>(96).fill(0)).get(key)!;
        bins[lat.bin[i]] += lat.c[i];
      }
    }
    /** Lower edge, in ms, of the bin that holds the median. */
    const median = (g: number, dir: number): number => {
      const bins = hist.get(`${g}:${dir}`)!;
      const half = bins.reduce((a, b) => a + b, 0) / 2;
      let seen = 0;
      for (let bin = 0; bin < bins.length; bin++) {
        seen += bins[bin];
        if (seen >= half) return latencyBinFloorNs(bin) / 1e6;
      }
      return Number.NaN;
    };
    const within = (value: number, target: number) => {
      // The lower edge of a half-octave bin is at most a factor of sqrt(2) below any value it holds.
      expect(value).toBeGreaterThan(target / 1.5);
      expect(value).toBeLessThanOrEqual(target * 1.05);
    };
    within(median(0, 0), 2); // zi
    within(median(1, 1), 2); // qj
    within(median(3, 0), 0.2); // mm
    within(median(4, 1), 0.2); // mmq
    within(median(2, 0), 50); // noise
    within(median(7, 0), 0.1); // tf
    // As in the model (`configs/c99h1/c99h1.yaml`, profiles `perc` and `perc_rs`/`mm_lat`): fund's requests
    // reach the exchange 150 ms late (probe inbound, dir 1); rs and arb hear the market 100–200 ms late (probe
    // outbound, dir 0, towards the agent).
    within(median(5, LATENCY_TO_EXCHANGE), 150); // fund
    within(median(5, LATENCY_TO_AGENT), 2);
    within(median(6, LATENCY_TO_AGENT), 150); // rs
    within(median(6, LATENCY_TO_EXCHANGE), 0.2);
    within(median(8, LATENCY_TO_AGENT), 150); // arb
  });
});
