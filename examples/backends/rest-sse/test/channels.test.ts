// What the kit doesn't pin down: after a refusal that retrying won't fix, a channel says why and stops reconnecting.
import { isBackendError, type ChannelStatus } from "@molat/backend";
import { describe, expect, it } from "vitest";
import { createSseUpdateChannel } from "../src/index.ts";

function refusing(status: number): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  return { fetch: async () => (calls++, new Response("{}", { status })), calls: () => calls };
}

describe("REST+SSE channels", () => {
  it.each([
    [403, "forbidden", 1],
    [401, "unauthorized", 2],
  ] as const)("a stream refused with %i reports %s and stops", async (status, kind, attempts) => {
    const backend = refusing(status);
    const channel = createSseUpdateChannel({ baseUrl: "https://backend.test", token: async () => "t", fetch: backend.fetch }, "doc");
    const seen: ChannelStatus[] = [];
    channel.onStatus((next) => seen.push(next));
    await expect.poll(() => seen.length).toBe(1);
    expect(seen[0]!.state).toBe("offline");
    expect(isBackendError(seen[0]!.error) && seen[0]!.error.kind).toBe(kind);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(backend.calls()).toBe(attempts);
    channel.close();
    expect(channel.status.state).toBe("closed");
  });

  it("refuses an update over the limit the stream stated, without sending it", async () => {
    let posts = 0;
    const hello = 'event: hello\ndata: {"peerId":"p","isReadOnly":false,"maxUpdateBytes":8}\n\n';
    const channel = createSseUpdateChannel(
      {
        baseUrl: "https://backend.test",
        fetch: async (_input, init) => {
          if (init?.method === "POST") posts++;
          return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new TextEncoder().encode(hello)) }));
        },
      },
      "doc",
    );
    await expect.poll(() => channel.status.state).toBe("online");
    const error = await channel.send(new Uint8Array(9)).catch((reason: unknown) => reason);
    expect(isBackendError(error) && error.kind).toBe("too-large");
    expect(posts).toBe(0);
    channel.close();
  });
});
