import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { createTokenAuthorizer, signToken, type Access, type Authorization, type Authorize } from "../src/auth.ts";
import { closeCode, messageType } from "../src/room.ts";
import { defaultLimits } from "../src/limits.ts";
import { createCollabServer, onExpiry, type CollabServer, type CollabServerOptions } from "../src/server.ts";
import type { DocumentStore } from "../src/document-store.ts";
import { defaultUnfurlLimits } from "../src/unfurl.ts";
import { createMemoryStore, TestClient, waitFor } from "./collab-client.ts";

const secret = "unit-test-secret-unit-test-secret";
const servers: CollabServer[] = [];

async function start(store = createMemoryStore(), maxMessageBytes = 64 * 1024, extra: Partial<CollabServerOptions> = {}) {
  const server = createCollabServer({
    store,
    authorize: createTokenAuthorizer(secret),
    maxMessageBytes,
    flushIntervalMs: 5,
    compactAfterUpdates: 1000,
    // Close documents as soon as their last client leaves, so tests can check what was saved.
    roomIdleMs: 0,
    ...extra,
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

function upgradeStatus(url: string, headers: Record<string, string> = {}, protocols?: string[]): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, protocols, { headers });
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
    appendUpdate: async (documentId, update, options) => {
      if (!isCrashed) return durable.appendUpdate(documentId, update, options);
    },
    compact: async (documentId, state, basedOnVersion) => {
      if (isCrashed) throw new Error("crashed");
      return durable.compact(documentId, state, basedOnVersion);
    },
    settleWaitingUpdates: async (documentId, outcome) => {
      if (!isCrashed) await durable.settleWaitingUpdates(documentId, outcome);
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

  describe("a room that Yjs threw in", () => {
    /** The text "boom" in the body makes the server's document throw when a transaction is cleaned up, as Yjs can. */
    function throwOnBoom(isClientDoc: (doc: Y.Doc) => boolean) {
      const prototype = Y.Doc.prototype as unknown as { emit(name: string, args: unknown[]): void };
      const original = prototype.emit;
      const state = { isArmed: false };
      const spy = vi.spyOn(prototype, "emit").mockImplementation(function (this: Y.Doc, name: string, args: unknown[]) {
        if (state.isArmed && name === "afterTransactionCleanup" && !isClientDoc(this) && this.share.has("body") && this.getText("body").toString().includes("boom")) {
          throw new Error("boom");
        }
        return original.call(this, name, args);
      });
      return { state, spy };
    }

    function syncUpdateMessage(update: Uint8Array): Uint8Array {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      syncProtocol.writeUpdate(encoder, update);
      return encoding.toUint8Array(encoder);
    }

    async function within<T>(promise: Promise<T>, ms = 3000): Promise<T> {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), ms)))]);
      } finally {
        clearTimeout(timer);
      }
    }

    it("closes its clients with 4510, and a client that reconnects gets a freshly loaded room that answers it", async () => {
      const { base } = await startWith(createMemoryStore());
      const alice = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`);
      const bob = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "bob")}`);
      await Promise.all([alice.synced, bob.synced]);
      alice.doc.getText("body").insert(0, "hello");
      await confirm(alice);
      const raw = new Y.Doc();
      Y.applyUpdate(raw, Y.encodeStateAsUpdate(alice.doc));
      const updates: Uint8Array[] = [];
      raw.on("update", (update: Uint8Array) => updates.push(update));
      raw.getText("body").insert(5, "boom");
      const { state, spy } = throwOnBoom((doc) => doc === alice.doc || doc === bob.doc || doc === raw);
      try {
        state.isArmed = true;
        alice.send(syncUpdateMessage(updates[0]!));
        expect((await within(alice.closed)).code).toBe(closeCode.outOfSync);
        expect((await within(bob.closed)).code).toBe(closeCode.outOfSync);
        state.isArmed = false;
        const carol = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "carol")}`);
        await within(carol.synced);
        expect(carol.doc.getText("body").toString()).toContain("hello");
        const dave = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "dave")}`);
        await within(dave.synced);
        carol.doc.getText("body").insert(0, "!");
        await waitFor(() => dave.doc.getText("body").toString().startsWith("!"));
        await Promise.all([carol.close(), dave.close()]);
      } finally {
        spy.mockRestore();
      }
    });

    it("also closes a connection that was waiting for the room to load when it stopped", async () => {
      const durable = createMemoryStore();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const store: DocumentStore = {
        ...durable,
        load: async (documentId) => {
          await gate;
          return durable.load(documentId);
        },
      };
      const { base } = await startWith(store);
      const raw = new Y.Doc();
      const updates: Uint8Array[] = [];
      raw.on("update", (update: Uint8Array) => updates.push(update));
      raw.getText("body").insert(0, "boom");
      const { state, spy } = throwOnBoom((doc) => doc === raw);
      try {
        state.isArmed = true;
        // Bob's first message is held while the room loads, and makes the room stop as soon as he joins it.
        const bob = new WebSocket(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "bob")}`);
        bob.on("error", () => {});
        const bobClosed = new Promise<number>((resolve) => bob.on("close", (code) => resolve(code)));
        await new Promise<void>((resolve) => bob.once("open", () => resolve()));
        bob.send(syncUpdateMessage(updates[0]!));
        const carol = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1", "edit", "carol")}`);
        await new Promise<void>((resolve) => carol.ws.once("open", () => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 200));
        release();
        expect(await within(bobClosed)).toBe(closeCode.outOfSync);
        expect((await within(carol.closed)).code).toBe(closeCode.outOfSync);
      } finally {
        spy.mockRestore();
      }
    });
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
    const alice = new TestClient(`ws://${base}/collab/doc-1?token=${token("doc-1")}`, ["molat", "molat.saved"]);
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

  it("takes the token from the WebSocket subprotocol list, and selects only the molat protocol", async () => {
    const { base, server } = await start();
    const client = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    await client.synced;
    expect(client.ws.protocol).toBe("molat");
    client.doc.getText("body").insert(0, "hi");
    await waitFor(() => server.metrics.updatesReceived === 1);
    expect(server.metrics.queryTokenConnections).toBe(0);
    await client.close();
    // The token protocol alone can't be selected (that would echo the token), so molat must be offered too.
    expect(await upgradeStatus(`ws://${base}/collab/doc-1`, {}, [`molat.token.${token("doc-1")}`])).toBe(400);
    expect(await upgradeStatus(`ws://${base}/collab/doc-1`, {}, ["molat", "molat.token.not-a-token"])).toBe(401);
  });

  it("counts connections that still send ?token=, and refuses them when query tokens are turned off", async () => {
    const open = await start();
    expect(await upgradeStatus(`ws://${open.base}/collab/doc-1?token=${token("doc-1")}`)).toBe(101);
    await waitFor(() => open.server.metrics.queryTokenConnections === 1);
    expect(await (await fetch(`http://${open.base}/metrics`)).text()).toContain("molat_query_token_connections_total 1");

    const closed = await start(createMemoryStore(), 64 * 1024, { acceptQueryToken: false });
    expect(await upgradeStatus(`ws://${closed.base}/collab/doc-1?token=${token("doc-1")}`)).toBe(401);
    expect(await upgradeStatus(`ws://${closed.base}/collab/doc-1`, {}, ["molat", `molat.token.${token("doc-1")}`])).toBe(101);
    expect(await upgradeStatus(`ws://${closed.base}/collab/doc-1`, { authorization: `Bearer ${token("doc-1")}` })).toBe(101);
  });

  it("closes a connection whose token is revoked within the re-authorization interval, with 4401", async () => {
    const revoked = new Set<string>();
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => (revoked.has(given) ? null : verify(given, documentId));
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 200 });
    const aliceToken = token("doc-1");
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${aliceToken}`]);
    const bob = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "bob")}`]);
    await Promise.all([alice.synced, bob.synced]);
    const revokedAt = Date.now();
    revoked.add(aliceToken);
    expect(await alice.closed).toEqual({ code: closeCode.authorizationExpired, reason: "authorization revoked" });
    expect(Date.now() - revokedAt).toBeLessThan(1000);
    expect(server.metrics.authorizationsRevoked).toBe(1);
    expect(bob.ws.readyState).toBe(WebSocket.OPEN);
    await bob.close();
  });

  it("applies a lowered role in place: the connection stays open and its next edit is refused with 4403", async () => {
    const roles = new Map<string, Access>([["alice", "edit"]]);
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => {
      const verified = await verify(given, documentId);
      return verified && ({ ...verified, access: roles.get(verified.actor) ?? verified.access } satisfies Authorization);
    };
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0 });
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    const bob = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "bob")}`]);
    await Promise.all([alice.synced, bob.synced]);
    alice.doc.getText("body").insert(0, "one ");
    await waitFor(() => bob.doc.getText("body").toString() === "one ");

    roles.set("alice", "read");
    expect(await server.reauthorize({ actor: "alice" })).toEqual({ checked: 1, revoked: 0 });
    expect(alice.ws.readyState).toBe(WebSocket.OPEN);
    alice.doc.getText("body").insert(0, "two ");
    expect((await alice.closed).code).toBe(closeCode.readOnly);
    expect(bob.doc.getText("body").toString()).toBe("one ");
    await bob.close();
  });

  it("re-authorizes on demand through POST /admin/reauthorize, behind the admin token", async () => {
    const revoked = new Set<string>();
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => (revoked.has(given) ? null : verify(given, documentId));
    const adminToken = "admin-token-admin-token-admin-token";
    const { base } = await start(createMemoryStore(), 64 * 1024, { authorize, adminToken, reauthorizeIntervalMs: 0 });
    const aliceToken = token("*");
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${aliceToken}`]);
    const bob = new TestClient(`ws://${base}/collab/doc-2`, ["molat", `molat.token.${token("*", "edit", "bob")}`]);
    await Promise.all([alice.synced, bob.synced]);
    revoked.add(aliceToken);

    const post = (body: string, authorization = `Bearer ${adminToken}`) =>
      fetch(`http://${base}/admin/reauthorize`, { method: "POST", headers: { authorization, "content-type": "application/json" }, body });
    expect((await post("{}", "Bearer wrong")).status).toBe(401);
    expect((await post("not json")).status).toBe(400);
    expect((await post('{"actor": 7}')).status).toBe(400);
    expect((await post('{"actor": "alice", "role": "x"}')).status).toBe(400);
    expect((await post(JSON.stringify({ actor: "a".repeat(10_000) }))).status).toBe(413);
    const answer = await post('{"actor": "alice"}');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ checked: 1, revoked: 1 });
    expect((await alice.closed).code).toBe(closeCode.authorizationExpired);
    expect(bob.ws.readyState).toBe(WebSocket.OPEN);
    await bob.close();
  });

  it("restores a document to a restore point over REST: every client converges on it, and the restore is audited", async () => {
    const adminToken = "admin-token-admin-token-admin-token";
    const store = createMemoryStore();
    const { base } = await start(store, 64 * 1024, { adminToken });
    // A restore point holding "Hello", made before anyone edits further.
    const earlier = new Y.Doc();
    earlier.getText("body").insert(0, "Hello");
    await store.appendUpdate("doc-1", Y.encodeStateAsUpdate(earlier));
    await store.compact("doc-1", Y.encodeStateAsUpdate(earlier), null);
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    const bob = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "bob")}`]);
    await Promise.all([alice.synced, bob.synced]);
    alice.doc.getText("body").delete(0, 2);
    alice.doc.getText("body").insert(3, " and more");
    await waitFor(() => bob.doc.getText("body").toString() === "llo and more");

    const call = (path: string, method: string, body?: string, authorization = `Bearer ${adminToken}`) =>
      fetch(`http://${base}/admin/documents/doc-1/${path}`, { method, headers: { authorization }, ...(body === undefined ? {} : { body }) });
    expect((await call("restore-points", "GET", undefined, "Bearer wrong")).status).toBe(401);
    expect((await call("restore-points", "POST", "{}")).status).toBe(405);
    const listed = await call("restore-points", "GET");
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ restorePoints: [{ version: 1, createdAt: expect.any(String) }] });
    expect((await call("restore", "POST", "not json")).status).toBe(400);
    expect((await call("restore", "POST", '{"version": 1, "extra": true}')).status).toBe(400);
    expect((await call("restore", "POST", '{"version": 2}')).status).toBe(404);
    expect((await call("restore", "POST", JSON.stringify({ version: 1, requestedBy: "x".repeat(10_000) }))).status).toBe(413);

    const restored = await call("restore", "POST", '{"version": 1, "requestedBy": "ops"}');
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ version: 1 });
    await waitFor(() => alice.doc.getText("body").toString() === "Hello" && bob.doc.getText("body").toString() === "Hello");
    expect(store.audit).toEqual([{ documentId: "doc-1", version: 1, requestedBy: "ops" }]);
    // Stored: a client that joins later loads the restored text.
    await Promise.all([alice.close(), bob.close()]);
    const carol = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "read", "carol")}`]);
    await carol.synced;
    expect(carol.doc.getText("body").toString()).toBe("Hello");
    await carol.close();
  });

  it("loads nothing when shutdown starts while a restore reads its restore point", async () => {
    const adminToken = "admin-token-admin-token-admin-token";
    const store = createMemoryStore();
    const doc = new Y.Doc();
    doc.getText("body").insert(0, "v1");
    await store.compact("doc-1", Y.encodeStateAsUpdate(doc), null);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reading!: () => void;
    const isReading = new Promise<void>((resolve) => (reading = resolve));
    const loads: string[] = [];
    const slow = {
      ...store,
      load: (documentId: string) => (loads.push(documentId), store.load(documentId)),
      loadRestorePoint: async (documentId: string, version: number) => (reading(), await released, store.loadRestorePoint!(documentId, version)),
    };
    const { base, server } = await start(slow, 64 * 1024, { adminToken });
    const answer = fetch(`http://${base}/admin/documents/doc-1/restore`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
      body: '{"version": 1}',
    });
    await isReading;
    const closed = server.close();
    release();
    // Shutdown drops open HTTP connections, so the caller sees 503 or a reset; either way nothing is restored.
    expect(await answer.then((response) => String(response.status), () => "reset")).toMatch(/^(503|reset)$/);
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(loads).toEqual([]);
  });

  it("restores a document no one has open", async () => {
    const adminToken = "admin-token-admin-token-admin-token";
    const store = createMemoryStore();
    const { base } = await start(store, 64 * 1024, { adminToken });
    const doc = new Y.Doc();
    doc.getText("body").insert(0, "v1");
    await store.compact("doc-1", Y.encodeStateAsUpdate(doc), null);
    doc.getText("body").insert(2, " and v2");
    await store.compact("doc-1", Y.encodeStateAsUpdate(doc), 1);
    const restored = await fetch(`http://${base}/admin/documents/doc-1/restore`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
      body: '{"version": 1}',
    });
    expect(restored.status).toBe(200);
    expect(store.audit).toEqual([{ documentId: "doc-1", version: 1, requestedBy: null }]);
    const reader = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "read", "carol")}`]);
    await reader.synced;
    expect(reader.doc.getText("body").toString()).toBe("v1");
    await reader.close();
  });

  it("hides the admin endpoint when no admin token is set", async () => {
    const { base } = await start();
    expect((await fetch(`http://${base}/admin/reauthorize`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(`http://${base}/admin/documents/doc-1/restore-points`)).status).toBe(404);
    expect((await fetch(`http://${base}/admin/documents/doc-1/restore`, { method: "POST", body: '{"version": 1}' })).status).toBe(404);
  });

  it("keeps a connection open when re-authorization fails, and counts the failure", async () => {
    let isBackendDown = false;
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => {
      if (isBackendDown) throw new Error("auth backend down");
      return verify(given, documentId);
    };
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0 });
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    await alice.synced;
    isBackendDown = true;
    expect(await server.reauthorize()).toEqual({ checked: 1, revoked: 0 });
    expect(server.metrics.reauthorizeFailures).toBe(1);
    expect(alice.ws.readyState).toBe(WebSocket.OPEN);
    await alice.close();
  });

  it("drops everything a revoked client sends while it ignores the close frame, and terminates it after a grace period", async () => {
    const revoked = new Set<string>();
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => (revoked.has(given) ? null : verify(given, documentId));
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0 });
    const aliceToken = token("doc-1");
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${aliceToken}`]);
    const bob = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "bob")}`]);
    await Promise.all([alice.synced, bob.synced]);
    alice.setPresence({ name: "Alice" });
    await waitFor(() => bob.awareness.getStates().has(alice.doc.clientID));
    // A client that never answers the close frame: the socket stays open on its side.
    alice.ws.close = () => {};
    revoked.add(aliceToken);
    const revokedAt = Date.now();
    expect(await server.reauthorize({ actor: "alice" })).toEqual({ checked: 1, revoked: 1 });
    alice.doc.getText("body").insert(0, "written after revocation ");
    alice.setPresence({ name: "Mallory" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.doc.getText("body").toString()).toBe("");
    expect(bob.awareness.getStates().has(alice.doc.clientID)).toBe(false);
    await alice.closed;
    expect(Date.now() - revokedAt).toBeLessThan(5000);
    await bob.close();
  });

  it("drops presence from a lowered client refused with 4403 while it ignores the close frame", async () => {
    const roles = new Map<string, Access>([["alice", "edit"]]);
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => {
      const verified = await verify(given, documentId);
      return verified && ({ ...verified, access: roles.get(verified.actor) ?? verified.access } satisfies Authorization);
    };
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0 });
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    const bob = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "bob")}`]);
    await Promise.all([alice.synced, bob.synced]);
    alice.ws.close = () => {};
    roles.set("alice", "read");
    await server.reauthorize({ actor: "alice" });
    alice.doc.getText("body").insert(0, "refused ");
    await new Promise((resolve) => setTimeout(resolve, 100));
    alice.setPresence({ name: "after refusal" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(bob.doc.getText("body").toString()).toBe("");
    expect(bob.awareness.getStates().has(alice.doc.clientID)).toBe(false);
    await alice.closed;
    await bob.close();
  });

  it("counts a re-authorization that never settles as failed, so the admin call still answers", async () => {
    let isHanging = false;
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = (given, documentId) => (isHanging ? new Promise(() => {}) : verify(given, documentId));
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0, reauthorizeTimeoutMs: 200 });
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    await alice.synced;
    isHanging = true;
    expect(await server.reauthorize()).toEqual({ checked: 1, revoked: 0 });
    expect(server.metrics.reauthorizeFailures).toBe(1);
    isHanging = false;
    expect(await server.reauthorize()).toEqual({ checked: 1, revoked: 0 });
    await alice.close();
  });

  it("starts a fresh check on demand instead of joining one that started before a revocation", async () => {
    const revoked = new Set<string>();
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => {
      const isRevoked = revoked.has(given); // read before the slow part, as a backend round-trip would
      await new Promise((resolve) => setTimeout(resolve, 100));
      return isRevoked ? null : verify(given, documentId);
    };
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0 });
    const aliceToken = token("doc-1");
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${aliceToken}`]);
    await alice.synced;
    const earlier = server.reauthorize();
    revoked.add(aliceToken);
    const later = server.reauthorize({ actor: "alice" });
    expect(await earlier).toEqual({ checked: 1, revoked: 0 });
    expect(await later).toEqual({ checked: 1, revoked: 1 });
    expect((await alice.closed).code).toBe(closeCode.authorizationExpired);
  });

  it("closes a connection with 4401 once its authorization can't be confirmed for longer than the maximum", async () => {
    let isBackendDown = false;
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => {
      if (isBackendDown) throw new Error("auth backend down");
      return verify(given, documentId);
    };
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, reauthorizeIntervalMs: 0, reauthorizeMaxStaleMs: 400 });
    const alice = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1")}`]);
    await alice.synced;
    isBackendDown = true;
    expect(await server.reauthorize()).toEqual({ checked: 1, revoked: 0 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await server.reauthorize()).toEqual({ checked: 1, revoked: 1 });
    expect(await alice.closed).toEqual({ code: closeCode.authorizationExpired, reason: "authorization unconfirmed" });
  });

  it("re-checks connections a few at a time, and refuses an empty admin filter unless it says all", async () => {
    let running = 0;
    let mostRunning = 0;
    const verify = createTokenAuthorizer(secret);
    const authorize: Authorize = async (given, documentId) => {
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return verify(given, documentId);
    };
    const adminToken = "admin-token-admin-token-admin-token";
    const { base, server } = await start(createMemoryStore(), 64 * 1024, { authorize, adminToken, reauthorizeIntervalMs: 0 });
    const clients = Array.from({ length: 40 }, (_, i) => new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", `user-${i}`)}`]));
    await Promise.all(clients.map((client) => client.synced));
    mostRunning = 0;
    expect(await server.reauthorize()).toEqual({ checked: 40, revoked: 0 });
    expect(mostRunning).toBeLessThanOrEqual(32);

    const post = (body: string) =>
      fetch(`http://${base}/admin/reauthorize`, { method: "POST", headers: { authorization: `Bearer ${adminToken}` }, body });
    expect((await post("{}")).status).toBe(400);
    expect((await post('{"all": false}')).status).toBe(400);
    const answer = await post('{"all": true}');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ checked: 40, revoked: 0 });
    await Promise.all(clients.map((client) => client.close()));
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
    /** Sends 100 copies of a step 1 on one connection; resolves at 100 step 2s or at the close, whichever comes first. */
    const flood = async (stateVector: Uint8Array) => {
      const ws = new WebSocket(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "mallory")}`);
      let stepTwos = 0;
      let closed: { code: number; reason: string } | undefined;
      ws.on("message", (data: Buffer) => {
        if (data[0] === messageType.sync && data[1] === syncProtocol.messageYjsSyncStep2) stepTwos += 1;
      });
      ws.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
      await new Promise((resolve) => ws.on("open", resolve));
      const started = performance.now();
      for (let i = 0; i < 100; i++) ws.send(stepOne(stateVector));
      await waitFor(() => stepTwos === 100 || closed !== undefined);
      const elapsed = performance.now() - started;
      ws.close();
      return { stepTwos, closed, elapsed };
    };
    // An honest joiner's request makes the room encode its full state once, and keeps it. The joiner stays, so the
    // room stays loaded.
    const emptyVector = Y.encodeStateVector(new Y.Doc());
    const joiner = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "read", "bob")}`]);
    await joiner.synced;
    expect(server.metrics.syncReplyEncodes).toBe(1);
    // Empty state vectors are answered from that kept encode, until the actor's reply bytes run out.
    const empty = await flood(emptyVector);
    expect(empty.closed).toEqual({ code: closeCode.rateLimited, reason: "too many bytes" });
    expect(empty.elapsed).toBeLessThan(timeBudgetMs());
    expect(server.metrics.syncReplyEncodes).toBe(1);
    // Stale state vectors can't be answered from what is kept. The first waits for the room's next encode and each
    // later one replaces the one waiting: a computed reply for the last, and an empty step 2 for each replaced
    // request, so all 100 are answered. Requests that arrive after an encode wait for the next, one interval later,
    // so the flood costs an encode or two. A fresh actor, since mallory's reply bytes are spent.
    const staleVector = encoding.createEncoder();
    encoding.writeVarUint(staleVector, 1);
    encoding.writeVarUint(staleVector, source.clientID);
    encoding.writeVarUint(staleVector, 5);
    const ws = new WebSocket(`ws://${base}/collab/doc-1?token=${token("doc-1", "read", "trudy")}`);
    await new Promise((resolve) => ws.on("open", resolve));
    let stepTwos = 0;
    ws.on("message", (data: Buffer) => {
      if (data[0] === messageType.sync && data[1] === syncProtocol.messageYjsSyncStep2) stepTwos += 1;
    });
    const started = performance.now();
    for (let i = 0; i < 100; i++) ws.send(stepOne(encoding.toUint8Array(staleVector)));
    await waitFor(() => stepTwos === 100);
    expect(performance.now() - started).toBeLessThan(timeBudgetMs() + 250);
    expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(3);
    ws.close();
    await joiner.close();
  });

  it("keeps documents loaded a while after their last client leaves, at most maxIdleRooms of them, closing the longest idle first", async () => {
    const store = createMemoryStore();
    const loads: string[] = [];
    const counting = { ...store, load: (documentId: string) => (loads.push(documentId), store.load(documentId)) };
    const { base } = await start(counting, 64 * 1024, { roomIdleMs: 60_000, maxIdleRooms: 2 });
    const visit = async (documentId: string) => {
      const client = new TestClient(`ws://${base}/collab/${documentId}`, ["molat", `molat.token.${token(documentId, "read", "bob")}`]);
      await client.synced;
      await client.close();
    };
    for (const documentId of ["doc-a", "doc-b"]) await visit(documentId);
    // Both idle rooms stay loaded: coming back doesn't load them again.
    await visit("doc-a");
    await visit("doc-b");
    expect(loads).toEqual(["doc-a", "doc-b"]);
    // A third idle room passes the cap: doc-a, idle longest, closes, and loads again when visited.
    await visit("doc-c");
    await visit("doc-b");
    await visit("doc-a");
    expect(loads).toEqual(["doc-a", "doc-b", "doc-c", "doc-a"]);
  });

  describe("encodes of a whole document", () => {
    /** A document whose full encode takes real work: 30,000 scattered inserts, about 500 KB. */
    function bigDocument() {
      const source = new Y.Doc();
      const body = source.getText("body");
      let seed = 3;
      const random = (below: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % below;
      source.transact(() => {
        for (let i = 0; i < 30_000; i++) body.insert(random(body.length + 1), "abcd".slice(0, 1 + random(4)));
      });
      const store = createMemoryStore();
      store.documents.set("doc-1", { snapshot: Y.encodeStateAsUpdate(source), snapshotVersion: 1, updates: [] });
      return { source, store };
    }

    const stepOne = (stateVector: Uint8Array) => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
      encoding.writeVarUint8Array(encoder, stateVector);
      return encoding.toUint8Array(encoder);
    };
    const emptyStepOne = stepOne(new Uint8Array([0]));
    // A 5-byte state vector naming one client the document doesn't know: no kept reply covers it.
    const staleStepOne = stepOne(new Uint8Array([1, 57, 1]));

    /** Opens a raw connection, sends `requests` one after another, and waits for each step 2 (or the close). */
    async function requestLoop(base: string, actor: string, access: Access, requests: () => Uint8Array[]) {
      const ws = new WebSocket(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", access, actor)}`]);
      await new Promise((resolve) => ws.on("open", resolve));
      let replies = 0;
      let isClosed = false;
      ws.on("message", (data: Buffer) => {
        if (data[0] === messageType.sync && data[1] === syncProtocol.messageYjsSyncStep2) replies += 1;
      });
      ws.on("close", () => (isClosed = true));
      for (const message of requests()) {
        const expected = replies + (message[1] === syncProtocol.messageYjsSyncStep1 ? 1 : 0);
        ws.send(message);
        await waitFor(() => replies >= expected || isClosed);
        if (isClosed) break;
      }
      ws.close();
      return { replies, isClosed };
    }

    /** One editor's next one-character insert, as an update message. */
    function typist(source: Y.Doc) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
      return () => {
        const before = Y.encodeStateVector(doc);
        doc.getText("body").insert(0, "k");
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, messageType.sync);
        syncProtocol.writeUpdate(encoder, Y.encodeStateAsUpdate(doc, before));
        return encoding.toUint8Array(encoder);
      };
    }

    const intervalMs = 250;
    /** The encodes a room may do in `elapsedMs`: one per interval, plus the first. */
    const allowedEncodes = (elapsedMs: number) => Math.ceil(elapsedMs / intervalMs) + 1;

    it("probe A: an editor alternating an insert with an empty state vector, over 20 reconnects", async () => {
      const { source, store } = bigDocument();
      const { base, server } = await start(store, 64 * 1024, { encodeIntervalMs: intervalMs, roomIdleMs: 5000 });
      const nextInsert = typist(source);
      const started = performance.now();
      for (let i = 0; i < 20; i++) {
        await requestLoop(base, "mallory", "edit", () => Array.from({ length: 10 }, (_, j) => (j % 2 === 0 ? nextInsert() : emptyStepOne)));
      }
      const elapsed = performance.now() - started;
      expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(allowedEncodes(elapsed));
      // The full state is kept across updates: 100 inserts don't roll the log past it.
      expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(2);
    });

    it("probe B: a viewer reconnecting with empty state vectors while an honest editor types", async () => {
      const { source, store } = bigDocument();
      const { base, server } = await start(store, 64 * 1024, { encodeIntervalMs: intervalMs, roomIdleMs: 5000 });
      const editor = new WebSocket(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "alice")}`]);
      await new Promise((resolve) => editor.on("open", resolve));
      const nextInsert = typist(source);
      const typing = setInterval(() => editor.send(nextInsert()), 5);
      const started = performance.now();
      try {
        for (let i = 0; i < 20; i++) await requestLoop(base, "mallory", "read", () => Array.from({ length: 5 }, () => emptyStepOne));
      } finally {
        clearInterval(typing);
        editor.close();
      }
      const elapsed = performance.now() - started;
      expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(allowedEncodes(elapsed));
    });

    it("probe C: stale state vectors over 20 reconnects, then from 10 more actors", async () => {
      const { store } = bigDocument();
      const { base, server } = await start(store, 64 * 1024, { encodeIntervalMs: intervalMs, roomIdleMs: 5000 });
      const started = performance.now();
      for (let i = 0; i < 20; i++) {
        const { replies, isClosed } = await requestLoop(base, "mallory", "read", () => Array.from({ length: 5 }, () => staleStepOne));
        // Every request is answered, until the actor's reply bytes (shared across its connections) run out.
        expect(replies === 5 || isClosed).toBe(true);
      }
      for (let i = 0; i < 10; i++) await requestLoop(base, `sybil-${i}`, "read", () => Array.from({ length: 5 }, () => staleStepOne));
      const elapsed = performance.now() - started;
      expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(allowedEncodes(elapsed));
      // Computed replies stay within the actor's and the room's budgets, as refilled over the run.
      const refilled = (rate: { perSecond: number; burst: number }) => rate.burst + Math.ceil((elapsed / 1000) * rate.perSecond);
      expect(server.metrics.syncReplyEncodes).toBeLessThanOrEqual(refilled(defaultLimits.syncRequestRate) + refilled(defaultLimits.roomSyncRequestRate) + 2);
    });

    it("answers an honest joiner within about one interval while others flood the room", async () => {
      const { source, store } = bigDocument();
      const { base } = await start(store, 64 * 1024, { encodeIntervalMs: intervalMs, roomIdleMs: 5000 });
      const editor = new WebSocket(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "edit", "alice")}`]);
      await new Promise((resolve) => editor.on("open", resolve));
      const nextInsert = typist(source);
      // Each insert followed by a stale request: every round needs a new encode, so the room is always busy.
      const flood = setInterval(() => {
        editor.send(nextInsert());
        editor.send(staleStepOne);
      }, 20);
      try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const joinedAt = performance.now();
        const joiner = new TestClient(`ws://${base}/collab/doc-1`, ["molat", `molat.token.${token("doc-1", "read", "bob")}`]);
        await joiner.synced;
        const waited = performance.now() - joinedAt;
        expect(waited).toBeLessThan(intervalMs + timeBudgetMs());
        expect(joiner.doc.getText("body").length).toBeGreaterThanOrEqual(source.getText("body").length);
        await joiner.close();
      } finally {
        clearInterval(flood);
        editor.close();
      }
    });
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

