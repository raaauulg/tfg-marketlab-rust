// Test double of a live session of the Laboratorio, for the end-to-end tests and the screenshots
// (`?labdouble=1`): the synthetic market as world A and, with a twin, a second one as B, taking the control
// messages of a live session (`respec`, `fork`, `inject`; protocol §3) with the same rules and answers, and an
// API client that answers `/api/meta` (the parameter catalog of §6) and `POST /api/validate`.
//
// What the double does to its world is a stand-in for the model, enough to see the screen work: a shock of the
// perpetual moves the latent fair value (and so the quotes and the perpetual), a withdrawal of liquidity and
// changed parameters thin the book near the touch, and the own orders walk the book. Rebuilds take the time the
// server would take (a 25th of the session time), with their progress, and end with a `swap`, a new `hello` and
// a key frame.
//
// URL parameters: `prefill` (simulated seconds of history, 240 by default), `twin=1` (start with B),
// `seats=1` (start with a desk), `scenario=shock` (a shock of −5 bp applied 60 s before the end of the
// history, with B), `rebuild` (how many times faster than real time rebuilds run, 25 by default).

import { useApp } from "../../app/appState";
import REAL_META from "../../../../protocol/fixtures/meta.json";
import { ApiClient, injectLimitsOf, paramsOf, type CreateSessionRequest, type ParamSpec, type ServerMeta, type ValidateResult } from "../../core/api";
import { encodeMessage, GROUP_OWN_DESK, type AckMessage, type FrameMessage, type HelloMessage, type SeatBlock } from "../../core/protocol";
import type { FeedSink, FeedSource, SourceCapabilities, SourceStatus } from "../../core/sources";
import { SyntheticMarket } from "../../core/sources/syntheticMarket";
import { DOUBLE_SERVER } from "./DoubleBadge";
import { useLab } from "./labState";

const QUANTUM_NS = 100_000_000;
const PRICE_BASE = 8_500_000;
/** Seed of the double's own synthetic world (not the model's). */
const SEED = 7;
/** The preset the double runs: its own, with the catalog of a server preset (that of `CATALOG_OF`). */
const PRESET = "doble";
const CATALOG_OF = "referencia-26sep";
/** The made-up window of the double (no real tape behind it). */
const WINDOW = "double";
/** Ticks from the touch the thinning of the book reaches. */
const THIN_TICKS = 60;

/**
 * `/api/meta` as the server answers it (`protocol/fixtures/meta.json`, written by the server's tests): the
 * catalog of a server preset, with its ranges, calibrated domains and fixed parameters, and the ranges of the
 * injections, under a preset of the double's own (its seed, a made-up window), listed first; the server's
 * presets follow, for the windows a new session may take.
 */
const REAL = REAL_META as unknown as ServerMeta;
export const DOUBLE_META: ServerMeta = {
  ...REAL,
  server: DOUBLE_SERVER,
  presets: [
    {
      id: PRESET,
      window: WINDOW,
      label: "test double (made-up data)",
      role: "test double of the Laboratorio: a synthetic market, not the model",
      seed: SEED,
      duration_s: 21_600,
      max_duration_s: 21_600,
      warmup_s: 0,
      default: false,
      available: true,
      missing: null,
      seeds: [{ seed: SEED, role: "reference", note: "seed of the double" }],
    },
    ...(REAL.presets ?? []),
  ] as ServerMeta["presets"],
  params: { ...REAL.params, [PRESET]: paramsOf(REAL, CATALOG_OF).map((spec) => (spec.id === "seed" ? { ...spec, default: SEED } : spec)) },
};

export const DOUBLE_PARAMS: ParamSpec[] = paramsOf(DOUBLE_META, PRESET);

/** What `POST /api/validate` answers for a set of overrides, with the server's rules (`check_overrides`). */
export function validateOverrides(overrides: Record<string, unknown>): ValidateResult {
  const errors: ValidateResult["errors"] = [];
  const outside: string[] = [];
  for (const [id, value] of Object.entries(overrides)) {
    const spec = DOUBLE_PARAMS.find((candidate) => candidate.id === id);
    if (!spec) {
      errors.push({ param: id, message: `unknown parameter "${id}"` });
      continue;
    }
    const unit = spec.unit ? ` ${spec.unit}` : "";
    if (typeof value !== "number") errors.push({ param: id, message: `${id} must be a number, got ${String(value)}` });
    else if (spec.fixed) errors.push({ param: id, message: `${id} cannot be changed: ${String(spec.note)}` });
    else if (!Number.isFinite(value)) errors.push({ param: id, message: `${id} must be a finite number` });
    else if (spec.kind === "int" && !Number.isInteger(value)) errors.push({ param: id, message: `${id} must be a whole number` });
    else if (value < spec.ui[0] || value > spec.ui[1]) errors.push({ param: id, message: `${id} must be between ${spec.ui[0]} and ${spec.ui[1]}${unit}, got ${value}` });
    else if (spec.calibrated && (value < spec.calibrated[0] - 1e-12 || value > spec.calibrated[1] + 1e-12)) outside.push(id);
  }
  return { ok: errors.length === 0, errors, outside };
}

