// Independent reference for three studies of the dashboard: the order-to-trade ratio (exact and its banded
// proxy), the weighted book imbalance `imbw` and the resilience after large trades. It reads a recording written
// by the server (`.mlrec`, protocol §4) on its own: it unzips the chunks, decodes the MessagePack frames, turns
// the binary columns into numbers, rebuilds the book from the level rows of the frames and computes each study
// from its written definition. It shares no code with `src/studies/` nor with the store of the front end, so a
// mistake in the code they share (the book, the bands, the windows) shows up as a difference.
//
// Use as a module (the tests of the studies import it) or from the command line:
//
//   node scripts/studies-reference/reference.mjs <recording.mlrec> [minNotional]
//
// which prints a summary: quanta, trades, large-trade events and the last values.

import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { decode } from "@msgpack/msgpack";

const EMPTY = -2147483648;
const TYPES = { i8: [1, "getInt8"], u8: [1, "getUint8"], u16: [2, "getUint16"], i32: [4, "getInt32"], u32: [4, "getUint32"], f32: [4, "getFloat32"], f64: [8, "getFloat64"] };

/** A binary column `name_<type>` as a plain array of numbers (little-endian). */
function column(bytes, type) {
  const [size, getter] = TYPES[type];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Array(bytes.byteLength / size);
  for (let i = 0; i < out.length; i++) out[i] = size === 1 ? view[getter](i) : view[getter](i * size, true);
  return out;
}

/** The columns of a block, by their name without the type suffix. */
function block(raw) {
  if (!raw) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const match = /^(.*)_(i8|u8|u16|i32|u32|f32|f64)$/.exec(key);
    if (match && value instanceof Uint8Array) out[match[1]] = column(value, match[2]);
    else out[key] = value;
  }
  return out;
}

/** The hello and the frames of a recording, in order. */
export function readRecording(path) {
  const bytes = readFileSync(path);
  const magic = "MLREC1\n";
  if (bytes.subarray(0, magic.length).toString("latin1") !== magic) throw new Error(`${path} is not a recording`);
  const headerLength = bytes.readUInt32LE(magic.length);
  const start = magic.length + 4;
  const header = JSON.parse(bytes.subarray(start, start + headerLength).toString("utf8"));
  const body = start + headerLength;
  const frames = [];
  for (const [, offset, length] of header.index) {
    const chunk = gunzipSync(bytes.subarray(body + offset, body + offset + length));
    for (let at = 0; at < chunk.length; ) {
      const size = chunk.readUInt32LE(at);
      const message = decode(chunk.subarray(at + 4, at + 4 + size));
      at += 4 + size;
      if (message.t !== "f") continue;
      frames.push({ feed: message.feed, q0: message.q0, n: message.n, l1: block(message.l1), book: message.book ? { ...block(message.book), key: message.book.key === true } : null, tr: block(message.tr), flow: block(message.flow) });
    }
  }
  return { hello: header.hello, frames };
}

/**
 * The state at the end of every quantum of feed 0: touch, the whole book (two maps price → lots), the trades of
 * the quantum (time, price, lots, aggressor) and its order messages (submit, cancel, amend).
 */
export function* quanta(recording) {
  const { quantum_ns: quantumNs } = recording.hello.session;
  const bids = new Map();
  const asks = new Map();
  let expected = null;
  for (const frame of recording.frames) {
    if (frame.feed !== 0) continue;
    if (expected !== null && frame.q0 !== expected) throw new Error(`frames are not contiguous at ${frame.q0}`);
    expected = frame.q0 + frame.n;
    const rows = frame.book ? frame.book.k.length : 0;
    const trades = frame.tr ? frame.tr.ts.length : 0;
    const flows = frame.flow ? frame.flow.k.length : 0;
    let r = 0;
    let t = 0;
    let f = 0;
    for (let k = 0; k < frame.n; k++) {
      const q = frame.q0 + k;
      const endNs = (q + 1) * quantumNs;
      const last = k === frame.n - 1;
      if (k === 0 && frame.book?.key) {
        // The rows of quantum 0 of a key frame are the whole book.
        bids.clear();
        asks.clear();
      }
      for (; r < rows && frame.book.k[r] === k; r++) {
        const side = frame.book.s[r] > 0 ? bids : asks;
        const price = frame.book.p[r];
        const qty = frame.book.q[r];
        if (qty > 0) side.set(price, qty);
        else side.delete(price);
      }
      const list = [];
      for (; t < trades && (frame.tr.ts[t] < endNs || last); t++) list.push({ ts: frame.tr.ts[t], p: frame.tr.p[t], q: frame.tr.q[t], a: frame.tr.a[t] });
      let messages = 0;
      for (; f < flows && (frame.flow.k[f] <= k || last); f++) if (frame.flow.kind[f] <= 2) messages += frame.flow.c[f];
      const bb = frame.l1.bb[k];
      const ba = frame.l1.ba[k];
      yield {
        q,
        endNs,
        bid: bb === EMPTY ? null : bb,
        ask: ba === EMPTY ? null : ba,
        bidQty: frame.l1.bq[k],
        askQty: frame.l1.aq[k],
        bids,
        asks,
        trades: list,
        messages,
      };
    }
  }
}

