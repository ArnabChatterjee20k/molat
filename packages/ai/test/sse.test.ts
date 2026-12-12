import { describe, expect, it } from "vitest";
import { readServerSentEvents } from "../src/sse.ts";
import { collect } from "./fake-fetch.ts";

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("readServerSentEvents", () => {
  it("reads event names, joins multi-line data and skips comments", async () => {
    const events = await collect(readServerSentEvents(streamOf(": keep-alive\n", "event: a\ndata: one\ndata:two\n\n", "data: x\n\n")));
    expect(events).toEqual([
      { event: "a", data: "one\ntwo" },
      { event: "message", data: "x" },
    ]);
  });

  it("handles CRLF split between reads, and a bare CR", async () => {
    const events = await collect(readServerSentEvents(streamOf("data: a\r", "\n\r", "\ndata: b\r\rdata: c\n\n")));
    expect(events).toEqual([
      { event: "message", data: "a" },
      { event: "message", data: "b" },
      { event: "message", data: "c" },
    ]);
  });

  it("dispatches a last event the server did not close with a blank line", async () => {
    expect(await collect(readServerSentEvents(streamOf("data: tail")))).toEqual([{ event: "message", data: "tail" }]);
  });

  it("ignores an event with no data", async () => {
    expect(await collect(readServerSentEvents(streamOf("event: ping\n\ndata: x\n\n")))).toEqual([{ event: "message", data: "x" }]);
  });
});
