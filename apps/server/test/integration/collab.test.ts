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

  it("compaction leaves waiting rows alone; settling turns an applied one into an ordinary row and deletes a dropped one (#127)", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const written = (text: string): Uint8Array => {
      const doc = new Y.Doc();
      doc.getText("body").insert(0, text);
      return Y.encodeStateAsUpdate(doc);
    };
    await store.appendUpdate(documentId, written("applied"));
    const keptId = (await store.appendUpdate(documentId, written("waiting one"), { isWaiting: true })) as string;
    const droppedId = (await store.appendUpdate(documentId, written("waiting two"), { isWaiting: true })) as string;
    const snapshot = await store.compact(documentId, written("applied"), null);
    const inSnapshot = new Y.Doc();
    Y.applyUpdate(inSnapshot, snapshot.state);
    expect(inSnapshot.getText("body").toString()).not.toContain("waiting");

    const stored = await store.load(documentId);
    expect(stored.updates).toHaveLength(0);
    expect(stored.waitingUpdates?.map((row) => row.id)).toEqual([keptId, droppedId]);

    await store.settleWaitingUpdates(documentId, { applied: [keptId], dropped: [droppedId] });
    const settled = await store.load(documentId);
    expect(settled.waitingUpdates).toEqual([]);
    expect(settled.updates).toHaveLength(1);
  });

  it("an applied waiting update, and an edit stored after it, both survive a reload that finds the waiting row unsettled (#127)", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const source = new Y.Doc();
    const x = source.getArray("x");
    const written = (client: number, write: () => void): Uint8Array => {
      source.clientID = client;
      const updates: Uint8Array[] = [];
      const collect = (update: Uint8Array) => updates.push(update);
      source.on("update", collect);
      write();
      source.off("update", collect);
      return Y.mergeUpdates(updates);
    };
    const m = written(1, () => x.insert(0, ["m"]));
    const w = written(2, () => {
      x.insert(1, [new Y.Map()]);
      x.insert(2, [new Y.Map()]);
    });
    const d = written(3, () => x.insert(3, ["d"]));
    const roomOptions = { flushIntervalMs: 10_000, compactAfterUpdates: 1000 };
    const room = await Room.load(documentId, { ...store, settleWaitingUpdates: async () => {} }, roomOptions, createMetrics());
    const editor = fakeEditor("alice");
    room.join(editor);
    room.receive(editor, updateMessage(w));
    await room.flush();
    room.receive(editor, updateMessage(m));
    await room.flush();
    room.receive(editor, updateMessage(d));
    await room.flush();

    const reloaded = await Room.load(documentId, store, roomOptions, createMetrics());
    expect(reloaded.doc.getArray("x").length).toBe(4);
    expect(reloaded.doc.store.pendingStructs).toBeNull();
    await reloaded.close();
    await room.close();
  });

  it("keeps a waiting update out of the snapshot, so it still waits after a reload and completes when its missing part arrives (#127)", async () => {
    const documentId = `it-${randomUUID()}`;
    const store = createPersistentStore(sql, s3, bucket);
    const source = new Y.Doc();
    source.clientID = 7;
    const edits: Uint8Array[] = [];
    source.on("update", (update: Uint8Array) => edits.push(update));
    for (const text of ["aaaaa", "bbbbb", "ccccc"]) source.getText("body").insert(source.getText("body").length, text);
    const [first, second, third] = edits;
    const alice = fakeEditor("alice");
    const roomA = await Room.load(documentId, store, { flushIntervalMs: 10_000, compactAfterUpdates: 1 }, createMetrics());
    roomA.join(alice);
    roomA.receive(alice, updateMessage(third!));
    await roomA.flush();
    await roomA.close();
    expect(await snapshotVersion(documentId)).not.toBeNull();

    const roomB = await Room.load(documentId, store, { flushIntervalMs: 10_000, compactAfterUpdates: 1000 }, createMetrics());
    expect(roomB.doc.getText("body").toString()).toBe("");
    expect(roomB.doc.store.pendingStructs).toBeNull();
    expect(roomB.doc.store.pendingDs).toBeNull();
    const bob = fakeEditor("bob");
    roomB.join(bob);
    roomB.receive(bob, updateMessage(first!));
    roomB.receive(bob, updateMessage(second!));
    expect(roomB.doc.getText("body").toString()).toBe("aaaaabbbbbccccc");
    await roomB.close();
  });
});

function updateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

function fakeEditor(actor: string): Peer {
  return { authorization: { actor, access: "edit" }, send() {}, close() {} };
}

function textInsert(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("body").insert(0, text);
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  syncProtocol.writeUpdate(encoder, Y.encodeStateAsUpdate(doc));
  return encoding.toUint8Array(encoder);
}