/** Basis points between a price and the mid. */
const bpFrom = (price, mid, midAbs) => (Math.abs(price - mid) / midAbs) * 1e4;

/**
 * Per quantum: the mid (carried while a side is empty), whether both sides exist, the imbw value, the depth
 * figures the resilience follows, the level updates of the banded proxy, the trades and the order messages.
 */
export function features(recording, { bandBp = 5, rangeBp = 5, decayBp = 1 } = {}) {
  const feed = recording.hello.session.feeds[0];
  const base = feed.price_base;
  const toQuote = feed.tick_size * feed.lot_size;
  const out = [];
  let mid = NaN;
  let previous = null; // { mid, bids, asks } of the previous quantum
  for (const s of quanta(recording)) {
    const twoSided = s.bid !== null && s.ask !== null;
    if (twoSided) mid = (s.bid + s.ask) / 2;
    const row = { q: s.q, endNs: s.endNs, mid, twoSided, bidQty: s.bidQty, askQty: s.askQty, trades: s.trades, messages: s.messages, updates: 0, imbw: NaN, depth: null };

    // Level updates within the band of the mid now, among the levels the previous mid had within three bands.
    if (mid === mid) {
      if (previous) {
        const midAbs = base + mid;
        const previousAbs = base + previous.mid;
        for (const [now, before] of [
          [s.bids, previous.bids],
          [s.asks, previous.asks],
        ]) {
          const prices = new Set([...now.keys(), ...before.keys()]);
          for (const price of prices) {
            if (bpFrom(price, mid, midAbs) > bandBp || bpFrom(price, previous.mid, previousAbs) > 3 * bandBp) continue;
            if (now.get(price) !== before.get(price)) row.updates++;
          }
        }
      }
      previous = { mid, bids: new Map(s.bids), asks: new Map(s.asks) };
    }

    if (twoSided) {
      const touchMid = (s.bid + s.ask) / 2;
      const midAbs = base + touchMid;
      // imbw: levels within `rangeBp`, weighted by exp(−d / decayBp), nearest first.
      const weigh = (levels) => {
        const near = [...levels.entries()].map(([price, qty]) => [bpFrom(price, touchMid, midAbs), qty]);
        near.sort((x, y) => x[0] - y[0]);
        let sum = 0;
        for (const [d, qty] of near) {
          if (d > rangeBp) break;
          sum += Math.exp(-d / decayBp) * qty;
        }
        return sum;
      };
      const wb = weigh(s.bids);
      const wa = weigh(s.asks);
      row.imbw = wb + wa > 0 ? (wb - wa) / (wb + wa) : 0;
      // Notional within 1 and 5 bp of the mid on each side, in quote units.
      const notional = (levels, bp) => {
        const near = [...levels.entries()].map(([price, qty]) => [bpFrom(price, touchMid, midAbs), price, qty]).sort((x, y) => x[0] - y[0]);
        let sum = 0;
        for (const [d, price, qty] of near) {
          if (d > bp) break;
          sum += (base + price) * qty;
        }
        return sum * toQuote;
      };
      row.depth = { bid: [s.bidQty, notional(s.bids, 1), notional(s.bids, 5)], ask: [s.askQty, notional(s.asks, 1), notional(s.asks, 5)] };
    }
    out.push(row);
  }
  return out;
}

/** Ratio of the sums over the last `window` quanta: order messages and banded level updates per trade. */
export function orderTradeRatio(rows, window) {
  const exact = [];
  const proxy = [];
  for (let i = 0; i < rows.length; i++) {
    let trades = 0;
    let messages = 0;
    let updates = 0;
    for (let j = Math.max(0, i - window + 1); j <= i; j++) {
      trades += rows[j].trades.length;
      messages += rows[j].messages;
      updates += rows[j].updates;
    }
    exact.push(trades > 0 ? messages / trades : NaN);
    proxy.push(trades > 0 ? updates / trades : NaN);
  }
  return { exact, proxy };
}

/**
 * Resilience, from its definition: events are the trades of a quantum grouped by millisecond and aggressor
 * whose notional reaches `minNotional`; each is followed for `horizon` quanta on the side it consumed.
 */
