// A synthetic market that speaks `mlf/1`.
//
// It is not the simulator and makes no claim of realism: it is a deterministic stand-in whose message sizes
// and rates are close to those of the model (a book of 300 to 600 levels packed within about 1 000 ticks of
// the mid plus a far tail, a spread of one tick nearly always, 10 to 60 changed levels per 100 ms, 10 to 50
// trades per second with heavy-tailed sizes, reference prints, a key frame every 5 s). It exists to develop
// and to measure the front end without a server.
//
// It also plays the agents of the model, in name only: the nine groups with their real sizes, order messages
// per group at the rates measured on the simulator, per-agent balances that move with the trades, latency
// samples drawn from the configured profiles and an owner for the liquidity near the mid. None of it comes
// from a strategy; it gives the agent panels data of the right shape and size. The fees are charged as the
// model charges them: inside the balances, the buyer in the base asset and the seller in the quote, at the
// rate of the group (10 bp, the market makers 0 bp as makers), and sent per agent in `acct.feeq` / `feeb`.

import {
  EMPTY_PRICE,
  GROUP_SEEDED,
  LATENCY_TO_AGENT,
  PROTO_VERSION,
  latencyBin,
  type FeedGroup,
  type FrameMessage,
  type HelloMessage,
  type SlowBlock,
} from "../protocol";
import { Rng } from "./rng";

export interface SyntheticOptions {
  seed: number;
  /** Sampling grid, in ns (100 ms by default). */
  quantumNs: number;
  /** Absolute price, in ticks, around which the market starts. */
  priceBase: number;
  /** Simulated time between key frames, in ns. */
  keyFrameNs: number;
  horizonNs: number;
  /** Leading part of the session announced as warm-up, in ns. */
  warmupNs: number;
}

export const DEFAULT_SYNTHETIC_OPTIONS: SyntheticOptions = {
  seed: 1,
  quantumNs: 100_000_000,
  priceBase: 8_500_000,
  keyFrameNs: 5_000_000_000,
  horizonNs: 6 * 3600 * 1e9,
  warmupNs: 60_000_000_000,
};

/** A latency profile: log-normal around a median, or uniform between two bounds; in ns. */
type LatencyProfile = { median: number; sigma: number } | { low: number; high: number };

interface GroupSpec {
  name: string;
  /** Agent type of the model. */
  kind: string;
  count: number;
  /** Order messages per simulated second: submit, cancel, amend, reject (measured on the simulator). */
  rates: readonly [number, number, number, number];
  /** Latency profile with the probe's names, as in the model's configuration: agent → exchange. */
  inbound: LatencyProfile;
  /** Exchange → agent (reports, market data and the perpetual's prints reaching the agent). */
  outbound: LatencyProfile;
  /** Fee rates of the model for the group as maker and as taker, in bp (`fees` of `configs/c99h1/c99h1.yaml`). */
  fees?: { makerBp: number; takerBp: number };
}

/** Fee rates of a group without its own (`fees.maker_bps` / `taker_bps` of the model's configuration). */
const DEFAULT_FEES = { makerBp: 10, takerBp: 10 };
/** The market makers of the model pay nothing as makers. */
const MAKER_FEES = { makerBp: 0, takerBp: 10 };

const MS = 1e6;
const DEFAULT_LATENCY: LatencyProfile = { median: 2 * MS, sigma: 0.4 };
const FAST_LATENCY: LatencyProfile = { median: 0.2 * MS, sigma: 0.3 };
const SLOW_LATENCY: LatencyProfile = { median: 50 * MS, sigma: 0.5 };
const TF_LATENCY: LatencyProfile = { median: 0.1 * MS, sigma: 0.1 };
const PERCEPTION_LATENCY: LatencyProfile = { median: 150 * MS, sigma: 0.3 };
const DELAYED_LATENCY: LatencyProfile = { low: 100 * MS, high: 200 * MS };