/** An API client that answers as the server would for the Laboratorio. */
export function doubleApi(): ApiClient {
  const answer = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const path = new URL(url, "http://double").pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (path === "/api/meta") return answer(200, DOUBLE_META);
      if (path === "/api/validate") return answer(200, validateOverrides((body.overrides as Record<string, unknown>) ?? {}));
      if (path === "/api/sessions" && init?.method === "POST") return answer(200, { id: "lab-double", preset: PRESET, state: "running" });
      if (path === "/api/sessions") return answer(200, []);
      return answer(404, { error: "not in the double" });
    },
    { double: true },
  );
  return new ApiClient({ fetch });
}

// ---------------------------------------------------------------------------------------------- the world

interface SideLike {
  readonly sign: 1 | -1;
  readonly qty: Map<number, number>;
  readonly size: number;
  best: number;
  set(price: number, q: number): void;
}

type Trades = { ts: number[]; p: number[]; q: number[]; a: number[]; tg: number[]; mg: number[]; pb: number[]; pa: number[] };

interface MarketInternals {
  bids: SideLike;
  asks: SideLike;
  fair: number;
  stepQuantum(tr: Trades, ref: { ts: number[]; p: number[]; s: number[] }): void;
}

interface Shock {
  atNs: number;
  bp: number;
  durationNs: number;
  rampNs: number;
}

interface Withdrawal {
  atNs: number;
  fraction: number;
  durationNs: number;
}

interface OpenOrder {
  order_id: number;
  cid: string;
  side: 1 | -1;
  price: number;
  remaining: number;
}

interface Desk {
  pos: number;
  cash: number;
  open: OpenOrder[];
  reports: Array<Record<string, unknown>>;
  next: number;
}

interface PendingOrder {
  side: 1 | -1;
  qty: number;
  limit: number | null;
  /** A passive limit: refused (`crossed`, with the opposite best price) if it would take at its boundary. */
  postOnly: boolean;
  cid: string;
  done(fills: number, boundaryNs: number): void;
  crossed(touch: number, boundaryNs: number): void;
}

