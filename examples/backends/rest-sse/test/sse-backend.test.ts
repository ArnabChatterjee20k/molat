// The adapter's parts the kit doesn't reach: the event stream reader under hostile input, and the status mapping.
import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../../test-support/time-budget.ts";
import { readEvents, type ServerEvent } from "../src/event-stream.ts";
import { errorFor } from "../src/sse-backend.ts";

function streamOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
      else controller.close();
    },
  });
}

async function eventsOf(chunks: readonly string[], maxEventChars = 1024): Promise<ServerEvent[]> {
  const events: ServerEvent[] = [];
  await readEvents(streamOf(chunks), (event) => events.push(event), maxEventChars);
  return events;
}

describe("readEvents", () => {
  it("reads events split anywhere, with CRLF, comments and multi-line data", async () => {
    const events = await eventsOf(["event: hel", "lo\r\ndata: {}\r\n\r\n: heartbeat\n\n", "data: a\ndata: b\n", "\n"]);
    expect(events).toEqual([
      { event: "hello", data: "{}" },
      { event: "message", data: "a\nb" },
    ]);
  });

  it("ends with an error on an event over the cap, whether one line or many", async () => {
    await expect(eventsOf([`data: ${"x".repeat(2000)}`])).rejects.toThrow("over the size limit");
    await expect(eventsOf(Array.from({ length: 300 }, () => "data: xxxxx\n"))).rejects.toThrow("over the size limit");
  });

  it("reads a long line sent one character at a time in linear time", async () => {
    const chunks = ["data: ", ...Array.from({ length: 100_000 }, () => "x"), "\n\n"];
    await eventsOf(chunks.slice(0, 1000), 1_000_000).catch(() => {});
    const started = performance.now();
    const events = await eventsOf(chunks, 1_000_000);
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
    expect(events[0]?.data.length).toBe(100_000);
  });
});

describe("errorFor", () => {
  it("maps HTTP statuses to BackendError kinds", () => {
    const kinds = [400, 401, 403, 404, 413, 429, 503].map((status) => errorFor({ status, headers: new Headers() }).kind);
    expect(kinds).toEqual(["invalid", "unauthorized", "forbidden", "not-found", "too-large", "rate-limited", "unavailable"]);
    expect(errorFor({ status: 503, headers: new Headers({ "retry-after": "2" }) }).retryAfterMs).toBe(2000);
  });
});