/** The groups of the model with their real sizes; the group id is the position in this list. */
const GROUPS: readonly GroupSpec[] = [
  { name: "zi", kind: "ZeroIntelligenceAgent", count: 150, rates: [19.55, 13.1, 0, 0.18], inbound: DEFAULT_LATENCY, outbound: DEFAULT_LATENCY },
  { name: "qj", kind: "ZeroIntelligenceAgent", count: 100, rates: [41.27, 25.93, 61.69, 0.42], inbound: DEFAULT_LATENCY, outbound: DEFAULT_LATENCY },
  { name: "noise", kind: "NoiseTrader", count: 40, rates: [1.3, 0, 0, 0], inbound: SLOW_LATENCY, outbound: SLOW_LATENCY },
  { name: "mm", kind: "MarketMaker", count: 15, rates: [15.24, 0, 148.18, 14.19], inbound: FAST_LATENCY, outbound: FAST_LATENCY, fees: MAKER_FEES },
  { name: "mmq", kind: "MarketMaker", count: 9, rates: [9.46, 0, 94.95, 8.83], inbound: FAST_LATENCY, outbound: FAST_LATENCY, fees: MAKER_FEES },
  { name: "fund", kind: "Fundamentalist", count: 10, rates: [2.48, 0, 0, 0], inbound: PERCEPTION_LATENCY, outbound: DEFAULT_LATENCY },
  { name: "rs", kind: "Fundamentalist", count: 10, rates: [0.93, 0, 0, 0], inbound: FAST_LATENCY, outbound: DELAYED_LATENCY },
  { name: "tf", kind: "NoiseTrader", count: 30, rates: [2.65, 0, 0, 0], inbound: TF_LATENCY, outbound: TF_LATENCY },
  { name: "arb", kind: "event_taker", count: 1, rates: [0.27, 0, 0, 0], inbound: FAST_LATENCY, outbound: DELAYED_LATENCY },
];
const FIRST_AGENT: readonly number[] = GROUPS.map((_, g) => GROUPS.slice(0, g).reduce((sum, group) => sum + group.count, 0));
const AGENTS = GROUPS.reduce((sum, group) => sum + group.count, 0);
const TAKER_GROUPS = [0, 0, 0, 1, 1, 2, 5, 6, 7, 7, 8];
const MAKER_GROUPS = [3, 3, 3, 4, 4, 0, 1];
/** Groups that own the liquidity at a level, by how far it is from the touch. */
const OWNERS_NEAR = [3, 3, 4, 1];
const OWNERS_FAR = [0, 0, 1, 3, GROUP_SEEDED];
/** Levels of each side, counted from the touch, whose owners are reported (the protocol says 20). */
const OWN_LEVELS = 20;
/** Long-run basis of the reference over the fair value, in ticks (`ref_base_ticks` of the feed). */
const BASIS_TICKS = 12;
/** Lanes of the running hash: eight 32-bit lanes give the 64 hex characters of `slow.hash.log`. */
const HASH_LANES = 8;
/** Latency samples drawn per group and direction for one low-cadence block, at most. */
const MAX_LATENCY_SAMPLES = 48;
/** Tick and lot of the feed (0.01 USDT, 1e-5 BTC). */
const TICK_SIZE = 0.01;
const LOT_SIZE = 0.00001;
/** Starting balance of every agent, in base units (BTC); the quote balance starts at its value at the base price. */
const START_BASE = 10;

function medianOf(profile: LatencyProfile): number {
  return "median" in profile ? profile.median : (profile.low + profile.high) / 2;
}

const MAX_LEVELS_PER_SIDE = 300;
const MIN_LEVELS_PER_SIDE = 150;
const MAX_WALK = 15;
const MAX_TRADE_LOTS = 3_000_000;

/** One side of the generator's own book. Deliberately simple and independent of the store's `BookSide`. */
class Side {
  readonly sign: 1 | -1;
  readonly qty = new Map<number, number>();
  /** Occupied prices in no particular order, for uniform sampling. */
  readonly list: number[] = [];
  private readonly pos = new Map<number, number>();
  /** Best price, or NaN when the side is empty. */
  best = Number.NaN;
  /** Changes of the quantum in progress: price → quantity after. */
  changes = new Map<number, number>();

