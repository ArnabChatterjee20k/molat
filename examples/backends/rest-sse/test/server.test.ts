// The server and the stream reader against hostile input: refused with their status or error, within the time budget.
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBackendError } from "@molat/backend";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../../test-support/time-budget.ts";
import { followEventStream, type Hello } from "../src/event-stream.ts";
import { deleteReplacedUpdates } from "../src/operator.ts";
import { createSseUpdateChannel } from "../src/index.ts";
import { createSyncServer, pageBytes } from "../src/server.ts";
import { accessFor, tokenFor, userFor } from "./accounts.ts";

const directory = mkdtempSync(join(tmpdir(), "molat-rest-sse-"));
const databasePath = join(directory, "documents.sqlite");
const server = createSyncServer({ databasePath, userFor, accessFor, maxUpdateBytes: 1024 });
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

function call(method: string, path: string, body?: BodyInit, userId = "editor-1"): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method, body, headers: { Authorization: `Bearer ${tokenFor(userId)}` } });
}

describe("REST+SSE example server", () => {
  it("refuses malformed, foreign and out-of-range cursors with 400", async () => {
    await call("POST", "/documents/cursors/updates", new Uint8Array([1, 2, 3]));
    const { cursor } = (await (await call("GET", "/documents/cursors/updates")).json()) as { cursor: string };
    const [incarnation] = cursor.split(":");
    const refused = ["x", `${incarnation}:`, `${incarnation}:-1`, `${incarnation}:1e3`, `${incarnation}:${"9".repeat(16)}`, `${incarnation}:2`, `00000000-0000-0000-0000-000000000000:0`, `${incarnation}:1' OR 1=1`];
    for (const since of refused) {
      expect((await call("GET", `/documents/cursors/updates?since=${encodeURIComponent(since)}`)).status, since).toBe(400);
    }
    expect((await call("GET", `/documents/cursors/updates?since=${encodeURIComponent(cursor)}`)).status).toBe(200);
  });

  it("refuses an update over the limit with 413 and stores nothing", async () => {
    expect((await call("POST", "/documents/big/updates", new Uint8Array(1025))).status).toBe(413);
    const { updates } = (await (await call("GET", "/documents/big/updates")).json()) as { updates: string[] };
    expect(updates).toEqual([]);
  });

  it("takes a presence state only for the caller's own stream, and caps it", async () => {
    const stream = await call("GET", "/documents/peers/events?for=presence");
    const reader = stream.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    const { peerId } = JSON.parse(/data: (.*)/.exec(first)![1]!) as Hello;
    const post = (state: unknown, userId?: string) => call("POST", "/documents/peers/presence", JSON.stringify({ peerId, state }), userId);
    expect((await post({ cursor: 1 })).status).toBe(204);
    // A peer id that isn't this user's open stream is a stream gone: 410, which the presence adapter reports as offline.
    expect((await post({ cursor: 1 }, "editor-2")).status).toBe(410);
    expect((await post({ padding: "x".repeat(4096) })).status).toBe(413);
    expect((await post([1, 2])).status).toBe(400);
    expect((await call("POST", "/documents/peers/presence", JSON.stringify({ peerId: "__proto__", state: {} }))).status).toBe(410);
    // A body that isn't `{ peerId, state }` is malformed: 400 (`invalid`), not a conflict.
    expect((await call("POST", "/documents/peers/presence", "not json")).status).toBe(400);
    expect((await call("POST", "/documents/peers/presence", JSON.stringify({ state: {} }))).status).toBe(400);
    expect((await call("POST", "/documents/peers/presence", "[1]")).status).toBe(400);
    await reader.cancel();
  });

  it("refuses deep JSON in a presence body within the time budget", async () => {
    const deep = `{"peerId":"p","state":${"[".repeat(4000)}`;
    await call("POST", "/documents/deep/presence", deep);
    const started = performance.now();
    expect((await call("POST", "/documents/deep/presence", deep)).status).toBe(400);
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
  });

  it("refuses ids outside [A-Za-z0-9_-]{1,64}, and treats built-in names as plain ids", async () => {
    expect((await call("GET", "/documents/a.b/updates")).status).toBe(400);
    expect((await call("GET", `/documents/${"a".repeat(65)}/updates`)).status).toBe(400);
    expect((await call("GET", "/documents/__proto__/updates")).status).toBe(200);
    expect((await call("GET", "/documents/constructor/updates", undefined, "outsider-1")).status).toBe(403);
  });

  it("keeps the rows a compaction replaced until the scheduled job deletes them", async () => {
    for (let i = 0; i < 3; i++) await call("POST", "/documents/compacted/updates", new Uint8Array([i]));
    const { cursor } = (await (await call("GET", "/documents/compacted/updates")).json()) as { cursor: string };
    expect((await call("POST", `/documents/compacted/compact?upTo=${encodeURIComponent(cursor)}`, new Uint8Array([9]))).status).toBe(204);
    const { updates } = (await (await call("GET", "/documents/compacted/updates")).json()) as { updates: string[] };
    expect(updates).toEqual([btoa(String.fromCharCode(9))]);
    expect(deleteReplacedUpdates(databasePath, Date.now(), 7 * 24 * 60 * 60 * 1000)).toBe(0);
    expect(deleteReplacedUpdates(databasePath, Date.now() + 8 * 24 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000)).toBe(3);
  });
  it("refuses a compaction bigger than one page, so every stored row stays loadable", async () => {
    await call("POST", "/documents/huge/updates", new Uint8Array([1]));
    const { cursor } = (await (await call("GET", "/documents/huge/updates")).json()) as { cursor: string };
    const compact = (bytes: number) => call("POST", `/documents/huge/compact?upTo=${encodeURIComponent(cursor)}`, new Uint8Array(bytes));
    expect((await compact(pageBytes + 1)).status).toBe(413);
    expect((await compact(pageBytes)).status).toBe(204);
    const channel = createSseUpdateChannel({ baseUrl, token: async () => tokenFor("editor-1") }, "huge");
    const { updates } = await channel.loadSince(null);
    expect(updates.map((update) => update.byteLength)).toEqual([pageBytes]);
    channel.close();
  });

  it("refuses limits a page couldn't carry", () => {
    expect(() => createSyncServer({ databasePath, userFor, accessFor, maxUpdateBytes: pageBytes + 1 })).toThrow(RangeError);
  });

  it("refuses an unknown stream kind without keeping anything for it", async () => {
    expect((await call("GET", "/documents/no-room/events?for=x")).status).toBe(400);
  });

});

