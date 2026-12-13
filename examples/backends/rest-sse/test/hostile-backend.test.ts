// The adapters against a broken or hostile backend: every call settles, with bounded work, and says why.
import { isBackendError } from "@molat/backend";
import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../../test-support/time-budget.ts";
import { createSsePresenceChannel, createSseUpdateChannel } from "../src/index.ts";

const hello = new TextEncoder().encode('event: hello\ndata: {"peerId":"p","isReadOnly":false,"maxUpdateBytes":8}\n\n');
const openStream = () => new Response(new ReadableStream({ start: (controller) => controller.enqueue(hello) }));

/**
 * A backend whose `GET /updates` answers with `page(n)` for the n-th request, and whose stream says hello. After
 * `giveUpAfter` pages it ends with `hasMore: false`, so an adapter without its own bound settles instead of looping.
 */
function pagingBackend(page: (n: number) => object, giveUpAfter = 20_000): typeof fetch {
  let n = 0;
  return async (input) => {
    if (String(input).includes("/events")) return openStream();
    const next = n++;
    return Response.json(next >= giveUpAfter ? { updates: [], cursor: "i:end", hasMore: false } : page(next));
  };
}

async function kindOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "settled without an error";
  } catch (error) {
    return isBackendError(error) ? error.kind : `not a BackendError: ${String(error)}`;
  }
}

async function timed(run: () => Promise<string>): Promise<{ kind: string; ms: number }> {
  await run(); // warm-up
  const started = performance.now();
  const kind = await run();
  return { kind, ms: performance.now() - started };
}

describe("REST+SSE adapters against a hostile backend", () => {
  it("stops loadSince with invalid when hasMore comes with a cursor that didn't move", async () => {
    const { kind, ms } = await timed(async () => {
      const channel = createSseUpdateChannel({ baseUrl: "https://backend.test", fetch: pagingBackend(() => ({ updates: ["AAAA"], cursor: "i:1", hasMore: true })) }, "doc");
      try {
        return await kindOf(channel.loadSince("i:1"));
      } finally {
        channel.close();
      }
    });
    expect(kind).toBe("invalid");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("stops loadSince with invalid when hasMore comes with an empty page", async () => {
    const channel = createSseUpdateChannel({ baseUrl: "https://backend.test", fetch: pagingBackend((n) => ({ updates: [], cursor: `i:${n + 1}`, hasMore: true })) }, "doc");
    expect(await kindOf(channel.loadSince(null))).toBe("invalid");
    channel.close();
  });

  it("stops loadSince with too-large after a bounded number of pages, though the cursor keeps moving", async () => {
    const { kind, ms } = await timed(async () => {
      const channel = createSseUpdateChannel({ baseUrl: "https://backend.test", fetch: pagingBackend((n) => ({ updates: ["AAAA"], cursor: `i:${n + 1}`, hasMore: true })) }, "doc");
      try {
        return await kindOf(channel.loadSince(null));
      } finally {
        channel.close();
      }
    });
    expect(kind).toBe("too-large");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("stops loadSince with too-large once the pages add up past the byte cap", async () => {
    const big = Buffer.from(new Uint8Array(3 * 1024 * 1024)).toString("base64");
    let requests = 0;
    const fetch = pagingBackend((n) => (requests++, { updates: [big], cursor: `i:${n + 1}`, hasMore: true }), 5);
    const channel = createSseUpdateChannel({ baseUrl: "https://backend.test", fetch }, "doc", { maxLoadBytes: 8 * 1024 * 1024 });
    expect(await kindOf(channel.loadSince(null))).toBe("too-large");
    expect(requests).toBe(3);
    channel.close();
  });

  it("drops an update stream whose event is bigger than any update this server sends", async () => {
    const event = new TextEncoder().encode(`event: update\ndata: ${"A".repeat(7 * 1024 * 1024)}\n\n`);
    const channel = createSseUpdateChannel(
      {
        baseUrl: "https://backend.test",
        fetch: async () =>
          new Response(new ReadableStream({ start: (controller) => (controller.enqueue(hello), controller.enqueue(event)) })),
      },
      "doc",
    );
    await expect.poll(() => channel.status.state === "offline" && isBackendError(channel.status.error) && channel.status.error.kind).toBe("invalid");
    channel.close();
  });

  it("reports a publish under a peer id the server no longer knows (410) as offline, not conflict", async () => {
    const channel = createSsePresenceChannel(
      { baseUrl: "https://backend.test", fetch: async (input) => (String(input).includes("/events") ? openStream() : new Response("{}", { status: 410 })) },
      "doc",
    );
    expect(await kindOf(channel.publish({ cursor: 1 }))).toBe("offline");
    channel.close();
  });
});