  constructor(sign: 1 | -1) {
    this.sign = sign;
  }

  get size(): number {
    return this.list.length;
  }

  set(price: number, q: number): void {
    const had = this.qty.has(price);
    if (q > 0) {
      this.qty.set(price, q);
      if (!had) {
        this.pos.set(price, this.list.length);
        this.list.push(price);
        if (!(this.best === this.best) || (price - this.best) * this.sign > 0) this.best = price;
      }
      this.changes.set(price, q);
      return;
    }
    if (!had) return;
    this.qty.delete(price);
    const at = this.pos.get(price)!;
    const lastPrice = this.list.pop()!;
    if (lastPrice !== price) {
      this.list[at] = lastPrice;
      this.pos.set(lastPrice, at);
    }
    this.pos.delete(price);
    this.changes.set(price, 0);
    if (price === this.best) this.findBest();
  }

  private findBest(): void {
    if (this.list.length === 0) {
      this.best = Number.NaN;
      return;
    }
    // Levels are dense near the touch, so the next best is almost always a few ticks away.
    let p = this.best;
    for (let i = 0; i < 4096; i++) {
      p -= this.sign;
      if (this.qty.has(p)) {
        this.best = p;
        return;
      }
    }
    let best = this.list[0];
    for (const price of this.list) if ((price - best) * this.sign > 0) best = price;
    this.best = best;
  }
}

export interface BookSnapshot {
  /** `[price offset, lots]`, sorted by ascending price. */
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
}

export class SyntheticMarket {
  readonly options: SyntheticOptions;
  private readonly rng: Rng;
  private readonly bids = new Side(1);
  private readonly asks = new Side(-1);
  /** Index of the next quantum to generate. */
  private q = 0;
  /** Latent fair value, in tick offsets. */
  private fair = 0.5;
  private basis = BASIS_TICKS;
  private lastSign = 1;
  private events = 0;
  private readonly hash = Uint32Array.from({ length: HASH_LANES }, (_, lane) => (0x811c9dc5 ^ Math.imul(lane, 0x9e3779b9)) >>> 0);
  /** What the low-cadence block says about pacing; the source that paces the market keeps it up to date. */
  readonly perf = { speed: 1, lagMs: 0 };

  /** A second generator for everything about the agents, so the market itself does not depend on it. */
  private readonly agentRng: Rng;
  /** A third one for the latency samples: how the quanta are packed into frames decides when it is used. */
  private readonly latencyRng: Rng;
  /**
   * Per-agent balances, cumulative maker and taker notional and cumulative fees per asset, in asset units as the
   * protocol sends them (quote, notional and quote fees in USDT, base and base fees in BTC).
   */
  private readonly quote = new Float64Array(AGENTS);
  private readonly base = new Float64Array(AGENTS).fill(START_BASE);
  private readonly makerNotional = new Float64Array(AGENTS);
  private readonly takerNotional = new Float64Array(AGENTS);
  private readonly feeQuote = new Float64Array(AGENTS);
  private readonly feeBase = new Float64Array(AGENTS);
  /** Order messages since the last low-cadence block, `[group * 4 + kind]`, to size the latency samples. */
  private readonly sinceSlow = new Float64Array(GROUPS.length * 4);
  private eventsAtSlow = 0;
  private slowAtQ = 0;

  constructor(options: Partial<SyntheticOptions> = {}) {
    this.options = { ...DEFAULT_SYNTHETIC_OPTIONS, ...options };
    this.rng = new Rng(this.options.seed);
    this.agentRng = new Rng((this.options.seed ^ 0x5bd1e995) >>> 0);
    this.latencyRng = new Rng((this.options.seed ^ 0x27d4eb2f) >>> 0);
    this.quote.fill(START_BASE * this.options.priceBase * TICK_SIZE);
    this.seedBook();
  }

  /** Index of the next quantum `nextFrame` will produce. */
  get nextQuantum(): number {
    return this.q;
  }