export function resilience(recording, rows, { minNotional = 25_000, horizonS = 10, recoverFraction = 0.8, baselineS = 1, events = 10 } = {}) {
  const feed = recording.hello.session.feeds[0];
  const quantumS = recording.hello.session.quantum_ns / 1e9;
  const toQuote = feed.tick_size * feed.lot_size;
  const horizon = Math.max(1, Math.round(horizonS / quantumS));
  const baseline = Math.max(1, Math.round(baselineS / quantumS));
  const out = { score: [], last: [], midRev: [], tQueue: [], tDepth1: [], tDepth5: [], events: [] };
  const usable = []; // indices of the quanta with both sides
  const scores = [];
  let following = null;
  let shown = { last: NaN, midRev: NaN, times: [NaN, NaN, NaN] };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!following && usable.length > 0) {
      // Notional of each (millisecond, aggressor) group, in the order the groups come.
      const groups = new Map();
      for (const trade of row.trades) {
        const key = `${Math.floor(trade.ts / 1e6)}:${trade.a > 0 ? 1 : -1}`;
        groups.set(key, (groups.get(key) ?? 0) + (feed.price_base + trade.p) * trade.q * toQuote);
      }
      let best = 0;
      let side = 0;
      const ms = [...new Set(row.trades.map((trade) => Math.floor(trade.ts / 1e6)))];
      for (const stamp of ms) {
        for (const s of [1, -1]) {
          const value = groups.get(`${stamp}:${s}`) ?? 0;
          if (value > best) {
            best = value;
            side = s;
          }
        }
      }
      if (side !== 0 && best >= minNotional) {
        const before = usable.slice(-baseline).map((j) => rows[j].depth[side > 0 ? "ask" : "bid"]);
        const level0 = [0, 1, 2].map((x) => before.reduce((sum, d) => sum + d[x], 0) / before.length);
        const m0 = rows[usable[usable.length - 1]].mid;
        const impact = row.twoSided ? side * (row.mid - m0) : 0;
        following = { start: i, side, level0, m0, impact, times: [-1, -1, -1] };
        out.events.push({ q: row.q, side, notional: best });
      }
    }
    if (following) {
      const elapsed = i - following.start;
      if (row.twoSided) {
        const now = row.depth[following.side > 0 ? "ask" : "bid"];
        for (let x = 0; x < 3; x++) if (following.times[x] < 0 && now[x] >= recoverFraction * following.level0[x]) following.times[x] = elapsed * quantumS;
      }
      if (elapsed === horizon) {
        const times = following.times.map((time) => (time < 0 ? horizon * quantumS : time));
        const moved = following.side * (row.mid - following.m0);
        const reversion = following.impact > 0 ? Math.min(1, Math.max(0, 1 - moved / following.impact)) : 1;
        const score = (3 - (times[0] + times[1] + times[2]) / (horizon * quantumS) + reversion) / 4;
        scores.push(score);
        shown = { last: score, midRev: reversion, times };
        following = null;
      }
    }
    if (row.twoSided) usable.push(i);
    const kept = scores.slice(-events);
    out.score.push(kept.length > 0 ? kept.reduce((sum, x) => sum + x, 0) / kept.length : NaN);
    out.last.push(shown.last);
    out.midRev.push(shown.midRev);
    out.tQueue.push(shown.times[0]);
    out.tDepth1.push(shown.times[1]);
    out.tDepth5.push(shown.times[2]);
  }
  return out;
}

// Command line: a summary of a recording.
if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.argv[2];
  if (!path) {
    console.error("usage: node scripts/studies-reference/reference.mjs <recording.mlrec> [minNotional]");
    process.exit(2);
  }
  const recording = readRecording(path);
  const rows = features(recording);
  const minNotional = Number(process.argv[3] ?? 25_000);
  const res = resilience(recording, rows, { minNotional });
  const quantumS = recording.hello.session.quantum_ns / 1e9;
  const warmupQ = Math.round(recording.hello.session.warmup_ns / recording.hello.session.quantum_ns);
  const after = res.events.filter((event) => event.q >= warmupQ);
  const otr = orderTradeRatio(rows, Math.round(60 / quantumS));
  console.log(
    JSON.stringify(
      {
        preset: recording.hello.session.spec.preset,
        quanta: rows.length,
        trades: rows.reduce((sum, row) => sum + row.trades.length, 0),
        minNotional,
        events: res.events.length,
        eventsAfterWarmup: after.length,
        eventTimesS: after.slice(0, 12).map((event) => Math.round(event.q * quantumS)),
        lastScore: res.score.at(-1),
        otrProxyLast: otr.proxy.at(-1),
        otrExactLast: otr.exact.at(-1),
      },
      null,
      2,
    ),
  );
}