describe("GET /unfurl", () => {
  const fetchEmbed = async (url: string) => ({ provider: "link", id: "", url, title: "A page" });
  const limits = { ...defaultUnfurlLimits, actorRate: { perSecond: 1, burst: 1 }, addressRate: { perSecond: 1, burst: 100 }, maxConcurrent: 2, maxQueued: 2 };
  const unfurlUrl = (base: string, page: string) => `http://${base}/unfurl?doc=doc-1&url=${encodeURIComponent(page)}`;

  it("is not served unless configured", async () => {
    const { base } = await start();
    expect((await fetch(unfurlUrl(base, "https://example.com/"), { headers: { authorization: `Bearer ${token("doc-1")}` } })).status).toBe(404);
  });

  it("answers authorized callers, refuses others, limits with 429 and Retry-After, and counts it all in /metrics", async () => {
    const { base } = await start(undefined, undefined, { unfurl: { limits, fetchEmbed } });
    const headers = { authorization: `Bearer ${token("doc-1", "read")}` };
    expect((await fetch(unfurlUrl(base, "https://example.com/"))).status).toBe(401);
    const ok = await fetch(unfurlUrl(base, "https://example.com/"), { headers });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ provider: "link", id: "", url: "https://example.com/", title: "A page" });
    const limited = await fetch(unfurlUrl(base, "https://example.com/2"), { headers });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect(await limited.json()).toEqual({ error: "rate-limited", limit: "actor" });
    expect((await fetch(unfurlUrl(base, "https://example.com/"), { method: "POST", headers })).status).toBe(405);
    const metrics = await (await fetch(`http://${base}/metrics`)).text();
    expect(metrics).toContain('molat_unfurl_requests_total{result="fetched"} 1');
    expect(metrics).toContain('molat_unfurl_requests_total{result="rate-limited-actor"} 1');
    expect(metrics).toContain('molat_unfurl_requests_total{result="unauthorized"} 1');
  });

  it("aborts the unfurl when the client disconnects before the answer", async () => {
    let seen: AbortSignal | undefined;
    const held = async (url: string, options: { signal?: AbortSignal }) => {
      seen = options.signal;
      await new Promise((resolve) => options.signal?.addEventListener("abort", resolve));
      return { provider: "link", id: "", url };
    };
    const { base } = await start(undefined, undefined, { unfurl: { limits, fetchEmbed: held } });
    const client = new AbortController();
    const request = fetch(unfurlUrl(base, "https://example.com/slow"), { headers: { authorization: `Bearer ${token("doc-1")}` }, signal: client.signal }).catch(() => "aborted");
    await waitFor(() => seen !== undefined);
    client.abort();
    expect(await request).toBe("aborted");
    await waitFor(() => seen?.aborted === true);
  });

  it("budgets by the address trusted proxies report, and by the socket peer otherwise", async () => {
    const tight = { ...limits, actorRate: { perSecond: 1, burst: 100 }, addressRate: { perSecond: 1, burst: 1 } };
    const ask = (base: string, n: number, forwardedFor: string) =>
      fetch(unfurlUrl(base, `https://example.com/${n}`), { headers: { authorization: `Bearer ${token("doc-1")}`, "x-forwarded-for": forwardedFor } }).then((response) => response.status);

    const proxied = await start(undefined, undefined, { unfurl: { limits: tight, fetchEmbed }, trustedProxies: 1 });
    expect(await ask(proxied.base, 1, "203.0.113.1")).toBe(200);
    expect(await ask(proxied.base, 2, "203.0.113.2")).toBe(200);
    expect(await ask(proxied.base, 3, "203.0.113.1")).toBe(429);

    // Without trusted proxies, a client can't pick its own budget by writing the header.
    const direct = await start(undefined, undefined, { unfurl: { limits: tight, fetchEmbed } });
    expect(await ask(direct.base, 1, "203.0.113.1")).toBe(200);
    expect(await ask(direct.base, 2, "203.0.113.2")).toBe(429);
  });
});