  hello(): HelloMessage {
    const groups: FeedGroup[] = GROUPS.map((group, g) => ({
      g,
      name: group.name,
      kind: group.kind,
      count: group.count,
      first_agent: FIRST_AGENT[g],
      latency: { inbound: medianOf(group.inbound), outbound: medianOf(group.outbound) },
    }));
    return {
      t: "hello",
      proto: PROTO_VERSION,
      server: "synthetic/0",
      session: {
        id: `synthetic-${this.options.seed}`,
        name: "synthetic",
        kind: "live",
        quantum_ns: this.options.quantumNs,
        horizon_ns: this.options.horizonNs,
        warmup_ns: Math.min(this.options.warmupNs, this.options.horizonNs),
        spec: { preset: "synthetic", window: "synthetic", seed: this.options.seed, seats: [], overrides: {}, actions: [] },
        feeds: [
          {
            feed: 0,
            label: "synthetic",
            source: "sim",
            symbol: "BTCUSDT",
            tick_size: TICK_SIZE,
            lot_size: LOT_SIZE,
            price_base: this.options.priceBase,
            // The reference prints are the fair value plus a basis that reverts to 12 ticks.
            ref_base_ticks: BASIS_TICKS,
            caps: {
              interactive: false,
              groups: true,
              order_counts: true,
              l3: true,
              accounts: true,
              reference: true,
              hashes: true,
            },
            groups,
            window: { label: "synthetic" },
          },
        ],
      },
    };
  }

  /** The generator's own book, for tests that compare it with what a store rebuilt. */
  snapshot(): BookSnapshot {
    const sorted = (side: Side) =>
      [...side.qty.entries()].sort((a, b) => a[0] - b[0]) as Array<[number, number]>;
    return { bids: sorted(this.bids), asks: sorted(this.asks) };
  }

  /**
   * Generates the next frame. It holds at most `maxQuanta` quanta and never runs past a key-frame boundary,
   * so a key frame always starts its own frame.
   */
  nextFrame(maxQuanta = 1): FrameMessage {
    const { quantumNs, keyFrameNs } = this.options;
    const keyEvery = Math.max(1, Math.round(keyFrameNs / quantumNs));
    const q0 = this.q;
    const key = q0 % keyEvery === 0;
    const untilKey = keyEvery - (q0 % keyEvery);
    const n = Math.max(1, Math.min(maxQuanta, untilKey));

    const bk: number[] = [];
    const bs: number[] = [];
    const bp: number[] = [];
    const bq: number[] = [];
    const l1bb = new Int32Array(n);
    const l1bq = new Float64Array(n);
    const l1ba = new Int32Array(n);
    const l1aq = new Float64Array(n);
    const tr = { ts: [] as number[], p: [] as number[], q: [] as number[], a: [] as number[], tg: [] as number[], mg: [] as number[], pb: [] as number[], pa: [] as number[] };
    const ref = { ts: [] as number[], p: [] as number[], s: [] as number[] };
    const flow = { k: [] as number[], g: [] as number[], kind: [] as number[], c: [] as number[] };
    let slow = false;

    for (let k = 0; k < n; k++) {
      this.bids.changes = new Map();
      this.asks.changes = new Map();
      this.stepQuantum(tr, ref);
      // The first quantum of a key frame lists the complete book at its end (the levels it removed are simply
      // not mentioned); every other quantum lists the levels it changed.
      const full = key && k === 0;
      for (const [side, sign] of [[this.bids, 1], [this.asks, -1]] as const) {
        for (const [price, qty] of full ? side.qty : side.changes) {
          bk.push(k);
          bs.push(sign);
          bp.push(price);
          bq.push(qty);
        }
      }
      const changed = this.bids.changes.size + this.asks.changes.size;
      this.events += changed;
      const bb = this.bids.best;
      const ba = this.asks.best;
      l1bb[k] = bb === bb ? bb : EMPTY_PRICE;
      l1ba[k] = ba === ba ? ba : EMPTY_PRICE;
      l1bq[k] = bb === bb ? this.bids.qty.get(bb)! : 0;
      l1aq[k] = ba === ba ? this.asks.qty.get(ba)! : 0;
      for (let lane = 0; lane < HASH_LANES; lane++) {
        this.hash[lane] = Math.imul(this.hash[lane] ^ (l1bb[k] + changed + lane * l1ba[k]), 0x01000193 + 2 * lane);
      }

      // Order messages by group and kind, at the rates of the model; busier quanta send more of them.
      const activity = (0.4 + (0.6 * changed) / 35) * (quantumNs / 1e9);
      for (let g = 0; g < GROUPS.length; g++) {
        const rates = GROUPS[g].rates;
        for (let kind = 0; kind < 4; kind++) {
          if (rates[kind] === 0) continue;
          const count = this.agentRng.poisson(Math.min(30, rates[kind] * activity));
          if (count === 0) continue;
          flow.k.push(k);
          flow.g.push(g);
          flow.kind.push(kind);
          flow.c.push(count);
          this.sinceSlow[g * 4 + kind] += count;
        }
      }
      if (((this.q + 1) * quantumNs) % 1e9 === 0) slow = true;
      this.q++;
    }

    const frame: FrameMessage = {
      t: "f",
      feed: 0,
      q0,
      n,
      l1: { bb: l1bb, bq: l1bq, ba: l1ba, aq: l1aq },
      book: {
        key,
        k: Uint16Array.from(bk),
        s: Int8Array.from(bs),
        p: Int32Array.from(bp),
        q: Float64Array.from(bq),
      },
      tr: {
        ts: Float64Array.from(tr.ts),
        p: Int32Array.from(tr.p),
        q: Float64Array.from(tr.q),
        a: Int8Array.from(tr.a),
        tg: Uint8Array.from(tr.tg),
        mg: Uint8Array.from(tr.mg),
        pb: Int32Array.from(tr.pb),
        pa: Int32Array.from(tr.pa),
        fl: new Uint8Array(tr.ts.length),
      },
      ref: { ts: Float64Array.from(ref.ts), p: Int32Array.from(ref.p), s: Int8Array.from(ref.s) },
      flow: {
        k: Uint16Array.from(flow.k),
        g: Uint8Array.from(flow.g),
        kind: Uint8Array.from(flow.kind),
        c: Uint32Array.from(flow.c),
      },
    };
    if (slow) frame.slow = this.slowBlock();
    return frame;
  }

