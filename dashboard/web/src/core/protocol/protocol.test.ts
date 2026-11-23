import { describe, expect, it } from "vitest";
import { decode as unpack, encode as pack } from "@msgpack/msgpack";
import { SyntheticMarket } from "../sources/syntheticMarket";
import {
  decodeMessage,
  encodeMessage,
  EMPTY_PRICE,
  LATENCY_BINS,
  latencyBin,
  latencyBinFloorNs,
  ProtocolError,
  type FrameMessage,
} from "./index";

function sampleFrame(): FrameMessage {
  return {
    t: "f",
    feed: 0,
    q0: 41,
    n: 2,
    l1: {
      bb: Int32Array.of(-3, EMPTY_PRICE),
      bq: Float64Array.of(1200, 0),
      ba: Int32Array.of(-2, -1),
      aq: Float64Array.of(800, 2 ** 40 + 1),
    },
    book: {
      key: true,
      k: Uint16Array.of(0, 0, 1),
      s: Int8Array.of(1, -1, 1),
      p: Int32Array.of(-3, -2, -3),
      q: Float64Array.of(1200, 800, 0),
    },
    tr: {
      ts: Float64Array.of(4_100_000_123, 4_199_999_999),
      p: Int32Array.of(-2, -3),
      q: Float64Array.of(15, 1200),
      a: Int8Array.of(1, -1),
      tg: Uint8Array.of(0, 255),
      mg: Uint8Array.of(3, 255),
      pb: Int32Array.of(-3, -3),
      pa: Int32Array.of(-2, -2),
      fl: Uint8Array.of(0, 2),
    },
    ref: { ts: Float64Array.of(4_150_000_000), p: Int32Array.of(9), s: Int8Array.of(-1) },
    flow: { k: Uint16Array.of(0, 1), g: Uint8Array.of(2, 2), kind: Uint8Array.of(0, 1), c: Uint32Array.of(7, 4_000_000_000) },
    slow: { hash: { log: "5f2ac1", events: 123456 }, perf: { speed: 1, lag_ms: 0.5, events_per_s: 31000 } },
  };
}

describe("mlf/1 codec", () => {
  it("round-trips a frame with every block", () => {
    const frame = sampleFrame();
    const decoded = decodeMessage(encodeMessage(frame));
    expect(decoded).toEqual(frame);
  });

  it("puts numeric columns on the wire as little-endian bin fields named by type", () => {
    const wire = unpack(encodeMessage(sampleFrame())) as Record<string, Record<string, unknown>>;
    expect(Object.keys(wire.l1!).sort()).toEqual(["aq_f64", "ba_i32", "bb_i32", "bq_f64"]);
    expect(wire.book!.key).toBe(true);
    const p = wire.book!.p_i32 as Uint8Array;
    expect(p).toBeInstanceOf(Uint8Array);
    // -3 as a little-endian int32.
    expect([...p.subarray(0, 4)]).toEqual([0xfd, 0xff, 0xff, 0xff]);
    expect(new DataView(p.buffer, p.byteOffset, p.byteLength).getInt32(4, true)).toBe(-2);
  });

  it("decodes columns whatever their alignment inside the message", () => {
    // Shifting the message by one to seven bytes moves every column across all alignments.
    const frame = sampleFrame();
    const bytes = encodeMessage(frame);
    for (let shift = 0; shift < 8; shift++) {
      const padded = new Uint8Array(bytes.length + shift);
      padded.set(bytes, shift);
      expect(decodeMessage(padded.subarray(shift))).toEqual(frame);
    }
  });

  it("does not copy byte-sized columns", () => {
    const bytes = encodeMessage(sampleFrame());
    const decoded = decodeMessage(bytes) as FrameMessage;
    expect(decoded.tr!.a.buffer).toBe(bytes.buffer);
    expect(decoded.book!.s.buffer).toBe(bytes.buffer);
  });

  it("ignores unknown keys and keeps a frame without optional blocks", () => {
    const bytes = pack({ t: "f", feed: 1, q0: 0, n: 1, future_block: { x_f64: new Uint8Array(8) }, extra: 3 });
    const decoded = decodeMessage(bytes) as FrameMessage;
    expect(decoded.feed).toBe(1);
    expect(decoded.l1).toBeUndefined();
    expect(decoded.book).toBeUndefined();
  });

  it("rejects malformed messages", () => {
    expect(() => decodeMessage(pack([1, 2, 3]))).toThrow(ProtocolError);
    expect(() => decodeMessage(pack({ t: "nope" }))).toThrow(ProtocolError);
    expect(() => decodeMessage(pack({ t: "f", feed: 0, q0: 0 }))).toThrow(ProtocolError);
    // Three bytes cannot hold int32 values.
    expect(() => decodeMessage(pack({ t: "f", feed: 0, q0: 0, n: 1, ref: { ts_f64: new Uint8Array(8), p_i32: new Uint8Array(3), s_i8: new Uint8Array(1) } }))).toThrow(ProtocolError);
    // Columns of one block must have the same number of rows.
    expect(() => decodeMessage(pack({ t: "f", feed: 0, q0: 0, n: 1, ref: { ts_f64: new Uint8Array(8), p_i32: new Uint8Array(8), s_i8: new Uint8Array(1) } }))).toThrow(ProtocolError);
    expect(() => decodeMessage(pack({ t: "hello", proto: 2, server: "x", session: {} }))).toThrow(ProtocolError);
  });

  it("round-trips the hello and the frames of the synthetic market", () => {
    const market = new SyntheticMarket({ seed: 7 });
    const hello = market.hello();
    expect(decodeMessage(encodeMessage(hello))).toEqual(hello);
    for (let i = 0; i < 60; i++) {
      const frame = market.nextFrame(i % 3 === 0 ? 10 : 1);
      expect(decodeMessage(encodeMessage(frame))).toEqual(frame);
    }
  });
});

describe("latency bins", () => {
  it("are the half octaves of the simulator's probes", () => {
    // Same cases as `histogram_bins_are_half_octaves` in marketlab-live/src/probe.rs.
    expect(latencyBin(-3)).toBe(0);
    expect(latencyBin(0)).toBe(0);
    expect(latencyBin(1)).toBe(1);
    expect(latencyBin(2)).toBe(3);
    expect(latencyBin(3)).toBe(4); // 3 >= 2 * sqrt(2)
    expect(latencyBin(1_000)).toBe(latencyBin(1_023));
    expect(latencyBin(1_024)).toBe(latencyBin(1_000) + 1);
    expect(latencyBin(2 ** 62)).toBe(LATENCY_BINS - 1);
    expect(latencyBin(Number.NaN)).toBe(0);
  });

  it("every bin starts at its lower edge", () => {
    expect(latencyBinFloorNs(0)).toBe(0);
    for (let bin = 1; bin < LATENCY_BINS - 1; bin++) {
      const floor = latencyBinFloorNs(bin);
      expect(latencyBin(floor * 1.0001)).toBe(bin);
      if (bin > 1) expect(latencyBin(floor * 0.9999)).toBe(bin - 1);
    }
    for (let exponent = 0; exponent < 47; exponent++) expect(latencyBin(2 ** exponent)).toBe(1 + 2 * exponent);
  });
});
