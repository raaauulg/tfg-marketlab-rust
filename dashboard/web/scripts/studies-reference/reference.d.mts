// Types of `reference.mjs`, for the tests of the studies that import it.

export interface Recording {
  hello: { session: { quantum_ns: number; warmup_ns: number; feeds: Array<{ price_base: number; tick_size: number; lot_size: number }>; spec: { preset: string } } };
  frames: unknown[];
}

export interface Trade {
  ts: number;
  p: number;
  q: number;
  a: number;
}

export interface Row {
  q: number;
  endNs: number;
  mid: number;
  twoSided: boolean;
  bidQty: number;
  askQty: number;
  trades: Trade[];
  messages: number;
  updates: number;
  imbw: number;
  depth: { bid: number[]; ask: number[] } | null;
}

export function readRecording(path: string): Recording;
export function features(recording: Recording, options?: { bandBp?: number; rangeBp?: number; decayBp?: number }): Row[];
export function orderTradeRatio(rows: Row[], window: number): { exact: number[]; proxy: number[] };
export function resilience(
  recording: Recording,
  rows: Row[],
  options?: { minNotional?: number; horizonS?: number; recoverFraction?: number; baselineS?: number; events?: number },
): { score: number[]; last: number[]; midRev: number[]; tQueue: number[]; tDepth1: number[]; tDepth5: number[]; events: Array<{ q: number; side: number; notional: number }> };