  /** The low-cadence block: the state of the agents at the end of the quantum just generated. */
  private slowBlock(): SlowBlock {
    const { quantumNs } = this.options;
    const seconds = Math.max(quantumNs / 1e9, ((this.q - this.slowAtQ) * quantumNs) / 1e9);
    const eventsPerSecond = (this.events - this.eventsAtSlow) / seconds;
    this.eventsAtSlow = this.events;
    this.slowAtQ = this.q;
    const block: SlowBlock = {
      acct: {
        quote: this.quote.slice(),
        base: this.base.slice(),
        mkr: this.makerNotional.slice(),
        tkr: this.takerNotional.slice(),
        feeq: this.feeQuote.slice(),
        feeb: this.feeBase.slice(),
      },
      lat: this.latencySamples(),
      own: this.owners(),
      hash: { log: Array.from(this.hash, (lane) => lane.toString(16).padStart(8, "0")).join(""), events: this.events },
      perf: { speed: this.perf.speed, lag_ms: this.perf.lagMs, events_per_s: Math.round(eventsPerSecond) },
    };
    this.sinceSlow.fill(0);
    return block;
  }

  /** Latency samples of the order messages since the last block, binned as the simulator's probes bin them. */
  private latencySamples(): NonNullable<SlowBlock["lat"]> {
    const rng = this.latencyRng;
    const rows = new Map<number, number>();
    for (let g = 0; g < GROUPS.length; g++) {
      let messages = 0;
      for (let kind = 0; kind < 4; kind++) messages += this.sinceSlow[g * 4 + kind];
      const samples = Math.min(MAX_LATENCY_SAMPLES, messages);
      for (let dir = 0; dir < 2; dir++) {
        // Protocol directions: 0 towards the agent (the probe's outbound, exchange → agent), 1 towards the
        // exchange (the probe's inbound, agent → exchange).
        const profile = dir === LATENCY_TO_AGENT ? GROUPS[g].outbound : GROUPS[g].inbound;
        for (let i = 0; i < samples; i++) {
          const ns = "median" in profile ? profile.median * Math.exp(profile.sigma * rng.normal()) : profile.low + rng.float() * (profile.high - profile.low);
          const key = (g * 2 + dir) * 256 + latencyBin(ns);
          rows.set(key, (rows.get(key) ?? 0) + 1);
        }
      }
    }
    const keys = [...rows.keys()].sort((a, b) => a - b);
    return {
      g: Uint8Array.from(keys, (key) => Math.floor(key / 512)),
      dir: Uint8Array.from(keys, (key) => Math.floor(key / 256) % 2),
      bin: Uint8Array.from(keys, (key) => key % 256),
      c: Uint32Array.from(keys, (key) => rows.get(key)!),
    };
  }

