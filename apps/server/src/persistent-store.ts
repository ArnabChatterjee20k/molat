import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { Sql } from "postgres";
import * as Y from "yjs";
import type { DocumentStore, StoredDocument } from "./document-store.ts";
import { logEvent } from "./log.ts";

/** Object key of a document's snapshot. */
export function snapshotKey(documentId: string, version: number): string {
  return `documents/${documentId}/snapshots/${version}.bin`;
}

/** The production store: updates in Postgres (`document_updates`), snapshots in S3-compatible storage. */
export function createPersistentStore(sql: Sql, s3: S3Client, bucket: string): DocumentStore {
  return {
    async load(documentId) {
      for (let attempt = 1; ; attempt++) {
        const { version, rows } = await readPointerAndRows(documentId);
        const updates = rows.map((row) => row.payload);
        if (version === null) return { snapshot: null, snapshotVersion: null, updates } satisfies StoredDocument;
        try {
          return { snapshot: await readSnapshot(documentId, version), snapshotVersion: version, updates } satisfies StoredDocument;
        } catch (error) {
          // Another writer replaced this snapshot after we read the pointer: read the pointer again.
          if (attempt >= 3 || (error as { name?: string }).name !== "NoSuchKey") throw error;
        }
      }
    },

    async appendUpdate(documentId, update) {
      await sql`
        with document as (
          insert into documents (id) values (${documentId})
          on conflict (id) do update set updated_at = now()
          returning id
        )
        insert into document_updates (document_id, payload) select id, ${asBuffer(update)} from document`;
    },

    async compact(documentId, state, basedOnVersion) {
      const { exists, version: previous, rows } = await readPointerAndRows(documentId);
      if (!exists) throw new Error(`cannot compact unknown document ${documentId}`);
      // Fold in what the caller may not hold: rows another writer appended, and a snapshot another writer made.
      const parts = [state, ...rows.map((row) => row.payload)];
      if (previous !== null && previous !== basedOnVersion) parts.push(await readSnapshot(documentId, previous));
      const snapshot = parts.length === 1 ? state : Y.mergeUpdates(parts);
      const [next] = await sql<{ version: string }[]>`select nextval('document_snapshot_versions')::text as version`;
      const version = Number(next!.version);
      const key = snapshotKey(documentId, version);
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: snapshot }));
      try {
        await sql.begin(async (tx) => {
          const updated = await tx`
            update documents set snapshot_version = ${version}, updated_at = now()
            where id = ${documentId} and snapshot_version is not distinct from ${previous}`;
          if (updated.count !== 1) throw new Error(`snapshot of ${documentId} changed during compaction`);
          // Exactly the rows merged above; rows committed since then stay for the next snapshot.
          await tx`delete from document_updates where id = any(${rows.map((row) => row.id)}::bigint[])`;
        });
      } catch (error) {
        // The commit may have landed even though we saw an error (a connection lost after COMMIT), so delete
        // the upload only when the pointer surely doesn't name it; if we can't tell, keep it.
        if (!(await pointsTo(documentId, version).catch(() => true))) await deleteSnapshot(documentId, key);
        throw error;
      }
      if (previous !== null) await deleteSnapshot(documentId, snapshotKey(documentId, previous));
      return { version, state: snapshot };
    },

    async isReady() {
      try {
        await sql`select 1`;
        await s3.send(new HeadBucketCommand({ Bucket: bucket }));
        return true;
      } catch (error) {
        logEvent("warn", "readiness.failed", { error });
        return false;
      }
    },
  };

  /** The snapshot pointer and every row not yet in a snapshot, as one consistent read. */
  async function readPointerAndRows(documentId: string) {
    return sql.begin("isolation level repeatable read read only", async (tx) => {
      const [document] = await tx<{ snapshot_version: string | null }[]>`
        select snapshot_version::text from documents where id = ${documentId}`;
      if (!document) return { exists: false, version: null, rows: [] as { id: string; payload: Uint8Array }[] };
      const rows = await tx<{ id: string; payload: Uint8Array }[]>`
        select id::text, payload from document_updates where document_id = ${documentId} order by id`;
      const version = document.snapshot_version === null ? null : Number(document.snapshot_version);
      return { exists: true, version, rows: [...rows] };
    });
  }

  async function pointsTo(documentId: string, version: number): Promise<boolean> {
    const [document] = await sql<{ snapshot_version: string | null }[]>`
      select snapshot_version::text from documents where id = ${documentId}`;
    return document?.snapshot_version === String(version);
  }

  /** Best effort: an object no pointer names is unused, so failing to delete it only wastes space. */
  async function deleteSnapshot(documentId: string, key: string): Promise<void> {
    await s3
      .send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
      .catch((error: unknown) => logEvent("warn", "snapshot.delete_failed", { documentId, key, error }));
  }

  async function readSnapshot(documentId: string, version: number): Promise<Uint8Array> {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: snapshotKey(documentId, version) }));
    if (!object.Body) throw new Error(`snapshot ${version} of ${documentId} has no body`);
    return object.Body.transformToByteArray();
  }
}

const migrationsDirectory = join(import.meta.dirname, "migrations");

/** Applies every SQL file in src/migrations that hasn't run yet, in name order. Safe to run on every start. */
export async function migrate(sql: Sql): Promise<string[]> {
  const files = (await readdir(migrationsDirectory)).filter((name) => name.endsWith(".sql")).sort();
  const applied: string[] = [];
  await sql.begin(async (tx) => {
    // Serializes servers starting at the same time; released when the transaction ends.
    await tx`select pg_advisory_xact_lock(hashtext('molat-server-migrations'))`;
    await tx`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
    const done = new Set((await tx<{ name: string }[]>`select name from schema_migrations`).map((row) => row.name));
    for (const name of files) {
      if (done.has(name)) continue;
      await tx.unsafe(await readFile(join(migrationsDirectory, name), "utf8"));
      await tx`insert into schema_migrations (name) values (${name})`;
      applied.push(name);
    }
  });
  return applied;
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