/** A small hash of a price, in [0, 1), so a thinned level stays thinned from one quantum to the next. */
function unit(price: number, salt: number): number {
  let h = Math.imul(price ^ salt, 0x85ebca6b);
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** How much a set of overrides thins the book, in the double: the further from v1.0, the thinner. */
export function thinningOf(overrides: Record<string, number>): number {
  let sum = 0;
  for (const [id, value] of Object.entries(overrides)) {
    const spec = DOUBLE_PARAMS.find((candidate) => candidate.id === id);
    if (!spec || spec.fixed || id === "seed" || id === "desk.latency") continue;
    const base = spec.default === 0 ? 1 : Math.abs(spec.default);
    sum += Math.min(1.5, Math.abs(value - spec.default) / base);
  }
  return Math.min(0.6, 0.3 * sum);
}

export class World {
  readonly market: SyntheticMarket;
  private readonly inner: MarketInternals;
  readonly shocks: Shock[] = [];
  readonly withdrawals: Withdrawal[] = [];
  private readonly orders: PendingOrder[] = [];
  desk: Desk | null = null;
  thin: number;
  private shockApplied = 0;
  forceKey = false;
  feed = 0;

  constructor(seed: number, thin: number, seats: number) {
    this.market = new SyntheticMarket({ seed, quantumNs: QUANTUM_NS, priceBase: PRICE_BASE });
    this.thin = thin;
    if (seats > 0) this.desk = { pos: 0, cash: 0, open: [], reports: [], next: 1 };
    this.inner = this.market as unknown as MarketInternals;
    const step = this.inner.stepQuantum.bind(this.market);
    this.inner.stepQuantum = (tr, ref) => {
      this.beforeStep();
      step(tr, ref);
      this.afterStep(tr);
    };
  }

  get q(): number {
    return this.market.nextQuantum;
  }

  /** Generates history without delivering it. */
  fastForward(toQ: number): void {
    while (this.market.nextQuantum < toQ) this.market.nextFrame(Math.min(50, toQ - this.market.nextQuantum));
  }

  frame(maxQuanta: number): FrameMessage {
    const frame = this.market.nextFrame(this.forceKey ? 1 : maxQuanta);
    frame.feed = this.feed;
    if (this.forceKey) {
      this.forceKey = false;
      if (frame.book && !frame.book.key) {
        // The first frame after a swap rebuilds the book: the full book at the end of its first quantum.
        const snapshot = this.market.snapshot();
        const rows = [...snapshot.bids.map(([p, q]) => [1, p, q]), ...snapshot.asks.map(([p, q]) => [-1, p, q])];
        frame.book = { key: true, k: new Uint16Array(rows.length), s: Int8Array.from(rows, (r) => r[0]), p: Int32Array.from(rows, (r) => r[1]), q: Float64Array.from(rows, (r) => r[2]) };
      }
    }
    if (frame.slow && this.desk) {
      const desk = this.desk;
      const seat: SeatBlock = { seat: 0, pos: desk.pos, cash: desk.cash, open: desk.open.map((order) => ({ ...order })), reports: desk.reports.slice(-20) };
      frame.slow = { ...frame.slow, seats: [seat] };
    }
    return frame;
  }

  order(order: PendingOrder): void {
    this.orders.push(order);
  }

  cancel(orderId: number | string | null): number[] {
    const desk = this.desk;
    if (!desk) return [];
    const reached = desk.open.filter((order) => orderId === null || String(order.order_id) === String(orderId));
    for (const order of reached) {
      const side = order.side > 0 ? this.inner.bids : this.inner.asks;
      const price = order.price - PRICE_BASE;
      const resting = side.qty.get(price) ?? 0;
      side.set(price, Math.max(0, resting - order.remaining));
      desk.reports.push({ ts: this.q * QUANTUM_NS, status: "CANCELED", qty: 0, remaining: 0, order_id: order.order_id });
    }
    desk.open = desk.open.filter((order) => !reached.includes(order));
    return reached.map((order) => order.order_id);
  }

  private beforeStep(): void {
    const tNs = this.q * QUANTUM_NS;
    let bp = 0;
    for (const shock of this.shocks) {
      if (tNs < shock.atNs || tNs >= shock.atNs + shock.durationNs) continue;
      bp += shock.bp * (shock.rampNs > 0 ? Math.min(1, (tNs - shock.atNs) / shock.rampNs) : 1);
    }
    const target = bp * 1e-4 * PRICE_BASE;
    this.inner.fair += target - this.shockApplied;
    this.shockApplied = target;
  }

  private afterStep(tr: Trades): void {
    const tNs = this.q * QUANTUM_NS;
    let fraction = this.thin;
    for (const w of this.withdrawals) if (tNs >= w.atNs && tNs < w.atNs + w.durationNs) fraction = Math.max(fraction, w.fraction);
    if (fraction > 0) {
      for (const side of [this.inner.bids, this.inner.asks]) {
        const best = side.best;
        if (!(best === best)) continue;
        for (let d = 1; d <= THIN_TICKS; d++) {
          const price = best - side.sign * d;
          if (side.qty.has(price) && unit(price, side.sign > 0 ? 17 : 29) < fraction) side.set(price, 0);
        }
      }
    }
    while (this.orders.length > 0) this.walk(this.orders.shift()!, tr, tNs);
  }

  /** An own order: it takes the opposite side up to its limit, and what is left rests at the limit. */
  private walk(order: PendingOrder, tr: Trades, tNs: number): void {
    const desk = this.desk ?? (this.desk = { pos: 0, cash: 0, open: [], reports: [], next: 1 });
    const { bids, asks } = this.inner;
    const book = order.side > 0 ? asks : bids;
    let remaining = order.qty;
    let fills = 0;
    const limit = order.limit === null ? null : order.limit - PRICE_BASE;
    const ts = tNs + QUANTUM_NS / 2;
    if (order.postOnly && limit !== null && book.best === book.best && (book.best - limit) * order.side <= 0) {
      order.crossed(PRICE_BASE + book.best, tNs);
      return;
    }
    for (let walked = 0; walked < 2000 && remaining > 0 && book.size > 1; walked++) {
      const price = book.best;
      if (limit !== null && (price - limit) * order.side > 0) break;
      const resting = book.qty.get(price)!;
      const fill = Math.min(remaining, resting);
      tr.ts.push(ts);
      tr.p.push(price);
      tr.q.push(fill);
      tr.a.push(order.side);
      tr.tg.push(GROUP_OWN_DESK);
      tr.mg.push(walked % 2 === 0 ? 3 : 4);
      tr.pb.push(bids.best);
      tr.pa.push(asks.best);
      book.set(price, resting - fill);
      remaining -= fill;
      fills++;
      desk.pos += order.side * fill;
      desk.cash -= order.side * fill * (PRICE_BASE + price);
      desk.reports.push({ ts, status: remaining > 0 ? "PARTIALLY_FILLED" : "FILLED", qty: fill, price: PRICE_BASE + price, remaining, cid: order.cid });
    }
    if (remaining > 0 && limit !== null) {
      const side = order.side > 0 ? bids : asks;
      side.set(limit, (side.qty.get(limit) ?? 0) + remaining);
      desk.open.push({ order_id: 10_000 + desk.next++, cid: order.cid, side: order.side, price: order.limit!, remaining });
      desk.reports.push({ ts, status: "ACCEPTED", qty: 0, price: order.limit, remaining, cid: order.cid });
    }
    order.done(fills, tNs);
  }
}

// --------------------------------------------------------------------------------------------- the source

interface Job {
  startedMs: number;
  durationMs: number;
  lastReportMs: number;
  finish(): void;
}

export interface LabDoubleOptions {
  prefillSeconds: number;
  twin: boolean;
  seats: number;
  scenario: "none" | "shock";
  /** How many times faster than real time a rebuild runs. */
  rebuildSpeed: number;
  /** Overrides and horizon of a session made with them (`newSession`). */
  overrides?: Record<string, number>;
  horizonS?: number;
}

/** Wall time of a rebuild that catches up with `sessionNs` of session time, in ms. */
export function rebuildMs(sessionNs: number, rebuildSpeed: number): number {
  return Math.max(1200, sessionNs / 1e6 / rebuildSpeed);
}

export class LabDoubleSource implements FeedSource {
  readonly kind = "live";
  readonly capabilities: SourceCapabilities = { pause: true, step: true, speeds: [1, 5, 20, 100], seek: false, inject: true };
  status: SourceStatus = "idle";
  speed = 1;
  readonly error = null;
  backfill: { fromQ: number; toQ: number } | null = null;
  /** Progress of the rebuild under way, as the live source reports it. */
  materialising: number | null = null;

  private sink: FeedSink | null = null;
  private a: World;
  private b: World | null = null;
  /** Per feed, the first quantum whose frames are of the world of that feed (`since_q`, protocol §3.1). */
  private sinceQ: [number, number] = [0, 0];
  private overrides: Record<string, number> = {};
  private seats: number;
  private readonly actions: Array<Record<string, unknown>> = [];
  private job: Job | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private owed = 0;
  private cidSeq = 1;
  /** Actions held for their instant (`at_ns` of an order or a withdrawal): applied at the first boundary after. */
  private held: Array<{ kind: string; atNs: number; apply(): void }> = [];
  private readonly options: LabDoubleOptions;

  constructor(options: Partial<LabDoubleOptions> = {}) {
    this.options = { prefillSeconds: 240, twin: false, seats: 0, scenario: "none", rebuildSpeed: 25, ...options };
    this.seats = this.options.seats;
    this.overrides = { ...(this.options.overrides ?? {}) };
    this.a = new World(SEED, thinningOf(this.overrides), this.seats);
    if (this.options.twin || this.options.scenario === "shock") this.b = this.twinOf(this.a);
  }

  private twinOf(a: World): World {
    const b = new World(SEED, thinningOf(this.overrides), 0);
    b.feed = 1;
    b.fastForward(a.q);
    b.forceKey = true;
    return b;
  }

  private get nowNs(): number {
    return this.a.q * QUANTUM_NS;
  }

  hello(): HelloMessage {
    const hello = this.a.market.hello();
    const feed0 = { ...hello.session.feeds[0], label: "A", caps: { ...hello.session.feeds[0].caps, interactive: true }, window: { label: "made-up" }, since_q: this.sinceQ[0] };
    const feeds = [feed0];
    if (this.b) feeds.push({ ...feed0, feed: 1, label: "B", since_q: this.sinceQ[1], caps: { ...feed0.caps, interactive: false } });
    // As the server (§2.1): the shock in the log, values outside the validated domain, and a stress test (a
    // parameter of the world changed, or a shock or a withdrawal in the log).
    const kinds = this.actions.map((record) => (record.action as { kind?: string }).kind);
    const changed = Object.keys(this.overrides).filter((id) => id !== "seed" && id !== "desk.latency");
    const caveats = [
      ...(kinds.includes("perp_shock") ? ["intensity_fixed"] : []),
      ...(validateOverrides(this.overrides).outside.length > 0 ? ["outside_domain"] : []),
      ...(changed.length > 0 || kinds.includes("perp_shock") || kinds.includes("liquidity_withdrawal") ? ["stress"] : []),
    ];
    hello.server = DOUBLE_SERVER;
    if (this.options.horizonS !== undefined) hello.session.horizon_ns = this.options.horizonS * 1e9;
    hello.session = {
      ...hello.session,
      id: "lab-double",
      name: "test-double",
      spec: {
        ...hello.session.spec,
        preset: PRESET,
        window: WINDOW,
        seed: DOUBLE_PARAMS.find((spec) => spec.id === "seed")?.default ?? SEED,
        seats: this.seats > 0 ? [{ inbound_ns: 2e6, outbound_ns: 2e6 }] : [],
        overrides: { ...this.overrides },
        actions: this.actions.map((record) => ({ ...record })),
        probes: true,
      } as HelloMessage["session"]["spec"],
      feeds,
      ...({ caveats } as object),
    };
    return hello;
  }

  open(sink: FeedSink): void {
    this.sink = sink;
    this.send(this.hello());
    this.event("status", { state: "running", speed: this.speed });
    const prefill = Math.round((this.options.prefillSeconds * 1e9) / QUANTUM_NS);
    if (this.options.scenario === "shock") {
      // History up to the shock, then the shock as an accepted action, then the rest of the history.
      const at = Math.max(10, prefill - 600);
      this.emit(at - this.a.q, 10);
      this.applyShock({ kind: "perp_shock", bp: -5, duration_ns: 60e9 }, this.nowNs + QUANTUM_NS);
      this.send(this.hello());
    }
    this.emit(prefill - this.a.q, 10);
    this.setStatus("playing");
    this.startTimer();
  }

  /**
   * A new session (`POST /api/sessions` of the server): the double starts over, from t = 0, with the overrides,
   * the horizon and the seats asked for, and without a twin. Its window is always its own.
   */
  newSession(request: CreateSessionRequest): void {
    const overrides: Record<string, number> = {};
    for (const [id, value] of Object.entries(request.overrides ?? {})) if (typeof value === "number") overrides[id] = value;
    const next = new LabDoubleSource({
      ...this.options,
      twin: false,
      scenario: "none",
      seats: request.seats ?? this.seats,
      overrides,
      ...(typeof request.duration_s === "number" ? { horizonS: request.duration_s } : {}),
    });
    useApp.getState().start(next);
  }

  close(): void {
    this.stopTimer();
    this.sink = null;
    this.status = "idle";
  }

  play(): void {
    if (!this.sink || this.status === "playing") return;
    this.setStatus("playing");
    this.startTimer();
  }

  pause(): void {
    if (this.status !== "playing") return;
    this.stopTimer();
    this.setStatus("paused");
  }

  setSpeed(x: number): void {
    this.speed = x > 0 ? x : 1;
    if (this.status === "playing") this.startTimer();
    this.sink?.status(this.status);
  }

  step(quanta: number): void {
    if (this.status === "paused") this.emit(Math.max(1, Math.floor(quanta)), 1);
  }

  inject(action: Record<string, unknown>): Promise<AckMessage> {
    return this.command("inject", { action });
  }

  fork(on: boolean): Promise<AckMessage> {
    return this.command("fork", { on });
  }

  /** The generic control channel of the live source. */
  async command(op: string, fields: Record<string, unknown> = {}): Promise<AckMessage> {
    switch (op) {
      case "respec":
        return this.respec(fields);
      case "fork":
        return this.setFork(fields.on === true);
      case "inject":
        return this.takeAction((fields.action ?? {}) as Record<string, unknown>);
      case "unschedule":
        return this.unschedule(Number(fields.at_ns), String(fields.kind ?? ""));
      default:
        return this.ack(false, `the double does not take ${op}`, "bad_request");
    }
  }

  private ack(ok: boolean, reason?: string, code?: string, data?: Record<string, unknown>): AckMessage {
    return { t: "ack", id: 0, ok, ...(reason ? { reason } : {}), ...(code ? { code } : {}), ...(data ? { data } : {}) };
  }

  /** The answer to an action held for later: accepted at once, with its instant; its event comes when applied. */
  private heldAck(action: Record<string, unknown>): AckMessage {
    return this.ack(true, undefined, undefined, { scheduled: true, at_ns: action.at_ns });
  }

  private unschedule(atNs: number, kind: string): AckMessage {
    const index = this.held.findIndex((item) => item.kind === kind && item.atNs === atNs);
    if (index >= 0) {
      this.held.splice(index, 1);
      return this.ack(true);
    }
    if (kind === "perp_shock" && this.actions.some((record) => (record.action as { kind?: string }).kind === "perp_shock" && record.at_ns === atNs)) {
      return this.ack(false, "a perp_shock already built into the world cannot be withdrawn", "not_scheduled", { built: true });
    }
    return this.ack(false, `no ${kind} held for ${clock(atNs)}`, "not_scheduled");
  }

  /** Applies the held actions whose instant the session has reached. */
  private releaseHeld(): void {
    if (this.held.length === 0) return;
    const now = this.nowNs;
    const due = this.held.filter((item) => item.atNs <= now);
    if (due.length === 0) return;
    this.held = this.held.filter((item) => item.atNs > now);
    for (const item of due) item.apply();
  }

  /** Holds an action for `atNs` when it is later than the next boundary; true when it was held. */
  private hold(kind: string, action: Record<string, unknown>, apply: () => void): boolean {
    const at = typeof action.at_ns === "number" ? action.at_ns : null;
    if (at === null || at <= this.nowNs + QUANTUM_NS) return false;
    this.held.push({ kind, atNs: at, apply });
    return true;
  }

  private respec(fields: Record<string, unknown>): AckMessage {
    if (this.job) return this.ack(false, "a rebuild is already running", "busy");
    const overrides = (fields.overrides ?? this.overrides) as Record<string, number>;
    const check = validateOverrides(overrides);
    if (!check.ok) return this.ack(false, check.errors.map((error) => `${error.param ?? ""}: ${error.message}`).join("; "), "invalid_overrides", { errors: check.errors });
    const twin = fields.twin === true;
    this.startJob(() => {
      const old = this.a;
      this.overrides = { ...overrides };
      const next = new World(SEED, thinningOf(this.overrides), this.seats);
      next.fastForward(old.q);
      next.forceKey = true;
      // As the server: with the twin, B becomes the world replaced; without it, a twin there was stays.
      const q = old.q;
      if (twin) {
        old.feed = 1;
        old.forceKey = true;
        this.b = old;
        this.sinceQ = [q, q];
      } else {
        if (this.b) this.b.forceKey = true;
        this.sinceQ = [q, this.sinceQ[1]];
      }
      this.a = next;
      this.swap("respec");
    });
    return this.ack(true);
  }

  private setFork(on: boolean): AckMessage {
    if (on && !this.b) {
      this.b = this.twinOf(this.a);
      this.sinceQ = [this.sinceQ[0], this.a.q];
    }
    if (!on) this.b = null;
    this.send(this.hello());
    return this.ack(true);
  }

  private takeAction(action: Record<string, unknown>): Promise<AckMessage> | AckMessage {
    const limits = injectLimitsOf(DOUBLE_META);
    const lotSize = this.a.market.hello().session.feeds[0].lot_size;
    const kind = action.kind;
    const inRange = (value: unknown, range: [number, number]) => typeof value === "number" && value >= range[0] && value <= range[1];
    const outOfRange = (field: string, range: [number, number], unit: string) =>
      this.refuse(action, `${field} must be within [${range.join(", ")}]${unit}`, "out_of_range", { field, min: range[0], max: range[1] });
    if (kind !== "perp_shock" && typeof action.at_ns === "number" && action.at_ns < this.nowNs) return this.refuse(action, `at_ns ${clock(action.at_ns)} is in the past`, "too_late", { earliest_ns: this.nowNs + QUANTUM_NS });
    if (kind === "large_order") {
      const [lo, hi] = limits.large_order.qty_base;
      const lots: [number, number] = [Math.round(lo / lotSize), Math.round(hi / lotSize)];
      if (!Number.isInteger(action.qty) || !inRange(action.qty, lots)) return outOfRange("qty", lots, " lots");
      if (action.side !== 1 && action.side !== -1) return this.refuse(action, "side must be +1 or -1", "bad_request");
      if (action.post_only === true && typeof action.limit_price !== "number") return this.refuse(action, "post_only needs limit_price", "bad_request", { field: "post_only" });
      const cid = `desk-0-${this.cidSeq++}`;
      const place = (): Promise<AckMessage> =>
        new Promise((resolve) => {
          this.a.order({
            side: action.side as 1 | -1,
            qty: action.qty as number,
            limit: typeof action.limit_price === "number" ? action.limit_price : null,
            postOnly: action.post_only === true,
            cid,
            done: (_fills, boundary) => {
              this.record({ boundary_ns: boundary, at_ns: boundary, action, cid });
              resolve(this.ack(true));
            },
            crossed: (touch) => resolve(this.refuse(action, `the passive limit would cross the book (best opposite price ${touch} ticks)`, "would_cross", { field: "limit_price", touch })),
          });
        });
      if (this.seats > 0) {
        if (this.hold("large_order", action, () => void place())) return this.heldAck(action);
        return place();
      }
      // A session without seats is rebuilt with one first; the market does not change.
      if (this.job) return this.refuse(action, "a rebuild is already running", "busy");
      return new Promise((resolve) => {
        this.startJob(() => {
          this.seats = 1;
          this.a.desk = { pos: 0, cash: 0, open: [], reports: [], next: 1 };
          this.a.forceKey = true;
          this.swap("seats");
          if (this.hold("large_order", action, () => void place())) resolve(this.heldAck(action));
          else void place().then(resolve);
        });
      });
    }
    if (kind === "cancel" || kind === "cancel_all") {
      const ids = this.a.cancel(kind === "cancel" ? (action.order_id as number | string) : null);
      if (kind === "cancel" && ids.length === 0) return this.refuse(action, `no open order ${String(action.order_id)}`, "unknown_order");
      this.record({ boundary_ns: this.nowNs + QUANTUM_NS, at_ns: this.nowNs + QUANTUM_NS, action, order_ids: ids });
      return this.ack(true);
    }
    if (kind === "perp_shock") {
      if (typeof action.bp !== "number" || !inRange(Math.abs(action.bp), limits.perp_shock.bp_abs)) return outOfRange("bp", limits.perp_shock.bp_abs, " in absolute value");
      if (action.duration_ns !== undefined && !inRange(action.duration_ns, limits.perp_shock.duration_ns)) return outOfRange("duration_ns", limits.perp_shock.duration_ns, " ns");
      if (this.job) return this.refuse(action, "a rebuild is already running", "busy");
      const wallMs = rebuildMs(this.nowNs, this.options.rebuildSpeed);
      const earliest = Math.ceil((this.nowNs + (wallMs / 1000) * this.speed * 1e9 + 2e9) / 1e9) * 1e9;
      const at = typeof action.at_ns === "number" ? action.at_ns : earliest;
      if (at < earliest) return this.refuse(action, `at_ns ${clock(at)} cannot be reached in time: the earliest instant is ${clock(earliest)}`, "too_late", { earliest_ns: earliest });
      const boundary = this.nowNs + QUANTUM_NS;
      this.startJob(() => {
        this.applyShock(action, at, boundary);
        this.a.forceKey = true;
        this.swap("perp_shock");
      });
      // The server answers at once with the instant the shock takes.
      return this.ack(true, undefined, undefined, { at_ns: at });
    }
    if (kind === "liquidity_withdrawal") {
      if (!inRange(action.fraction, limits.liquidity_withdrawal.fraction)) return outOfRange("fraction", limits.liquidity_withdrawal.fraction, "");
      if (!inRange(action.duration_ns, limits.liquidity_withdrawal.duration_ns)) return outOfRange("duration_ns", limits.liquidity_withdrawal.duration_ns, " ns");
      const apply = (): void => {
        const at = this.nowNs + QUANTUM_NS;
        this.a.withdrawals.push({ atNs: at, fraction: action.fraction as number, durationNs: action.duration_ns as number });
        this.record({ boundary_ns: at, at_ns: at, action });
      };
      if (this.hold("liquidity_withdrawal", action, apply)) return this.heldAck(action);
      apply();
      return this.ack(true);
    }
    return this.refuse(action, `unknown action ${String(kind)}`, "bad_request");
  }

  private applyShock(action: Record<string, unknown>, at: number, boundary = at): void {
    const full = { ...action, at_ns: at };
    this.a.shocks.push({ atNs: at, bp: Number(action.bp), durationNs: typeof action.duration_ns === "number" ? action.duration_ns : Infinity, rampNs: typeof action.ramp_ns === "number" ? action.ramp_ns : 0 });
    this.record({ boundary_ns: boundary, at_ns: at, action: full });
  }

  private refuse(action: Record<string, unknown>, reason: string, code: string, data?: Record<string, unknown>): AckMessage {
    this.event("action", { action: { action }, ok: false, reason, code, ...(data ? { data } : {}), q: this.a.q });
    return this.ack(false, reason, code, data);
  }

  private record(record: Record<string, unknown>): void {
    this.actions.push(record);
    this.event("action", { action: record, ok: true, q: Math.round((record.boundary_ns as number) / QUANTUM_NS) });
  }

  private startJob(finish: () => void): void {
    const now = performance.now();
    this.job = { startedMs: now, durationMs: rebuildMs(this.nowNs, this.options.rebuildSpeed), lastReportMs: 0, finish };
    this.materialising = 0;
    this.event("status", { state: "materialising", progress: 0, speed: this.speed });
    // The rebuild runs whether or not the session is playing.
    if (!this.timer) this.startTimer();
  }

  private advanceJob(): void {
    const job = this.job;
    if (!job) return;
    const now = performance.now();
    const progress = Math.min(1, (now - job.startedMs) / job.durationMs);
    this.materialising = progress;
    if (now - job.lastReportMs > 250) {
      job.lastReportMs = now;
      this.event("status", { state: "materialising", progress, speed: this.speed });
    }
    if (progress < 1) return;
    this.job = null;
    this.materialising = null;
    job.finish();
    this.event("status", { state: this.status === "paused" ? "paused" : "running", speed: this.speed });
    if (this.status !== "playing") this.stopTimer();
  }

  private swap(reason: string): void {
    // A rebuild replays every world the session keeps: both are swapped.
    this.event("swap", { feed: 0, reason });
    if (this.b) this.event("swap", { feed: 1, reason });
    this.send(this.hello());
  }

  private send(message: Parameters<typeof encodeMessage>[0]): void {
    this.sink?.message(encodeMessage(message));
  }

  private event(kind: string, fields: Record<string, unknown>): void {
    this.send({ t: "ev", ts: this.nowNs, kind, ...fields });
  }

  private startTimer(): void {
    this.stopTimer();
    this.lastTick = performance.now();
    this.owed = 0;
    this.timer = setInterval(() => this.tick(), 50);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    this.advanceJob();
    if (this.status !== "playing") return;
    const now = performance.now();
    this.owed = Math.min(400, this.owed + ((now - this.lastTick) / 1000) * ((this.speed * 1e9) / QUANTUM_NS));
    this.lastTick = now;
    const due = Math.floor(this.owed + 1e-6);
    if (due < 1) return;
    this.owed -= due;
    this.emit(due, this.speed > 1 ? due : 1);
  }

  private emit(quanta: number, perFrame: number): void {
    let left = quanta;
    while (left > 0 && this.sink) {
      this.releaseHeld();
      // A held action waits for its boundary: no frame runs past it.
      const nextHeld = this.held.reduce((first, item) => Math.min(first, item.atNs), Infinity);
      const untilHeld = Number.isFinite(nextHeld) ? Math.max(1, Math.ceil((nextHeld - this.nowNs) / QUANTUM_NS)) : Infinity;
      const frame = this.a.frame(Math.min(left, perFrame, untilHeld));
      left -= frame.n;
      this.send(frame);
      if (this.b) {
        while (this.b.q < this.a.q) this.send(this.b.frame(this.a.q - this.b.q));
      }
    }
  }

  private setStatus(status: SourceStatus): void {
    this.status = status;
    this.sink?.status(status);
  }
}

function clock(ns: number): string {
  const s = Math.floor(ns / 1e9);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}

/** Starts the Laboratorio on the double, with the options of the address, once the page has its first session. */
export async function startLabDouble(): Promise<LabDoubleSource> {
  for (let i = 0; i < 100 && !useApp.getState().session; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  const params = new URLSearchParams(window.location.search);
  const number = (name: string, fallback: number) => (params.has(name) && Number.isFinite(Number(params.get(name))) ? Number(params.get(name)) : fallback);
  if (!(useLab.getState().api.options.fetch as { double?: boolean }).double) useLab.getState().setApi(doubleApi());
  const source = new LabDoubleSource({
    prefillSeconds: number("prefill", 240),
    twin: params.get("twin") === "1",
    seats: number("seats", 0),
    scenario: params.get("scenario") === "shock" ? "shock" : "none",
    rebuildSpeed: number("rebuild", 25),
  });
  useApp.getState().start(source);
  return source;
}
