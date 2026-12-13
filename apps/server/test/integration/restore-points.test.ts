// Restore points against real Postgres and MinIO; skipped when MOLAT_TEST_DATABASE_URL is unset (see collab.test.ts).
import { randomUUID } from "node:crypto";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { DocumentStore } from "../../src/document-store.ts";
import { createPersistentStore, migrate, snapshotKey } from "../../src/persistent-store.ts";

const env = process.env;
const databaseUrl = env.MOLAT_TEST_DATABASE_URL;
const bucket = env.MOLAT_TEST_S3_BUCKET ?? "molat";

describe.skipIf(!databaseUrl)("restore points against Postgres and MinIO", () => {
  let sql: Sql;
  let s3: S3Client;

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
    await sql?.end();
    s3?.destroy();
  });

  /** Appends `text` to the document's body and compacts; returns the new snapshot's version. */
  async function edit(store: DocumentStore, documentId: string, doc: Y.Doc, text: string, basedOn: number | null): Promise<number> {
    const before = Y.encodeStateVector(doc);
    doc.getText("body").insert(doc.getText("body").length, text);
    await store.appendUpdate(documentId, Y.encodeStateAsUpdate(doc, before));
    return (await store.compact(documentId, Y.encodeStateAsUpdate(doc), basedOn)).version;
  }

  const bodyOf = (state: Uint8Array | null) => {
    const doc = new Y.Doc();
    if (state) Y.applyUpdate(doc, state);
    return doc.getText("body").toString();
  };

  const objectExists = (documentId: string, version: number) =>
    s3.send(new HeadObjectCommand({ Bucket: bucket, Key: snapshotKey(documentId, version) })).then(
      () => true,
      () => false,
    );

  it("keeps a snapshot as a restore point at most once per interval, and deletes the snapshots in between", async () => {
    const store = createPersistentStore(sql, s3, bucket, { intervalMs: 60 * 60_000, keepMs: 24 * 60 * 60_000 });
    const documentId = `restore-${randomUUID()}`;
    const doc = new Y.Doc();
    const first = await edit(store, documentId, doc, "one", null);
    const second = await edit(store, documentId, doc, " two", first);
    const third = await edit(store, documentId, doc, " three", second);
    expect((await store.listRestorePoints!(documentId)).map((point) => point.version)).toEqual([first]);
    expect(bodyOf(await store.loadRestorePoint!(documentId, first))).toBe("one");
    expect(await store.loadRestorePoint!(documentId, second)).toBeNull();
    expect(await objectExists(documentId, first)).toBe(true);
    expect(await objectExists(documentId, second)).toBe(false);
    expect(await objectExists(documentId, third)).toBe(true);
  });

  it("deletes restore points past their age, and their objects, but never the live snapshot", async () => {
    const store = createPersistentStore(sql, s3, bucket, { intervalMs: 0, keepMs: 1 });
    const documentId = `restore-${randomUUID()}`;
    const doc = new Y.Doc();
    const first = await edit(store, documentId, doc, "one", null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await edit(store, documentId, doc, " two", first);
    expect((await store.listRestorePoints!(documentId)).map((point) => point.version)).toEqual([second]);
    expect(await objectExists(documentId, first)).toBe(false);
    expect(bodyOf((await store.load(documentId)).snapshot)).toBe("one two");
  });

  it("records a restore in the audit log", async () => {
    const store = createPersistentStore(sql, s3, bucket);
    const documentId = `restore-${randomUUID()}`;
    const version = await edit(store, documentId, new Y.Doc(), "one", null);
    await store.recordRestore!(documentId, { version, requestedBy: "ops" });
    const rows = await sql<{ action: string; detail: unknown }[]>`select action, detail from document_audit where document_id = ${documentId}`;
    expect(rows.map((row) => ({ ...row }))).toEqual([{ action: "restore", detail: { version, requestedBy: "ops" } }]);
  });
});
