import { afterEach, describe, expect, it, vi } from "vitest";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import { closeCode, messageType } from "../src/room.ts";
import { createCollabServer, onExpiry, type CollabServer, type CollabServerOptions } from "../src/server.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];

async function start(store = createMemoryStore(), maxMessageBytes = 64 * 1024, limits: Partial<CollabServerOptions> = {}) {
  const server = createCollabServer({
    store,
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    ...limits,
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, store, base: `127.0.0.1:${port}` };
}

function token(doc: string, access: Access = "edit", sub = "alice", ttlSeconds = 60): string {
  return signToken(secret, { sub, doc, access, exp: Math.floor(Date.now() / 1000) + ttlSeconds });
}

function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
    ws.on("open", () => {
      ws.close();
      resolve(101);
    });
    ws.on("error", () => {});
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("createCollabServer", () => {
  it("syncs two clients on the same document and persists on close", async () => {
    const { base, store, server } = await start();
    const alice = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    const bob = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "bob")}`);
    await Promise.all([alice.synced, bob.synced]);

    alice.doc.getText("body").insert(0, "Hello");
    bob.doc.getMap("meta").set("title", "Notes");
    await waitFor(() => bob.doc.getText("body").toString() === "Hello" && alice.doc.getMap("meta").get("title") === "Notes");

    await Promise.all([alice.close(), bob.close()]);
    await server.close();
    expect(store.documents.get("doc-1")?.snapshot).toBeTruthy();
  });

  it("accepts the token in an Authorization header", async () => {
    const { base } = await start();
    expect(await upgradeStatus(`ws://${base}/collab/doc-1`, { authorization: `Bearer ${token("doc-1")}` })).toBe(101);
  });

  it("refuses upgrades without a valid token for the document, or with a bad path", async () => {
    const { base, server } = await start();
    expect(await upgradeStatus(`ws://${base}/collab/doc-1`)).toBe(401);
    expect(await upgradeStatus(`ws://${base}/collab/doc-1?token=${token("doc-2")}`)).toBe(401);
    expect(await upgradeStatus(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "alice", -5)}`)).toBe(401);
    expect(await upgradeStatus(`ws://${base}/collab/..%2Fsecrets?token=${token("*")}`)).toBe(404);
    expect(await upgradeStatus(`ws://${base}/elsewhere?token=${token("*")}`)).toBe(404);
    expect(server.metrics.connectionsRefused).toBe(5);
  });

  it("keeps a read-only client from changing the document", async () => {
    const { base } = await start();
    const editor = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    const viewer = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "bob")}`);
    await Promise.all([editor.synced, viewer.synced]);
    editor.doc.getText("body").insert(0, "visible");
    await waitFor(() => viewer.doc.getText("body").toString() === "visible");

    viewer.doc.getText("body").insert(0, "vandal ");
    expect((await viewer.closed).code).toBe(closeCode.readOnly);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(editor.doc.getText("body").toString()).toBe("visible");
    await editor.close();
  });

  it("keeps a read-only client connected to a document that has deletions", async () => {
    const { base } = await start();
    const editor = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await editor.synced;
    editor.doc.getText("body").insert(0, "draft text");
    editor.doc.getText("body").delete(0, 6);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const viewer = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "bob")}`);
    await viewer.synced;
    // Reconnecting with the document already in hand makes its step 2 carry the delete set.
    const returning = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "carol")}`);
    Y.applyUpdate(returning.doc, Y.encodeStateAsUpdate(viewer.doc));
    await returning.synced;
    const closedEarly = await Promise.race([returning.closed, new Promise((resolve) => setTimeout(() => resolve(null), 200))]);
    expect(closedEarly).toBeNull();
    expect(returning.doc.getText("body").toString()).toBe("text");
    await Promise.all([editor.close(), viewer.close(), returning.close()]);
  });

  it("closes a connection whose message exceeds the size limit", async () => {
    const { base } = await start(createMemoryStore(), 2048);
    const client = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await client.synced;
    client.doc.getText("body").insert(0, "x".repeat(10_000));
    expect((await client.closed).code).toBe(1009);
  });

  it("closes a connection that sends messages faster than its rate limit with 4429, and counts it", async () => {
    const { base } = await start(createMemoryStore(), 64 * 1024, { messageRate: { perSecond: 1, burst: 10 } });
    const client = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await client.synced;
    for (let i = 0; i < 30; i++) client.doc.getText("body").insert(0, "x");
    expect(await client.closed).toEqual({ code: closeCode.rateLimited, reason: "too many messages" });
    expect(await (await fetch(`http://${base}/metrics`)).text()).toContain('molat_limits_hit_total{limit="messages"} 1');
  });

  it("closes a connection that sends more bytes than its rate limit with 4429", async () => {
    const { base } = await start(createMemoryStore(), 8 * 1024, { byteRate: { perSecond: 1024, burst: 8 * 1024 } });
    const client = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await client.synced;
    for (let i = 0; i < 4; i++) client.doc.getText("body").insert(0, "x".repeat(3000));
    expect(await client.closed).toEqual({ code: closeCode.rateLimited, reason: "too many bytes" });
    expect(await (await fetch(`http://${base}/metrics`)).text()).toContain('molat_limits_hit_total{limit="bytes"} 1');
  });

  it("closes an actor's connections past the per-actor cap with 4429, and lets others connect", async () => {
    const { base } = await start(createMemoryStore(), 64 * 1024, { maxConnectionsPerActor: 2 });
    const first = new TestClient(`ws://${base}/collab/doc-1?token=${token("*")}`);
    const second = new TestClient(`ws://${base}/collab/doc-2?token=${token("*")}`);
    await Promise.all([first.synced, second.synced]);
    const third = new TestClient(`ws://${base}/collab/doc-3?token=${token("*")}`);
    expect(await third.closed).toEqual({ code: closeCode.rateLimited, reason: "too many connections" });
    const bob = new TestClient(`ws://${base}/collab/doc-1?token=${token("*", "edit", "bob")}`);
    await bob.synced;
    await first.close();
    const again = new TestClient(`ws://${base}/collab/doc-3?token=${token("*")}`);
    await again.synced;
    expect(await (await fetch(`http://${base}/metrics`)).text()).toContain('molat_limits_hit_total{limit="connections-per-actor"} 1');
    await Promise.all([second.close(), bob.close(), again.close()]);
  });

  it("closes an editor whose change would grow the document past its size limit with 4413", async () => {
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { maxDocumentBytes: 4096 });
    const editor = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    const watcher = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "bob")}`);
    await Promise.all([editor.synced, watcher.synced]);
    editor.doc.getText("body").insert(0, "small");
    await waitFor(() => watcher.doc.getText("body").toString() === "small");
    editor.doc.getText("body").insert(0, "x".repeat(10_000));
    expect(await editor.closed).toEqual({ code: closeCode.documentTooLarge, reason: "document too large" });
    expect(watcher.doc.getText("body").toString()).toBe("small");
    expect(server.metrics.limitsHit.get("document-size")).toBe(1);
    await watcher.close();
  });

  it("asks for the metrics token on /metrics when one is set, and leaves health checks open", async () => {
    const metricsToken = "metrics-token-metrics-token";
    const { base } = await start(createMemoryStore(), 64 * 1024, { metricsToken });
    expect((await fetch(`http://${base}/metrics`)).status).toBe(401);
    expect((await fetch(`http://${base}/metrics`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const allowed = await fetch(`http://${base}/metrics`, { headers: { authorization: `Bearer ${metricsToken}` } });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain("molat_rooms 0");
    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    expect((await fetch(`http://${base}/readyz`)).status).toBe(200);
  });

  it("refuses a byte burst smaller than the largest message, as the env path does", () => {
    expect(() =>
      createCollabServer({
        store: createMemoryStore(),
        authorize: createTokenAuthorizer(secret),
        maxMessageBytes: 64 * 1024 * 1024,
        flushIntervalMs: 5,
        compactAfterUpdates: 1000,
      }),
    ).toThrowError(/byteRate.burst .* must be at least maxMessageBytes/);
  });

  it("doesn't let a viewer's 4-byte sync requests make the server encode the document over and over", async () => {
    // A document whose full encode takes real work: 30,000 scattered inserts.
    const source = new Y.Doc();
    const body = source.getText("body");
    let seed = 1;
    const random = (below: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % below;
    source.transact(() => {
      for (let i = 0; i < 30_000; i++) body.insert(random(body.length + 1), "abcd".slice(0, 1 + random(4)));
    });
    const store = createMemoryStore();
    store.documents.set("doc-1", { snapshot: Y.encodeStateAsUpdate(source), snapshotVersion: 1, updates: [] });
    const { base, server } = await start(store, 64 * 1024, { byteRate: { perSecond: 64 * 1024, burst: 4 * 1024 * 1024 } });
    const stepOne = (stateVector: Uint8Array) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
      encoding.writeVarUint8Array(encoder, stateVector);
      return encoding.toUint8Array(encoder);
    };
    const flood = async (stateVector: Uint8Array) => {
      const ws = new WebSocket(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "mallory")}`);
      const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
      await new Promise((resolve) => ws.on("open", resolve));
      const started = performance.now();
      for (let i = 0; i < 100; i++) ws.send(stepOne(stateVector));
      const result = await closed;
      return { ...result, elapsed: performance.now() - started };
    };
    // Empty state vectors: answered from one cached encode, then closed for bytes.
    const empty = await flood(Y.encodeStateVector(new Y.Doc()));
    expect(empty).toMatchObject({ code: closeCode.rateLimited, reason: "too many bytes" });
    expect(empty.elapsed).toBeLessThan(timeBudgetMs());
    expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(2);
    // Stale state vectors can't be cached: a few computed replies, then closed.
    const staleVector = encoding.createEncoder();
    encoding.writeVarUint(staleVector, 1);
    encoding.writeVarUint(staleVector, source.clientID);
    encoding.writeVarUint(staleVector, 5);
    const stale = await flood(encoding.toUint8Array(staleVector));
    expect(stale).toMatchObject({ code: closeCode.rateLimited, reason: "too many sync requests" });
    expect(stale.elapsed).toBeLessThan(timeBudgetMs());
    expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(2 + 4);
  });

  it("closes a connection when its authorization expires", async () => {
    const { base } = await start();
    const client = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "alice", 1)}`);
    await client.synced;
    expect((await client.closed).code).toBe(closeCode.authorizationExpired);
  });

  it("serves health, readiness and metrics", async () => {
    const { base, server } = await start();
    const client = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await client.synced;
    client.doc.getText("body").insert(0, "hi");
    await waitFor(() => server.metrics.updatesReceived === 1);

    expect((await fetch(`http://${base}/healthz`)).status).toBe(200);
    expect((await fetch(`http://${base}/readyz`)).status).toBe(200);
    const metrics = await (await fetch(`http://${base}/metrics`)).text();
    expect(metrics).toContain("molat_rooms 1");
    expect(metrics).toContain("molat_connections 1");
    expect(metrics).toContain("molat_updates_received_total 1");
    await client.close();
  });

  it("flushes and snapshots open documents on shutdown and closes clients with 1012", async () => {
    const { base, store, server } = await start();
    const client = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await client.synced;
    client.doc.getText("body").insert(0, "saved on shutdown");
    await waitFor(() => server.metrics.updatesReceived === 1);

    await server.close();
    expect((await client.closed).code).toBe(1012);

    const { base: restarted } = await start(store);
    const reader = new TestClient(`ws://${restarted}/collab/doc-1?token=${token("doc-1", "read")}`);
    await reader.synced;
    expect(reader.doc.getText("body").toString()).toBe("saved on shutdown");
    await reader.close();
  });

  it("does not lose updates when a client reconnects while the room is closing", async () => {
    const { base, store } = await start();
    const first = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await first.synced;
    first.doc.getText("body").insert(0, "first");
    await first.close();
    const second = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await second.synced;
    expect(second.doc.getText("body").toString()).toBe("first");
    await second.close();
    await waitFor(() => (store.documents.get("doc-1")?.updates.length ?? 1) === 0);
  });

  it("waits out an expiry longer than one timer can wait, without closing early", () => {
    vi.useFakeTimers();
    try {
      let expired = 0;
      onExpiry({ actor: "alice", access: "edit", expiresAt: Date.now() + 2_500 }, () => (expired += 1), 1_000);
      vi.advanceTimersByTime(2_499);
      expect(expired).toBe(0);
      vi.advanceTimersByTime(1);
      expect(expired).toBe(1);
      vi.advanceTimersByTime(10_000);
      expect(expired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
