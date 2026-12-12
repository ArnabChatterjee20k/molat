// The example server refuses what it can't use, before using it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSseServer, type SseServer, type User } from "../src/server.ts";

const directory = mkdtempSync(join(tmpdir(), "molat-sse-server-"));
const alice: User = { actor: { kind: "user", id: "alice" }, name: "Alice" };
const mallory: User = { actor: { kind: "user", id: "mallory" }, name: "Mallory" };
let server: SseServer;

beforeAll(async () => {
  server = await startSseServer({ databasePath: join(directory, "db.sqlite"), users: new Map([["a", alice], ["m", mallory]]), maxUpdateBytes: 1024, maxMergedBytes: 4096 });
});

afterAll(async () => {
  await server.crash();
  rmSync(directory, { recursive: true, force: true });
});

function call(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${server.url}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
}

describe("REST + SSE example server", () => {
  it("refuses an update over the limit, and an empty one", async () => {
    expect((await call("/documents/d/updates", "a", { method: "POST", body: new Uint8Array(1025) })).status).toBe(413);
    expect((await call("/documents/d/updates", "a", { method: "POST", body: new Uint8Array(0) })).status).toBe(400);
  });

  it("refuses cursors it didn't issue, without putting them in SQL", async () => {
    for (const since of ["x", "0 or 1=1", `${"a".repeat(16)}:1`, `${"a".repeat(16)}:${"9".repeat(16)}`]) {
      expect((await call(`/documents/d/updates?since=${encodeURIComponent(since)}`, "a")).status).toBe(400);
    }
  });

  it("refuses a compaction over its cap", async () => {
    const body = JSON.stringify({ merged: "A".repeat(8000), upTo: "x" });
    expect((await call("/documents/d/compact", "a", { method: "POST", body })).status).toBe(413);
  });

  it("refuses presence for another user's peer", async () => {
    const controller = new AbortController();
    const stream = await call("/documents/d/events?topic=presence", "a", { signal: controller.signal });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    const { value } = await reader.read();
    const { peerId } = JSON.parse(/data: (.*)/.exec(value!)![1]!) as { peerId: string };
    const publish = (token: string) => call("/documents/d/presence", token, { method: "POST", body: JSON.stringify({ peerId, sequence: 1, state: { x: 1 } }) });
    expect((await publish("m")).status).toBe(403);
    expect((await publish("a")).status).toBe(204);
    controller.abort();
  });

  it("refuses ids it doesn't accept and unknown routes", async () => {
    expect((await call(`/documents/${"a".repeat(65)}/updates`, "a")).status).toBe(404);
    expect((await call("/documents/d/elsewhere", "a")).status).toBe(404);
    expect((await call("/documents/d/updates", "nobody")).status).toBe(401);
  });
});
