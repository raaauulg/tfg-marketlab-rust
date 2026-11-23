// A synthetic source with a desk seat, for the test page only: it relays the synthetic market and gives part
// of its trades to the own desk (group 253), reports the seat (position, cash, two resting orders) in every
// low-cadence block, and takes cancellations and orders as an interactive session would. The account of the
// first agent of the group whose place the desk took is corrected, so the books still close.

import { decodeMessage, encodeMessage, GROUP_OWN_DESK, type AckMessage, type FrameMessage, type HelloMessage, type SeatBlock } from "../../../core/protocol";
import { SyntheticSource, type FeedSink, type FeedSource, type SourceCapabilities, type SyntheticSourceOptions } from "../../../core/sources";

interface DemoOrder {
  order_id: number;
  cid: string;
  side: 1 | -1;
  price: number;
  remaining: number;
}

export class DeskDemoSource implements FeedSource {
  readonly kind = "synthetic";
  private readonly inner: SyntheticSource;
  private priceBase = 0;
  private trades = 0;
  private position = 0;
  private cash = 0;
  private orders: DemoOrder[] | null = null;
  private nextId = 1;
  /** First agent of every group, and the corrections owed to each agent's account. */
  private firstAgent = new Map<number, number>();
  private correction: { quote: Float64Array; base: Float64Array; mkr: Float64Array; tkr: Float64Array } | null = null;

  constructor(options: SyntheticSourceOptions) {
    this.inner = new SyntheticSource(options);
  }

  get capabilities(): SourceCapabilities {
    return { ...this.inner.capabilities, inject: true };
  }
  get status() {
    return this.inner.status;
  }
  get speed() {
    return this.inner.speed;
  }
  get error() {
    return this.inner.error;
  }
  get backfill() {
    return this.inner.backfill;
  }

  open(sink: FeedSink): void {
    const relay: FeedSink = {
      get pending() {
        return sink.pending;
      },
      message: (bytes) => sink.message(this.rewrite(bytes)),
      status: (status) => sink.status(status),
      discontinuity: () => sink.discontinuity(),
    };
    this.inner.open(relay);
  }

  close(): void {
    this.inner.close();
  }
  play(): void {
    this.inner.play();
  }
  pause(): void {
    this.inner.pause();
  }
  setSpeed(x: number): void {
    this.inner.setSpeed(x);
  }
  step(quanta: number): void {
    this.inner.step(quanta);
  }

  async inject(action: Record<string, unknown>): Promise<AckMessage> {
    const orders = this.orders ?? [];
    if (action.kind === "cancel") this.orders = orders.filter((order) => String(order.order_id) !== String(action.order_id));
    else if (action.kind === "cancel_all") this.orders = [];
    else if (action.kind === "large_order") {
      const side = Number(action.side) > 0 ? 1 : -1;
      const qty = Number(action.qty);
      this.position += side * qty;
      this.cash -= side * qty * this.priceBase;
    } else return { t: "ack", id: 0, ok: false, reason: "not in this demonstration" };
    return { t: "ack", id: 0, ok: true };
  }

  async fork(): Promise<AckMessage> {
    return { t: "ack", id: 0, ok: false, reason: "not in this demonstration" };
  }

  private rewrite(bytes: Uint8Array): Uint8Array {
    const message = decodeMessage(bytes);
    if (message.t === "hello") {
      const hello = message as HelloMessage;
      const feed = hello.session.feeds[0];
      this.priceBase = feed.price_base;
      let agents = 0;
      for (const group of feed.groups ?? []) {
        this.firstAgent.set(group.g, group.first_agent);
        agents = Math.max(agents, group.first_agent + group.count);
      }
      this.correction = { quote: new Float64Array(agents), base: new Float64Array(agents), mkr: new Float64Array(agents), tkr: new Float64Array(agents) };
      feed.caps = { ...feed.caps, interactive: true };
      hello.session.spec = { ...hello.session.spec, seats: [{ inbound_ns: 2e6, outbound_ns: 2e6 }] };
      return encodeMessage(hello);
    }
    if (message.t !== "f") return bytes;
    const frame = message as FrameMessage;
    const tr = frame.tr;
    if (tr && tr.ts.length > 0) {
      const tg = Uint8Array.from(tr.tg);
      const mg = Uint8Array.from(tr.mg);
      for (let i = 0; i < tg.length; i++) {
        const seq = this.trades++;
        const desk = seq % 37 === 0 ? "taker" : seq % 53 === 0 ? "maker" : null;
        if (!desk) continue;
        const side = desk === "taker" ? (tr.a[i] > 0 ? 1 : -1) : tr.a[i] > 0 ? -1 : 1;
        const replaced = desk === "taker" ? tg[i] : mg[i];
        if (desk === "taker") tg[i] = GROUP_OWN_DESK;
        else mg[i] = GROUP_OWN_DESK;
        const notional = tr.q[i] * (this.priceBase + tr.p[i]);
        this.position += side * tr.q[i];
        this.cash -= side * notional;
        // The agent whose place the desk took did not trade: its account gives the trade back.
        const agent = this.firstAgent.get(replaced);
        const fix = this.correction;
        if (agent !== undefined && fix) {
          fix.base[agent] -= side * tr.q[i];
          fix.quote[agent] += side * notional;
          (desk === "taker" ? fix.tkr : fix.mkr)[agent] -= notional;
        }
      }
      frame.tr = { ...tr, tg, mg };
    }
    if (frame.slow) {
      const l1 = frame.l1;
      if (!this.orders && l1 && l1.bb.length > 0) {
        const bid = this.priceBase + l1.bb[l1.bb.length - 1];
        const ask = this.priceBase + l1.ba[l1.ba.length - 1];
        this.orders = [
          { order_id: this.nextId++, cid: "demo-1", side: 1, price: bid - 3, remaining: 25_000 },
          { order_id: this.nextId++, cid: "demo-2", side: -1, price: ask + 5, remaining: 40_000 },
        ];
      }
      const seat: SeatBlock = { seat: 0, pos: this.position, cash: this.cash, open: (this.orders ?? []).map((order) => ({ ...order })), reports: [] };
      const acct = frame.slow.acct;
      const fix = this.correction;
      const corrected = acct && fix ? { quote: acct.quote.map((v, k) => v + (fix.quote[k] ?? 0)), base: acct.base.map((v, k) => v + (fix.base[k] ?? 0)), mkr: acct.mkr.map((v, k) => v + (fix.mkr[k] ?? 0)), tkr: acct.tkr.map((v, k) => v + (fix.tkr[k] ?? 0)) } : acct;
      frame.slow = { ...frame.slow, ...(corrected ? { acct: corrected } : {}), seats: [seat] };
    }
    return encodeMessage(frame);
  }
}