  /**
   * Who owns the liquidity of the levels nearest to the touch. The split of a level depends only on its side
   * and price, so a level keeps its owners from one block to the next.
   */
  private owners(): NonNullable<SlowBlock["own"]> {
    const s: number[] = [];
    const p: number[] = [];
    const g: number[] = [];
    const q: number[] = [];
    for (const side of [this.bids, this.asks]) {
      if (!(side.best === side.best)) continue;
      let found = 0;
      for (let d = 0; d < 4096 && found < OWN_LEVELS; d++) {
        const price = side.best - side.sign * d;
        const qty = side.qty.get(price);
        if (qty === undefined) continue;
        found++;
        let h = Math.imul(price ^ (side.sign > 0 ? 0x9e3779b9 : 0x7f4a7c15), 0x85ebca6b);
        h = (h ^ (h >>> 13)) >>> 0;
        const pool = d < 6 ? OWNERS_NEAR : OWNERS_FAR;
        const first = pool[h % pool.length];
        const second = pool[(h >>> 8) % pool.length];
        const share = first === second ? 1 : 0.5 + ((h >>> 16) % 40) / 100;
        const firstQty = Math.max(1, Math.round(qty * share));
        s.push(side.sign);
        p.push(price);
        g.push(first);
        q.push(Math.min(qty, firstQty));
        if (firstQty < qty) {
          s.push(side.sign);
          p.push(price);
          g.push(second);
          q.push(qty - firstQty);
        }
      }
    }
    return { s: Int8Array.from(s), p: Int32Array.from(p), g: Uint8Array.from(g), q: Float64Array.from(q) };
  }

  private seedBook(): void {
    this.bids.set(0, this.levelSize(1));
    this.asks.set(1, this.levelSize(1));
    for (const side of [this.bids, this.asks]) {
      const opposite = side === this.bids ? this.asks : this.bids;
      let guard = 0;
      while (side.size < 225 && guard++ < 10_000) {
        const d = this.distance();
        const price = side === this.bids ? opposite.best - d : opposite.best + d;
        if (!side.qty.has(price)) side.set(price, this.levelSize(d));
      }
    }
    this.bids.changes = new Map();
    this.asks.changes = new Map();
  }

  /** Distance, in ticks, from the opposite best: dense near the touch, thinner out to ~1 000 ticks, far tail. */
  private distance(): number {
    const u = this.rng.float();
    if (u < 0.55) return 1 + Math.floor(this.rng.exp(25));
    if (u < 0.9) return 1 + Math.floor(this.rng.exp(280));
    return 1000 + Math.floor(this.rng.exp(4000));
  }

  /** Resting size of a level, in lots: log-normal around 0.05 base units, larger far from the touch. */
  private levelSize(distance: number): number {
    const scale = distance > 1000 ? 20_000 : 5_000;
    return Math.max(1, Math.round(scale * Math.exp(1.1 * this.rng.normal())));
  }

