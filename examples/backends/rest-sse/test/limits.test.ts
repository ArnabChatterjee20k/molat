// The example server's per-user caps: open streams are capped per user and per document, writes are rate-limited, and
// the adapters take the refusal as `rate-limited` and wait the Retry-After.
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBackendError } from "@molat/backend";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSseUpdateChannel } from "../src/index.ts";
import { createSyncServer } from "../src/server.ts";
import { accessFor, tokenFor, userFor } from "./accounts.ts";

const directory = mkdtempSync(join(tmpdir(), "molat-rest-sse-limits-"));
const server = createSyncServer({
  databasePath: join(directory, "documents.sqlite"),
  userFor,
  accessFor,
  limits: { maxStreamsPerUser: 3, maxStreamsPerUserPerDocument: 2, writesPerSecond: 1, writeBurst: 3 },
});
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(directory, { recursive: true, force: true });
});

function call(method: string, path: string, body?: BodyInit, userId = "editor-1", signal?: AbortSignal): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method, body, signal, headers: { Authorization: `Bearer ${tokenFor(userId)}` } });
}

/** Opens an event stream and returns how to close it again. */
async function openStream(path: string, userId: string): Promise<{ status: number; retryAfter: string | null; close(): Promise<void> }> {
  const abort = new AbortController();
  const response = await call("GET", path, undefined, userId, abort.signal);
  return {
    status: response.status,
    retryAfter: response.headers.get("Retry-After"),
    close: async () => {
      abort.abort();
      await response.body?.cancel().catch(() => {});
    },
  };
}

