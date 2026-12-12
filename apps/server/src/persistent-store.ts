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
      const [row] = await sql<{ snapshot_version: number | null; snapshot_through_update: string }[]>`
        select snapshot_version, snapshot_through_update from documents where id = ${documentId}`;
      if (!row) return { snapshot: null, updates: [] };
      const snapshot = row.snapshot_version === null ? null : await readSnapshot(documentId, row.snapshot_version);
      const updates = await sql<{ payload: Uint8Array }[]>`
        select payload from document_updates
        where document_id = ${documentId} and id > ${row.snapshot_through_update}
        order by id`;
      return { snapshot, updates: updates.map((update) => update.payload) } satisfies StoredDocument;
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

    async compact(documentId, state) {
      const [row] = await sql<{ snapshot_version: number | null; last_update: string }[]>`
        select d.snapshot_version,
               coalesce((select max(u.id) from document_updates u where u.document_id = d.id), d.snapshot_through_update)::text as last_update
        from documents d where d.id = ${documentId}`;
      if (!row) throw new Error(`cannot compact unknown document ${documentId}`);
      const previous = row.snapshot_version;
      const version = (previous ?? 0) + 1;
      // IfNoneMatch: never overwrite a snapshot another writer already stored under this version.
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: snapshotKey(documentId, version), Body: state, IfNoneMatch: "*" }));
      await sql.begin(async (tx) => {
        const updated = await tx`
          update documents
          set snapshot_version = ${version}, snapshot_through_update = ${row.last_update}, updated_at = now()
          where id = ${documentId} and snapshot_version is not distinct from ${previous}`;
        if (updated.count !== 1) throw new Error(`snapshot of ${documentId} changed during compaction`);
        await tx`delete from document_updates where document_id = ${documentId} and id <= ${row.last_update}`;
      });
      if (previous !== null) {
        // The new snapshot replaces the old one; failing to delete it only leaves an unused object.
        await s3
          .send(new DeleteObjectCommand({ Bucket: bucket, Key: snapshotKey(documentId, previous) }))
          .catch((error: unknown) => logEvent("warn", "snapshot.delete_failed", { documentId, version: previous, error }));
      }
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