  private stepQuantum(
    tr: { ts: number[]; p: number[]; q: number[]; a: number[]; tg: number[]; mg: number[]; pb: number[]; pa: number[] },
    ref: { ts: number[]; p: number[]; s: number[] },
  ): void {
    const rng = this.rng;
    const { quantumNs } = this.options;
    const { bids, asks } = this;
    const dt = quantumNs / 1e9;
    const t0 = this.q * quantumNs;
    const tSec = t0 / 1e9;
    const scale = quantumNs / 100_000_000;

    // 1. The fair value diffuses, with a slowly varying volatility and rare jumps; the quotes follow it.
    const vol = 55 * (1 + 0.5 * Math.sin(tSec / 53));
    this.fair += vol * Math.sqrt(dt) * rng.normal();
    if (rng.chance(0.012 * dt)) this.fair += (rng.chance(0.5) ? 1 : -1) * rng.between(80, 320);
    this.reprice(Math.max(4, Math.round(22 * scale)));

    // 2. Market orders: heavy-tailed sizes, signs that lean towards the fair value and persist.
    const rate = Math.min(50, Math.max(10, 30 + 18 * Math.sin((2 * Math.PI * tSec) / 97) + 5 * rng.normal()));
    const orders = rng.poisson(rate * dt);
    if (orders > 0) {
      const times: number[] = [];
      for (let i = 0; i < orders; i++) times.push(t0 + Math.floor(rng.float() * quantumNs));
      times.sort((a, b) => a - b);
      for (const ts of times) this.marketOrder(ts, tr);
    }

    // 3. Limit-order activity up to the budget of changed levels of the quantum.
    const budget = Math.max(3, Math.round(rng.between(10, 60) * scale));
    const target = 225 + 60 * Math.sin(tSec / 131);
    let guard = 0;
    while (bids.changes.size + asks.changes.size < budget && guard++ < budget * 4) {
      const side = rng.chance(0.5) ? bids : asks;
      const opposite = side === bids ? asks : bids;
      if (!(opposite.best === opposite.best)) break;
      const d = this.distance();
      const price = side === bids ? opposite.best - d : opposite.best + d;
      if (side.qty.has(price)) {
        const pRemove = Math.min(0.9, Math.max(0.05, 0.3 + (side.size - target) / target));
        side.set(price, side.size > MIN_LEVELS_PER_SIDE && rng.chance(pRemove) ? 0 : this.levelSize(d));
      } else if (side.size < MAX_LEVELS_PER_SIDE) {
        side.set(price, this.levelSize(d));
      } else {
        // Over the limit: drop the farthest of a few random levels, which keeps the book packed near the mid.
        let far = side.list[rng.int(side.size)];
        for (let i = 0; i < 5; i++) {
          const candidate = side.list[rng.int(side.size)];
          if (Math.abs(candidate - side.best) > Math.abs(far - side.best)) far = candidate;
        }
        if (far !== side.best) side.set(far, 0);
      }
    }

    // 4. The spread closes back to one tick nearly always.
    if (rng.chance(0.985)) this.closeSpread();

    // 5. Reference prints: the fair value plus a slowly moving basis.
    this.basis += -0.02 * (this.basis - BASIS_TICKS) + 1.5 * rng.normal() * Math.sqrt(scale);
    const prints = rng.poisson(15 * dt);
    if (prints > 0) {
      const times: number[] = [];
      for (let i = 0; i < prints; i++) times.push(t0 + Math.floor(rng.float() * quantumNs));
      times.sort((a, b) => a - b);
      for (const ts of times) {
        ref.ts.push(ts);
        ref.p.push(Math.round(this.fair + this.basis + 2 * rng.normal()));
        ref.s.push(rng.chance(0.5) ? 1 : -1);
      }
    }
  }

  /** Makers pull the quotes the fair value has run through, at most `maxMove` ticks per quantum. */
  private reprice(maxMove: number): void {
    const { bids, asks } = this;
    if (!(bids.best === bids.best) || !(asks.best === asks.best)) return;
    const bidStar = Math.floor(this.fair);
    if (bidStar + 1 > asks.best) {
      const target = Math.min(bidStar + 1, asks.best + maxMove);
      for (let p = asks.best; p < target; p++) if (asks.qty.has(p)) asks.set(p, 0);
      if (asks.best === asks.best) bids.set(asks.best - 1, this.levelSize(1));
    } else if (bidStar < bids.best) {
      const target = Math.max(bidStar, bids.best - maxMove);
      for (let p = bids.best; p > target; p--) if (bids.qty.has(p)) bids.set(p, 0);
      if (bids.best === bids.best) asks.set(bids.best + 1, this.levelSize(1));
    }
  }

