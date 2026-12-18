import { describe, expect, it } from "vitest";
import { crc32, maxEventStreamMessageBytes, readEventStream } from "../src/event-stream.ts";
import { ModelProviderError } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { bodyOf, concat, converseEvent, frameFrom, message, referenceCrc32, stringHeader } from "./event-frames.ts";
import { collect } from "./fake-fetch.ts";

async function failureOf(bytes: Uint8Array, chunkSize = 64): Promise<ModelProviderError> {
  const failure = await collect(readEventStream(bodyOf(bytes, chunkSize), "bedrock")).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ModelProviderError);
  return failure as ModelProviderError;
}

describe("crc32", () => {
  it("matches the standard check value and a bitwise reference", () => {
    const check = new TextEncoder().encode("123456789");
    expect(crc32(check)).toBe(0xcbf43926);
    const sample = Uint8Array.from({ length: 1000 }, (_, i) => (i * 37) % 256);
    expect(crc32(sample)).toBe(referenceCrc32(sample));
    expect(crc32(sample, 10, 20)).toBe(referenceCrc32(sample.subarray(10, 20)));
  });
});

describe("readEventStream", () => {
  const first = converseEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "héllo" } });
  const second = converseEvent("messageStop", { stopReason: "end_turn" });

  it("reads messages however the bytes are split, one byte at a time included", async () => {
    for (const chunkSize of [1, 5, 12, 13, 1000]) {
      const messages = await collect(readEventStream(bodyOf(concat(first, second), chunkSize), "bedrock"));
      expect(messages.map((m) => m.headers.get(":event-type"))).toEqual(["contentBlockDelta", "messageStop"]);
      expect(JSON.parse(new TextDecoder().decode(messages[0]?.payload))).toEqual({ contentBlockIndex: 0, delta: { text: "héllo" } });
    }
  });

  it("keeps string headers and skips every other header type", async () => {
    const u32 = new Uint8Array(4);
    const frame = frameFrom(
      [
        { name: "a", type: 0, value: new Uint8Array(0) },
        { name: "b", type: 1, value: new Uint8Array(0) },
        { name: "c", type: 2, value: new Uint8Array(1) },
        { name: "d", type: 3, value: new Uint8Array(2) },
        { name: "e", type: 4, value: u32 },
        { name: "f", type: 5, value: new Uint8Array(8) },
        { name: "g", type: 6, value: Uint8Array.of(0, 2, 9, 9) },
        { name: "h", type: 8, value: new Uint8Array(8) },
        { name: "i", type: 9, value: new Uint8Array(16) },
        stringHeader(":event-type", "metadata"),
      ],
      new TextEncoder().encode("{}"),
    );
    const [only] = await collect(readEventStream(bodyOf(frame, 3), "bedrock"));
    expect([...(only?.headers ?? [])]).toEqual([[":event-type", "metadata"]]);
  });

  it("reads an empty stream as no messages", async () => {
    expect(await collect(readEventStream(bodyOf(new Uint8Array(0), 8), "bedrock"))).toEqual([]);
  });

  it("rejects a prelude whose checksum does not match", async () => {
    const error = await failureOf(message({ ":event-type": "x" }, {}, { preludeCrc: true }));
    expect(error.code).toBe("stream_error");
    expect(error.message).toContain("prelude checksum");
  });

  it("rejects a message whose checksum does not match", async () => {
    const error = await failureOf(concat(first, message({ ":event-type": "x" }, {}, { messageCrc: true })));
    expect(error.code).toBe("stream_error");
    expect(error.message).toContain("message checksum");
  });

  it("rejects a message that claims more than the cap before reading it", async () => {
    const prelude = new Uint8Array(12);
    const view = new DataView(prelude.buffer);
    view.setUint32(0, maxEventStreamMessageBytes + 1);
    view.setUint32(8, referenceCrc32(prelude.subarray(0, 8)));
    const error = await failureOf(prelude);
    expect(error.code).toBe("stream_error");
    expect(error.message).toContain("length out of range");
  });

  it("rejects a message too short to hold its prelude and checksum, and headers longer than the message", async () => {
    for (const [total, headers] of [[15, 0], [100, 90]] as const) {
      const prelude = new Uint8Array(12);
      const view = new DataView(prelude.buffer);
      view.setUint32(0, total);
      view.setUint32(4, headers);
      view.setUint32(8, referenceCrc32(prelude.subarray(0, 8)));
      expect((await failureOf(prelude)).code).toBe("stream_error");
    }
  });

  it("rejects a stream that ends inside a message, in the prelude or after it", async () => {
    for (const cut of [5, 12, 20, first.length - 1]) {
      const error = await failureOf(first.subarray(0, cut));
      expect(error.code).toBe("stream_interrupted");
    }
  });

  it("rejects bad headers: running past the section, an unknown type, invalid UTF-8, or too many", async () => {
    const runsPast = frameFrom([{ name: "n", type: 7, value: Uint8Array.of(0, 50, 65) }], new Uint8Array(0));
    expect((await failureOf(runsPast)).message).toContain("past the headers section");

    const unknownType = frameFrom([{ name: "n", type: 42, value: new Uint8Array(0) }], new Uint8Array(0));
    expect((await failureOf(unknownType)).message).toContain("unknown header value type");

    const badText = frameFrom([{ name: ":t", type: 7, value: Uint8Array.of(0, 2, 0xff, 0xfe) }], new Uint8Array(0));
    expect((await failureOf(badText)).message).toContain("UTF-8");

    const many = frameFrom(
      Array.from({ length: 33 }, (_, i) => ({ name: `h${i}`, type: 0, value: new Uint8Array(0) })),
      new Uint8Array(0),
    );
    expect((await failureOf(many)).message).toContain("too many headers");
  });

  it("cancels the body when the consumer stops early", async () => {
    let cancelled = false;
    const bytes = concat(first, second);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const _ of readEventStream(body, "bedrock")) break;
    expect(cancelled).toBe(true);
  });

  it("reads tens of thousands of tiny messages within the time budget", async () => {
    const tiny = message({}, new Uint8Array(0));
    const bytes = concat(...Array.from({ length: 25_000 }, () => tiny));
    const read = () => collect(readEventStream(bodyOf(bytes, 4096), "bedrock"));
    expect(await read()).toHaveLength(25_000);
    const { ms } = await timeFastestAsync(read);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("fails fast on a few hundred KB of garbage", async () => {
    const garbage = new Uint8Array(400_000).fill(0x41);
    const { ms } = await timeFastestAsync(() => failureOf(garbage, 4096));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
