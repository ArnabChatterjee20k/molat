import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { createTokenAuthorizer, signToken, type Access } from "../src/auth.ts";
import { closeCode, messageType } from "../src/room.ts";
import { createCollabServer, onExpiry, type CollabServer } from "../src/server.ts";
import type { DocumentStore } from "../src/document-store.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];

async function start(store = createMemoryStore(), maxMessageBytes = 64 * 1024) {
  const server = createCollabServer({
    store,
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
  });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, store, base: `127.0.0.1:${port}` };
}

async function startWith(store: DocumentStore, flushIntervalMs = 5) {
  const server = createCollabServer({ store, authorize: createTokenAuthorizer(secret), maxMessageBytes: 64 * 1024, flushIntervalMs, compactAfterUpdates: 1000 });
  servers.push(server);
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, base: `127.0.0.1:${port}` };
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

/** Asks the server to confirm everything sent so far, as @molat/offline does: a sync step 1, answered by a step 2. */
function confirm(client: TestClient): Promise<void> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer) => {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      if (decoding.readVarUint(decoder) !== messageType.sync) return;
      if (decoding.readVarUint(decoder) !== syncProtocol.messageYjsSyncStep2) return;
      client.ws.off("message", onMessage);
      resolve();
    };
    client.ws.on("message", onMessage);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.sync);
    syncProtocol.writeSyncStep1(encoder, client.doc);
    client.send(encoding.toUint8Array(encoder));
  });
}

/** The counts in every `saved` message a client receives. */
function savedCounts(client: TestClient): number[] {
  const counts: number[] = [];
  client.ws.on("message", (data: Buffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    if (decoding.readVarUint(decoder) === messageType.saved) counts.push(decoding.readVarUint(decoder));
  });
  return counts;
}

/**
 * A store that a crash cuts off: after `crash()`, writes are lost as if the process had died before making
 * them. The documents written before the crash stay, for a new server to load.
 */
function crashableStore() {
  const durable = createMemoryStore();
  let isCrashed = false;
  const store: DocumentStore = {
    load: (documentId) => durable.load(documentId),
    appendUpdate: async (documentId, update) => {
      if (!isCrashed) await durable.appendUpdate(documentId, update);
    },
    compact: async (documentId, state, basedOnVersion) => {
      if (isCrashed) throw new Error("crashed");
      return durable.compact(documentId, state, basedOnVersion);
    },
    isReady: async () => !isCrashed,
  };
  return { store, durable, crash: () => (isCrashed = true) };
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

  it("confirms an edit only once it is stored, so a crash right after the confirmation keeps it", async () => {
    const { store, durable, crash } = crashableStore();
    // A long flush interval: before the fix, edits sat in memory this long after being confirmed.
    const first = createCollabServer({ store, authorize: createTokenAuthorizer(secret), maxMessageBytes: 64 * 1024, flushIntervalMs: 10_000, compactAfterUpdates: 1000 });
    const { port } = await first.listen(0, "127.0.0.1");
    const alice = new TestClient(`ws://127.0.0.1:${port}/collab/doc-1?token=${token("doc-1")}`);
    await alice.synced;
    alice.doc.getText("body").insert(0, "confirmed edit");
    await confirm(alice);
    crash();
    alice.ws.terminate();
    await first.close();

    const { base } = await start(durable);
    const reader = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "bob")}`);
    await reader.synced;
    expect(reader.doc.getText("body").toString()).toBe("confirmed edit");
    await reader.close();
  });

  it("answers a new client at once while an editor's confirmation waits for the store", async () => {
    const durable = createMemoryStore();
    let isStoreDown = false;
    const store: DocumentStore = {
      ...durable,
      appendUpdate: async (documentId, update) => {
        if (isStoreDown) throw new Error("database down");
        await durable.appendUpdate(documentId, update);
      },
    };
    const { base, server } = await startWith(store);
    const alice = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
    await alice.synced;
    isStoreDown = true;
    alice.doc.getText("body").insert(0, "not stored yet");
    let isConfirmed = false;
    const confirmed = confirm(alice).then(() => (isConfirmed = true));
    const bob = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "bob")}`);
    await bob.synced;
    await waitFor(() => bob.doc.getText("body").toString() === "not stored yet");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isConfirmed).toBe(false);
    isStoreDown = false;
    await confirmed;
    expect(server.metrics.persistFailures).toBeGreaterThan(0);
    await Promise.all([alice.close(), bob.close()]);
  });

  it("sends clients that ask for it a saved count of their update messages once those are stored", async () => {
    const { base } = await startWith(createMemoryStore());
    const alice = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`, ["molat.saved"]);
    const counts = savedCounts(alice);
    const bob = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "bob")}`);
    const bobCounts = savedCounts(bob);
    await Promise.all([alice.synced, bob.synced]);
    // Alice's handshake step 2 is update message 1; three edits follow, one of them a deletion only.
    alice.doc.getText("body").insert(0, "abc");
    alice.doc.getText("body").insert(3, "def");
    alice.doc.getText("body").delete(0, 1);
    await waitFor(() => counts.at(-1) === 4);
    bob.doc.getText("body").insert(0, "x");
    await waitFor(() => bob.doc.getText("body").toString() === "xbcdef" || bob.doc.getText("body").toString() === "bcdefx");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(bobCounts).toEqual([]);
    expect(counts.every((count, i) => i === 0 || count > counts[i - 1]!)).toBe(true);
    await Promise.all([alice.close(), bob.close()]);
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