  private closeSpread(): void {
    const { bids, asks } = this;
    if (!(bids.best === bids.best) || !(asks.best === asks.best)) return;
    if (asks.best - bids.best <= 1) return;
    if (this.fair >= (bids.best + asks.best) / 2) bids.set(asks.best - 1, this.levelSize(1));
    else asks.set(bids.best + 1, this.levelSize(1));
  }

  /**
   * Moves the balances of one agent of each group for a trade (the taker bought when `sign` is +1) and charges
   * the fees as the model does: the buyer pays on the base it receives, the seller on the quote it receives,
   * each at the rate of its group for its role.
   */
  private settle(takerGroup: number, makerGroup: number, sign: number, price: number, qty: number): void {
    const rng = this.agentRng;
    const taker = FIRST_AGENT[takerGroup] + rng.int(GROUPS[takerGroup].count);
    const maker = FIRST_AGENT[makerGroup] + rng.int(GROUPS[makerGroup].count);
    const base = qty * LOT_SIZE;
    const unit = (this.options.priceBase + price) * TICK_SIZE;
    const notional = unit * base;
    const [buyer, seller] = sign > 0 ? [taker, maker] : [maker, taker];
    const takerFees = GROUPS[takerGroup].fees ?? DEFAULT_FEES;
    const makerFees = GROUPS[makerGroup].fees ?? DEFAULT_FEES;
    const buyerRate = (sign > 0 ? takerFees.takerBp : makerFees.makerBp) / 1e4;
    const sellerRate = (sign > 0 ? makerFees.makerBp : takerFees.takerBp) / 1e4;
    const baseFee = base * buyerRate;
    const quoteFee = notional * sellerRate;
    this.base[buyer] += base - baseFee;
    this.quote[buyer] -= notional;
    this.base[seller] -= base;
    this.quote[seller] += notional - quoteFee;
    this.feeBase[buyer] += baseFee;
    this.feeQuote[seller] += quoteFee;
    this.takerNotional[taker] += notional;
    this.makerNotional[maker] += notional;
  }

  private marketOrder(
    ts: number,
    tr: { ts: number[]; p: number[]; q: number[]; a: number[]; tg: number[]; mg: number[]; pb: number[]; pa: number[] },
  ): void {
    const rng = this.rng;
    const { bids, asks } = this;
    if (!(bids.best === bids.best) || !(asks.best === asks.best)) return;
    const mid = (bids.best + asks.best) / 2;
    const pBuy = Math.min(0.92, Math.max(0.08, 0.5 + 0.3 * Math.tanh((this.fair - mid) / 6) + 0.12 * this.lastSign));
    const sign = rng.chance(pBuy) ? 1 : -1;
    this.lastSign = sign;
    const book = sign === 1 ? asks : bids;
    let remaining = Math.min(MAX_TRADE_LOTS, Math.floor(rng.pareto(80, 1.1)));
    const taker = TAKER_GROUPS[rng.int(TAKER_GROUPS.length)];
    for (let walked = 0; walked < MAX_WALK && remaining > 0 && book.size > 1; walked++) {
      const price = book.best;
      const resting = book.qty.get(price)!;
      const fill = Math.min(remaining, resting);
      tr.ts.push(ts);
      tr.p.push(price);
      tr.q.push(fill);
      tr.a.push(sign);
      const maker = MAKER_GROUPS[rng.int(MAKER_GROUPS.length)];
      tr.tg.push(taker);
      tr.mg.push(maker);
      tr.pb.push(bids.best === bids.best ? bids.best : EMPTY_PRICE);
      tr.pa.push(asks.best === asks.best ? asks.best : EMPTY_PRICE);
      this.settle(taker, maker, sign, price, fill);
      book.set(price, resting - fill);
      remaining -= fill;
      this.events++;
    }
  }
}
