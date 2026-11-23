// The messages the server writes, read by the front end. `protocol/fixtures/` holds what the server produced:
// single messages (`*.msgpack`, `*.bin`) and recordings (`*.mlrec`). Every message must decode; a recording
// must open, start with a key frame, keep its frames contiguous and rebuild a book the store accepts.
// Without the directory (the server has not written it yet) the tests are skipped.

import { describe, expect, it } from "vitest";
import { RecordingReader } from "../recording/reader";
import { bufferSource } from "../recording/bytes";
import { FeedStore } from "../store";
import { decodeMessage, peekMessage, PROTO_VERSION, type FrameMessage, type ServerMessage } from "./index";

// The tests run in Node; the page's own type set has no Node types, so the file system is typed here.
interface FileSystem {
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
/** `MLF_FIXTURES` points the test at another directory (ending in `/`), to try it on files of one's own. */
const DIRECTORY = env.MLF_FIXTURES ?? new URL("../../../../protocol/fixtures/", import.meta.url).pathname;
const join = (directory: string, name: string): string => directory + name;
const files = fs.existsSync(DIRECTORY) ? fs.readdirSync(DIRECTORY).sort() : [];
const messages = files.filter((name) => /\.(msgpack|bin)$/.test(name));
const recordings = files.filter((name) => name.endsWith(".mlrec"));
const KINDS = new Set(["hello", "f", "ev", "ack"]);

/** The values the server says each fixture holds (`expected.json`, keys of columns with their type suffix). */
const expected: Record<string, unknown> = files.includes("expected.json")
  ? (JSON.parse(new TextDecoder().decode(fs.readFileSync(join(DIRECTORY, "expected.json")))) as Record<string, unknown>)
  : {};
const SUFFIX = /_(u8|i8|u16|i16|u32|i32|f32|f64)$/;

/** Plain data: typed arrays become arrays, and the type suffix of a column key is dropped (as the decoder does). */
function plain(value: unknown, dropSuffix: boolean): unknown {
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) return Array.from(value as unknown as ArrayLike<number>);
  if (Array.isArray(value)) return value.map((item) => plain(item, dropSuffix));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const isColumn = Array.isArray(item) || ArrayBuffer.isView(item);
      out[dropSuffix && isColumn ? key.replace(SUFFIX, "") : key] = plain(item, dropSuffix);
    }
    return out;
  }
  return value;
}

function withoutFalseKey(value: unknown): unknown {
  const book = (value as { book?: Record<string, unknown> }).book;
  if (book && book.key === false) delete book.key;
  return value;
}

function check(message: ServerMessage): void {
  expect(KINDS.has(message.t)).toBe(true);
  if (message.t === "hello") {
    expect(message.proto).toBe(PROTO_VERSION);
    expect(message.session.feeds.length).toBeGreaterThan(0);
  }
  if (message.t === "f") {
    expect(message.n).toBeGreaterThan(0);
    const hash = message.slow?.hash?.log;
    if (hash !== undefined) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  }
}

describe.skipIf(files.length === 0)("protocol fixtures written by the server", () => {
  it.each(messages.length > 0 ? messages : ["(none)"])("decodes %s", (name) => {
    if (name === "(none)") return;
    const bytes = new Uint8Array(fs.readFileSync(join(DIRECTORY, name)));
    const envelope = peekMessage(bytes);
    const message = decodeMessage(bytes);
    expect(message.t).toBe(envelope.t);
    check(message);
    // The decoded message holds exactly what the server meant to write.
    // `book.key: false` counts as absent (the protocol says "true or absent"; the server writes false).
    if (name in expected) expect(withoutFalseKey(plain(message, false))).toEqual(withoutFalseKey(plain(expected[name], true)));
  });

  it.each(recordings.length > 0 ? recordings : ["(none)"])("replays %s", async (name) => {
    if (name === "(none)") return;
    const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(join(DIRECTORY, name)))));
    check(reader.hello);
    const stores = new Map(reader.hello.session.feeds.map((feed) => [feed.feed, new FeedStore(feed, reader.quantumNs, { depth: false })]));
    const ends = new Map<number, number>();
    for (let index = 0; index < reader.chunks.length; index++) {
      const chunk = await reader.chunk(index);
      let first = true;
      for (const bytes of chunk) {
        const message = decodeMessage(bytes);
        check(message);
        if (message.t !== "f") continue;
        const frame = message as FrameMessage;
        // Every chunk starts with a key frame, so playback can start at any of them.
        if (first) expect(frame.book?.key).toBe(true);
        first = false;
        const end = ends.get(frame.feed);
        if (end !== undefined && !frame.book?.key) expect(frame.q0).toBe(end);
        ends.set(frame.feed, frame.q0 + frame.n);
        expect(stores.get(frame.feed)?.applyFrame(frame, 0)).toBe(true);
      }
    }
    expect(ends.size).toBeGreaterThan(0);
  });
});

it("the fixture test knows where to look", () => {
  expect(DIRECTORY.endsWith("/")).toBe(true);
});
