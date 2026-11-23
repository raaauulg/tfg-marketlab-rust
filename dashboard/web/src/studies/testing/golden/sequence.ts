// The sequence behind the golden values of the reference pipeline: one fixed session of the test market, and
// its serialisation for `run_pipeline.py`.

import { recordSession, type Session } from "../session";

/** Bucket and count of the study preset of VPIN, in lots. */
export const GOLDEN_VPIN_BUCKET_LOTS = 2_000_000;
export const GOLDEN_VPIN_N = 50;

/** Levels of each side handed to the pipeline (it reads the touch and the first five). */
const TOP = 6;

export function goldenSession(): Session {
  // About 2 base units traded per quantum: 50 buckets of 20 fill within the first 60 s of the 90 s session.
  return recordSession({ seed: 11, quanta: 900, volumePerQuantum: 300_000, largeOrderRate: 0.05 });
}

/** The session as the JSON text `run_pipeline.py` reads. Prices are absolute ticks. */
export function goldenInput(session: Session): string {
  const base = session.source.priceBase;
  let ref = 0;
  const steps = session.inputs.map((input) => {
    const { bids, asks } = input.book;
    const top = (side: typeof bids, isBid: boolean): number[][] => {
      const out: number[][] = [];
      for (let k = 0; k < Math.min(TOP, side.length); k++) {
        const i = isBid ? side.length - 1 - k : k;
        out.push([base + side.prices[i], side.qtys[i]]);
      }
      return out;
    };
    const trades: number[][] = [];
    for (let i = input.tradeFrom; i < input.tradeTo; i++) {
      trades.push([session.trades.ts[i], base + session.trades.p[i], session.trades.q[i], session.trades.a[i]]);
    }
    const perp: number[][] = [];
    while (ref < session.refs.ts.length && session.refs.ts[ref] < input.endNs) {
      perp.push([session.refs.ts[ref], base + session.refs.p[ref], 1]);
      ref++;
    }
    return { t: input.endNs, bids: top(bids, true), asks: top(asks, false), trades, perp };
  });
  return JSON.stringify({ vpin_bucket_lots: GOLDEN_VPIN_BUCKET_LOTS, vpin_n: GOLDEN_VPIN_N, steps });
}

/** SHA-256 of a text, in hex (Web Crypto, so the module needs no Node typings). */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Decodes a series of the fixture: base64 of little-endian float64. */
export function decodeSeries(encoded: string): Float64Array {
  const binary = atob(encoded);
  const view = new DataView(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) view.setUint8(i, binary.charCodeAt(i));
  const out = new Float64Array(binary.length / 8);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat64(i * 8, true);
  return out;
}