describe("GET /image", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fetchImage = async () => ({ contentType: "image/png", width: 1, height: 1, bytes: png });
  const imageUrl = (base: string, url: string) => `http://${base}/image?url=${encodeURIComponent(url)}`;

  it("is not served unless configured", async () => {
    const { base } = await start();
    expect((await fetch(imageUrl(base, "https://i.ytimg.com/vi/a/hqdefault.jpg"))).status).toBe(404);
  });

  it("serves provider images and the images /unfurl answered with, as bytes with inert headers", async () => {
    const fetchEmbed = async (url: string) => ({ provider: "link", id: "", url, title: "A page", image: "https://news.example/cover.png" });
    const { base } = await start(undefined, undefined, { unfurl: { fetchEmbed }, images: { fetchImage } });
    const provider = await fetch(imageUrl(base, "https://i.ytimg.com/vi/a/hqdefault.jpg"));
    expect(provider.status).toBe(200);
    expect(provider.headers.get("content-type")).toBe("image/png");
    expect(provider.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(provider.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await provider.arrayBuffer())).toEqual(png);

    expect((await fetch(imageUrl(base, "https://news.example/cover.png"))).status).toBe(404);
    const unfurled = await fetch(`http://${base}/unfurl?doc=doc-1&url=${encodeURIComponent("https://news.example/story")}`, {
      headers: { authorization: `Bearer ${token("doc-1", "read")}` },
    });
    expect(unfurled.status).toBe(200);
    expect((await fetch(imageUrl(base, "https://news.example/cover.png"))).status).toBe(200);

    const metrics = await (await fetch(`http://${base}/metrics`)).text();
    expect(metrics).toContain('molat_image_requests_total{result="fetched"} 2');
    expect(metrics).toContain('molat_image_requests_total{result="unknown"} 1');
  });

  it("aborts the image fetch when the client disconnects before the answer", async () => {
    let seen: AbortSignal | undefined;
    const held = async (_url: URL, options: { signal?: AbortSignal }) => {
      seen = options.signal;
      await new Promise((resolve) => options.signal?.addEventListener("abort", resolve));
      throw new Error("aborted");
    };
    const { base } = await start(undefined, undefined, { images: { fetchImage: held } });
    const client = new AbortController();
    const request = fetch(imageUrl(base, "https://i.ytimg.com/vi/slow/a.jpg"), { signal: client.signal }).catch(() => "aborted");
    await waitFor(() => seen !== undefined);
    client.abort();
    expect(await request).toBe("aborted");
    await waitFor(() => seen?.aborted === true);
  });
});
