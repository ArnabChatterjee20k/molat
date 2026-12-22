// Runs against real Postgres and MinIO. Start them with deploy/compose, then set MOLAT_TEST_DATABASE_URL
// (and MOLAT_TEST_S3_* if not using the compose defaults). Skipped when MOLAT_TEST_DATABASE_URL is unset.
import { randomUUID } from "node:crypto";
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as encoding from "lib0/encoding";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createTokenAuthorizer, signToken, type Access } from "../../src/auth.ts";
import { createPersistentStore, migrate, snapshotKey } from "../../src/persistent-store.ts";
import { createMetrics } from "../../src/metrics.ts";
import { messageType, Room, type Peer } from "../../src/room.ts";
import { createCollabServer, type CollabServer } from "../../src/server.ts";
import { TestClient, waitFor } from "../collab-client.ts";

const env = process.env;
const databaseUrl = env.MOLAT_TEST_DATABASE_URL;
const bucket = env.MOLAT_TEST_S3_BUCKET ?? "molat";
const secret = "integration-secret-integration-secret";

describe.skipIf(!databaseUrl)("collaboration against Postgres and MinIO", () => {
  let sql: Sql;
  let s3: S3Client;
  const servers: CollabServer[] = [];

  beforeAll(async () => {
    sql = postgres(databaseUrl!, { onnotice: () => {} });
    s3 = new S3Client({
      endpoint: env.MOLAT_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000",
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: env.MOLAT_TEST_S3_ACCESS_KEY_ID ?? "molat",
        secretAccessKey: env.MOLAT_TEST_S3_SECRET_ACCESS_KEY ?? "molat-dev-password",
      },
    });
    await migrate(sql);
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => server.close()));
    await sql?.end();
    s3?.destroy();
  });

  async function startServer(): Promise<{ server: CollabServer; base: string }> {
    const server = createCollabServer({
      store: createPersistentStore(sql, s3, bucket),
      authorize: createTokenAuthorizer(secret),
      maxMessageBytes: 1024 * 1024,
      flushIntervalMs: 20,
      compactAfterUpdates: 3,
    });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");
    return { server, base: `ws://127.0.0.1:${port}` };
  }

  function connect(base: string, documentId: string, actor: string, access: Access = "edit"): TestClient {
    const token = signToken(secret, { sub: actor, doc: documentId, access, exp: Math.floor(Date.now() / 1000) + 300 });
    return new TestClient(`${base}/collab/${documentId}?token=${token}`);
  }

  async function snapshotVersion(documentId: string): Promise<number | null> {
    const [row] = await sql<{ snapshot_version: number | null }[]>`select snapshot_version from documents where id = ${documentId}`;
    return row?.snapshot_version ?? null;
  }

  /** Polls an async check for up to 5 s. */
  async function eventually(check: () => Promise<boolean>): Promise<boolean> {
    for (const deadline = Date.now() + 5000; Date.now() < deadline; ) {
      if (await check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  }

  function contentOf(doc: Y.Doc) {
    return { body: doc.getText("body").toString(), meta: doc.getMap("meta").toJSON() };
  }

  it("runs migrations again without changing anything", async () => {
    expect(await migrate(sql)).toEqual([]);
  });

  it("converges two editors, then reloads the identical document after a restart", async () => {
    const documentId = `it-${randomUUID()}`;
    const first = await startServer();
    const alice = connect(first.base, documentId, "alice");
    const bob = connect(first.base, documentId, "bob");
    await Promise.all([alice.synced, bob.synced]);

    // Concurrent edits from both sides, spread out so several update rows and a snapshot get written.
    for (let i = 0; i < 6; i++) {
      alice.doc.getText("body").insert(0, `a${i} `);
      bob.doc.getText("body").insert(bob.doc.getText("body").length, `b${i} `);
      bob.doc.getMap("meta").set(`edit-${i}`, "bob");
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await waitFor(() => Buffer.compare(Y.encodeStateVector(alice.doc), Y.encodeStateVector(bob.doc)) === 0);
    expect(contentOf(alice.doc)).toEqual(contentOf(bob.doc));
    expect(alice.doc.getText("body").toString()).toMatch(/a5 .*b5 $/);
    const expected = contentOf(alice.doc);
    const expectedStateVector = Y.encodeStateVector(alice.doc);

    // compactAfterUpdates is 3, so a snapshot is written while the session is still open.
    expect(await eventually(async () => (await snapshotVersion(documentId)) !== null)).toBe(true);

    await first.server.close();
    expect((await alice.closed).code).toBe(1012);
    expect((await bob.closed).code).toBe(1012);

    const version = await snapshotVersion(documentId);
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: snapshotKey(documentId, version!) }));

    const second = await startServer();
    const carol = connect(second.base, documentId, "carol", "read");
    await carol.synced;
    expect(contentOf(carol.doc)).toEqual(expected);
    expect(Y.encodeStateVector(carol.doc)).toEqual(expectedStateVector);
    await carol.close();
  });

  it("loads the latest snapshot plus the updates written after it", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const source = new Y.Doc();
    const captured: Uint8Array[] = [];
    source.on("update", (update: Uint8Array) => captured.push(update));
    source.getText("body").insert(0, "in the snapshot");
    await store.appendUpdate(documentId, captured.shift()!);
    await store.compact(documentId, Y.encodeStateAsUpdate(source), null);
    source.getText("body").insert(0, "after it, ");
    source.getMap("meta").set("title", "Loaded");
    for (const update of captured.splice(0)) await store.appendUpdate(documentId, update);

    const stored = await store.load(documentId);
    expect(stored.snapshot).not.toBeNull();
    expect(stored.updates).toHaveLength(2);

    const { base } = await startServer();
    const reader = connect(base, documentId, "reader", "read");
    await reader.synced;
    expect(contentOf(reader.doc)).toEqual({ body: "after it, in the snapshot", meta: { title: "Loaded" } });
    expect(Y.encodeStateVector(reader.doc)).toEqual(Y.encodeStateVector(source));
    await reader.close();
  });

  it("keeps every writer's edits when two servers compact the same document", async () => {
    const documentId = `it-${randomUUID()}`;
    const [first, second] = [await startServer(), await startServer()];
    const alice = connect(first.base, documentId, "alice");
    const bob = connect(second.base, documentId, "bob");
    await Promise.all([alice.synced, bob.synced]);
    alice.doc.getText("body").insert(0, "from alice ");
    bob.doc.getMap("meta").set("from", "bob");
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Each server snapshots only what it holds in memory when its last client leaves.
    await alice.close();
    await first.server.close();
    await bob.close();
    await second.server.close();

    const third = await startServer();
    const reader = connect(third.base, documentId, "reader", "read");
    await reader.synced;
    expect(contentOf(reader.doc)).toEqual({ body: "from alice ", meta: { from: "bob" } });
    await reader.close();
  });

  it("keeps the rows that wait or can't be read through a snapshot, and opens the document each time", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const source = new Y.Doc();
    const updates: Uint8Array[] = [];
    source.on("update", (update: Uint8Array) => updates.push(update));
    for (const text of ["first ", "second ", "third "]) source.getText("body").insert(source.getText("body").length, text);
    const unreadable = new Uint8Array([200, 1, 7]);
    await store.appendUpdate(documentId, updates[0]!);
    await store.appendUpdate(documentId, unreadable);
    await store.appendUpdate(documentId, updates[2]!);

    const options = { flushIntervalMs: 0, compactAfterUpdates: 1, encodeIntervalMs: 0 };
    const metrics = createMetrics();
    const room = await Room.load(documentId, store, options, metrics);
    expect(metrics.storedUpdatesSetAside).toBe(1);
    expect(await room.edit("agent", 0, (doc) => doc.getMap("meta").set("title", "Kept"))).toEqual({ isApplied: true, isSaved: true });
    await room.close();
    const waiting = await store.load(documentId);
    expect(waiting.snapshot).not.toBeNull();
    expect(waiting.updates).toEqual([unreadable, updates[2]].map((row) => Buffer.from(row!)));

    const again = await Room.load(documentId, store, options, createMetrics());
    expect(contentOf(again.doc)).toEqual({ body: "first ", meta: { title: "Kept" } });
    const editor = fakeEditor("editor");
    again.join(editor);
    again.receive(editor, updateMessage(updates[1]!));
    expect(contentOf(again.doc).body).toBe("first second third ");
    await again.close();
    // The one that waited is in the snapshot now; the unreadable one stays.
    expect((await store.load(documentId)).updates).toEqual([Buffer.from(unreadable)]);
    const last = await Room.load(documentId, store, options, createMetrics());
    expect(contentOf(last.doc)).toEqual({ body: "first second third ", meta: { title: "Kept" } });
    await last.close();
  });

  it("compacts again after a crash left a snapshot object that nothing points to", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const source = new Y.Doc();
    source.getText("body").insert(0, "first");
    await store.appendUpdate(documentId, Y.encodeStateAsUpdate(source));
    const { version } = await store.compact(documentId, Y.encodeStateAsUpdate(source), null);
    // What a crash between the upload and the pointer commit leaves behind, under the versions a retry could pick.
    for (const orphan of [version + 1, version + 2]) {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: snapshotKey(documentId, orphan), Body: new Uint8Array([0, 0]) }));
    }

    source.getText("body").insert(5, " and second");
    await store.appendUpdate(documentId, Y.encodeStateAsUpdate(source));
    await store.compact(documentId, Y.encodeStateAsUpdate(source), version);

    const stored = await store.load(documentId);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, stored.snapshot!);
    for (const update of stored.updates) Y.applyUpdate(loaded, update);
    expect(loaded.getText("body").toString()).toBe("first and second");
    expect(stored.updates).toHaveLength(0);
  });

  it("keeps the new snapshot when the commit succeeded but its acknowledgement was lost", async () => {
    const documentId = `it-${randomUUID()}`;
    let loseNextCommitAck = false;
    // Commits for real, then reports a failure, as when the connection drops right after COMMIT.
    const flakySql = new Proxy(sql, {
      get(target, property, receiver) {
        if (property !== "begin") return Reflect.get(target, property, receiver);
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(target.begin, target, args);
          if (loseNextCommitAck && typeof args[0] === "function") {
            loseNextCommitAck = false;
            throw new Error("connection reset after commit");
          }
          return result;
        };
      },
    });
    const store = createPersistentStore(flakySql, s3, bucket);
    const source = new Y.Doc();
    source.getText("body").insert(0, "must survive");
    await store.appendUpdate(documentId, Y.encodeStateAsUpdate(source));
    loseNextCommitAck = true;
    await expect(store.compact(documentId, Y.encodeStateAsUpdate(source), null)).rejects.toThrow("connection reset");

    const stored = await store.load(documentId);
    const loaded = new Y.Doc();
    if (stored.snapshot) Y.applyUpdate(loaded, stored.snapshot);
    for (const update of stored.updates) Y.applyUpdate(loaded, update);
    expect(loaded.getText("body").toString()).toBe("must survive");
  });

  it("keeps another writer's row after this server compacts twice and the other writer never compacts", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const [alice, bob] = [fakeEditor("alice"), fakeEditor("bob")];
    // Alice's server snapshots after every row; Bob's appends one row and then crashes before any snapshot.
    const roomA = await Room.load(documentId, store, { flushIntervalMs: 10_000, compactAfterUpdates: 1 }, createMetrics());
    const roomB = await Room.load(documentId, store, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, createMetrics());
    roomA.join(alice);
    roomB.join(bob);
    roomB.receive(bob, textInsert("from bob "));
    await roomB.flush();

    roomA.receive(alice, textInsert("first "));
    await roomA.flush();
    roomA.receive(alice, textInsert("second "));
    await roomA.flush();

    const reloaded = await Room.load(documentId, store, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, createMetrics());
    expect(reloaded.doc.getText("body").toString()).toContain("from bob");
    expect(reloaded.doc.getText("body").toString()).toContain("second");
    await reloaded.close();
    roomA.leave(alice);
    await roomA.close();
  });
});

function fakeEditor(actor: string): Peer {
  return { authorization: { actor, access: "edit" }, send() {}, close() {} };
}

function textInsert(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("body").insert(0, text);
  return updateMessage(Y.encodeStateAsUpdate(doc));
}

function updateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}