describe("REST+SSE example server limits", () => {
  it("refuses a user's third stream on one document with 429 and Retry-After, and takes it again once one closes", async () => {
    const first = await openStream("/documents/crowded/events?for=updates", "streamer-1");
    const second = await openStream("/documents/crowded/events?for=presence", "streamer-1");
    const third = await openStream("/documents/crowded/events?for=updates", "streamer-1");
    expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
    expect(third.retryAfter).toBe("1");
    // Another user is not held back by it.
    const other = await openStream("/documents/crowded/events?for=updates", "streamer-2");
    expect(other.status).toBe(200);
    await first.close();
    await vi.waitFor(async () => {
      const again = await openStream("/documents/crowded/events?for=updates", "streamer-1");
      expect(again.status).toBe(200);
      await again.close();
    });
    await Promise.all([second.close(), other.close()]);
  });

  it("a client that lost its connection replaces its stream, at the limit too, and no other", async () => {
    const path = "/documents/dropped/events?for=presence";
    // The server doesn't see these close: nothing aborts them, as when a laptop changes networks.
    const peerIdOf = async (response: Response): Promise<string> => {
      const reader = response.body!.getReader();
      const hello = new TextDecoder().decode((await reader.read()).value);
      reader.releaseLock();
      return (JSON.parse(/^data: (.*)$/m.exec(hello)![1]!) as { peerId: string }).peerId;
    };
    let lost = await peerIdOf(await call("GET", path, undefined, "streamer-4"));
    const kept = await openStream(path, "streamer-4");
    for (let drop = 0; drop < 5; drop++) {
      const again = await call("GET", `${path}&replaces=${lost}`, undefined, "streamer-4");
      expect(again.status).toBe(200);
      lost = await peerIdOf(again);
    }
    // Someone else's stream, one that is gone, and one on another document are left alone, so there is no room.
    const others = await peerIdOf(await call("GET", path, undefined, "streamer-5"));
    const elsewhere = await peerIdOf(await call("GET", "/documents/dropped-2/events?for=updates", undefined, "streamer-4"));
    for (const peerId of [others, "gone", "", elsewhere]) expect((await call("GET", `${path}&replaces=${peerId}`, undefined, "streamer-4")).status).toBe(429);
    expect((await call("POST", "/documents/dropped/presence", JSON.stringify({ peerId: others, state: {} }), "streamer-5")).status).toBe(204);
    await kept.close();
  });

  it("caps a user's streams across documents", async () => {
    const open = [
      await openStream("/documents/across-a/events?for=updates", "streamer-3"),
      await openStream("/documents/across-b/events?for=updates", "streamer-3"),
      await openStream("/documents/across-c/events?for=updates", "streamer-3"),
    ];
    const over = await openStream("/documents/across-d/events?for=updates", "streamer-3");
    expect(open.map((stream) => stream.status)).toEqual([200, 200, 200]);
    expect(over.status).toBe(429);
    await Promise.all(open.map((stream) => stream.close()));
  });

  it("refuses writes past the burst with 429 and Retry-After, then takes them as the allowance refills", async () => {
    const write = (path: string, body: BodyInit) => call("POST", path, body, "writer-1");
    const statuses: number[] = [];
    let retryAfter: string | null = null;
    for (let i = 0; i < 4; i++) {
      const response = await write("/documents/busy/updates", new Uint8Array([i]));
      statuses.push(response.status);
      retryAfter ??= response.headers.get("Retry-After");
    }
    expect(statuses).toEqual([204, 204, 204, 429]);
    expect(retryAfter).toBe("1");
    // Presence and compaction draw on the same allowance.
    expect((await write("/documents/busy/presence", JSON.stringify({ peerId: "p", state: {} }))).status).toBe(429);
    // Another user has their own.
    expect((await call("POST", "/documents/busy/updates", new Uint8Array([9]), "writer-2")).status).toBe(204);
    await vi.waitFor(async () => expect((await write("/documents/busy/updates", new Uint8Array([5]))).status).toBe(204), { timeout: 3000, interval: 150 });
  });

  it("answers 400, not 500, to a request target that isn't a URL", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const port = (server.address() as AddressInfo).port;
      const statusLine = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => socket.write("GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
        let answer = "";
        socket.on("data", (chunk) => (answer += chunk.toString()));
        socket.on("end", () => resolve(answer.split("\r\n")[0]!));
        socket.on("error", reject);
      });
      expect(statusLine).toBe("HTTP/1.1 400 Bad Request");
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

describe("the adapters under the limits", () => {
  it("reports a refused send as rate-limited with the wait the server asked for, and sends again after it", async () => {
    const channel = createSseUpdateChannel({ baseUrl, token: async () => tokenFor("sender-1") }, "limited-send");
    const outcomes: (string | undefined)[] = [];
    let waitMs: number | undefined;
    for (let i = 0; i < 4; i++) {
      await channel.send(new Uint8Array([i])).then(
        () => outcomes.push("sent"),
        (error: unknown) => {
          outcomes.push(isBackendError(error) ? error.kind : "not a BackendError");
          if (isBackendError(error)) waitMs = error.retryAfterMs;
        },
      );
    }
    expect(outcomes).toEqual(["sent", "sent", "sent", "rate-limited"]);
    expect(waitMs).toBe(1000);
    await new Promise((resolve) => setTimeout(resolve, (waitMs ?? 0) + 50));
    await expect(channel.send(new Uint8Array([9]))).resolves.toBeUndefined();
    channel.close();
  });

  it("goes offline as rate-limited when its stream is refused, and comes back online once the server has room", async () => {
    const holders = [await openStream("/documents/refused/events?for=updates", "viewer-1"), await openStream("/documents/refused/events?for=updates", "viewer-1")];
    const channel = createSseUpdateChannel({ baseUrl, token: async () => tokenFor("viewer-1") }, "refused");
    await vi.waitFor(() => {
      expect(channel.status.state).toBe("offline");
      expect(isBackendError(channel.status.error) ? [channel.status.error.kind, channel.status.error.retryAfterMs] : []).toEqual(["rate-limited", 1000]);
    });
    await holders[0]!.close();
    await vi.waitFor(() => expect(channel.status.state).toBe("online"), { timeout: 5000, interval: 100 });
    channel.close();
    await holders[1]!.close();
  });

  it("reconnects past connections the server still holds", async () => {
    // Between the adapter and the server: cuts the adapter off, and keeps the server's side open.
    const cut: (() => void)[] = [];
    const held: Socket[] = [];
    const network = createServer((client) => {
      const upstream = connect((server.address() as AddressInfo).port, "127.0.0.1");
      held.push(upstream);
      client.pipe(upstream, { end: false });
      upstream.pipe(client);
      for (const socket of [client, upstream]) socket.on("error", () => {});
      cut.push(() => client.destroy());
    });
    await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
    const channel = createSseUpdateChannel({ baseUrl: `http://127.0.0.1:${(network.address() as AddressInfo).port}`, token: async () => tokenFor("roamer-1") }, "roaming");
    try {
      // The limit is two streams, so without a replacement the third connection is refused.
      for (let drop = 0; drop < 4; drop++) {
        await vi.waitFor(() => expect(channel.status.state).toBe("online"), { timeout: 3000, interval: 20 });
        for (const disconnect of cut.splice(0)) disconnect();
        await vi.waitFor(() => expect(channel.status.state).toBe("offline"), { timeout: 3000, interval: 5 });
        expect(isBackendError(channel.status.error) && channel.status.error.kind).toBe("offline");
      }
      await vi.waitFor(() => expect(channel.status.state).toBe("online"), { timeout: 3000, interval: 20 });
    } finally {
      channel.close();
      for (const socket of held) socket.destroy();
      await new Promise((resolve) => network.close(resolve));
    }
  });
});