describe("the event stream reader", () => {
  function streamOf(body: string, chunkSize: number): typeof fetch {
    return async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let index = 0; index < body.length; index += chunkSize) controller.enqueue(new TextEncoder().encode(body.slice(index, index + chunkSize)));
            controller.close();
          },
        }),
      );
  }

  async function firstDrop(body: string, chunkSize: number, maxEventBytes: number): Promise<{ kind: string; events: number; ms: number }> {
    let events = 0;
    const started = performance.now();
    return new Promise((resolve) => {
      const stop = followEventStream({ baseUrl: "https://backend.test", fetch: streamOf(body, chunkSize) }, "/events", {
        onHello: () => {},
        onEvent: () => void events++,
        onDown(error) {
          stop();
          resolve({ kind: isBackendError(error) ? error.kind : "not a BackendError", events, ms: performance.now() - started });
        },
      }, maxEventBytes);
    });
  }

  it("refuses a line that never ends, in small chunks, within the time budget", async () => {
    await firstDrop("data: " + "x".repeat(50_000), 7, 64 * 1024);
    const { kind, ms } = await firstDrop("data: " + "x".repeat(400_000), 7, 64 * 1024);
    expect(kind).toBe("invalid");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses an event made of many data lines over the cap", async () => {
    const { kind } = await firstDrop("data: xxxxxxxxxx\n".repeat(20_000), 4096, 64 * 1024);
    expect(kind).toBe("invalid");
  });

  it("reads many small events in linear time", async () => {
    const body = "event: update\ndata: AQID\n\n".repeat(20_000);
    await firstDrop(body, 1024, 64 * 1024);
    const { kind, events, ms } = await firstDrop(body, 1024, 64 * 1024);
    expect(kind).toBe("offline");
    expect(events).toBe(20_000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
