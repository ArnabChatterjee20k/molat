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
import type { DocumentStore, RestorePoint, StoredDocument, StoredWaitingUpdate } from "./document-store.ts";
import { logEvent } from "./log.ts";

/** Object key of a document's snapshot. */
export function snapshotKey(documentId: string, version: number): string {
  return `documents/${documentId}/snapshots/${version}.bin`;
}

/** How often a snapshot is kept as a restore point, and for how long. */
export interface RestorePointPolicy {
  /** A snapshot becomes a restore point when the document's newest one is at least this old. */
  intervalMs: number;
  /** Restore points older than this are deleted at the document's next snapshot. */
  keepMs: number;
}

export const defaultRestorePointPolicy: RestorePointPolicy = { intervalMs: 60 * 60_000, keepMs: 30 * 24 * 60 * 60_000 };

/** The production store: updates in Postgres (`document_updates`), snapshots in S3-compatible storage. */
export function createPersistentStore(sql: Sql, s3: S3Client, bucket: string, restorePoints = defaultRestorePointPolicy): DocumentStore {
  return {
    async load(documentId) {
      for (let attempt = 1; ; attempt++) {
        const { version, rows } = await readPointerAndRows(documentId);
        const updates = rows.filter((row) => !row.isWaiting).map((row) => row.payload);
        const waitingUpdates: StoredWaitingUpdate[] = [];
        let appliedBefore = 0;
        for (const row of rows) {
          if (row.isWaiting) waitingUpdates.push({ id: row.id, update: row.payload, after: appliedBefore });
          else appliedBefore += 1;
        }
        if (version === null) return { snapshot: null, snapshotVersion: null, updates, waitingUpdates } satisfies StoredDocument;
        try {
          return { snapshot: await readSnapshot(documentId, version), snapshotVersion: version, updates, waitingUpdates } satisfies StoredDocument;
        } catch (error) {
          // Another writer replaced this snapshot after we read the pointer: read the pointer again.
          if (attempt >= 3 || (error as { name?: string }).name !== "NoSuchKey") throw error;
        }
      }
    },

    async appendUpdate(documentId, update, options) {
      const [row] = await sql<{ id: string }[]>`
        with document as (
          insert into documents (id) values (${documentId})
          on conflict (id) do update set updated_at = now()
          returning id
        )
        insert into document_updates (document_id, payload, is_waiting)
        select id, ${asBuffer(update)}, ${options?.isWaiting === true} from document
        returning id::text`;
      return row!.id;
    },

    async compact(documentId, state, basedOnVersion) {
      const { exists, version: previous, rows } = await readPointerAndRows(documentId);
      if (!exists) throw new Error(`cannot compact unknown document ${documentId}`);
      // Fold in what the caller may not hold: rows another writer appended, and a snapshot another writer made.
      // Waiting rows are not part of any document yet: they stay as rows, for the room that loads them to check.
      const applied = rows.filter((row) => !row.isWaiting);
      const parts = [state, ...applied.map((row) => row.payload)];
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
          await tx`delete from document_updates where id = any(${applied.map((row) => row.id)}::bigint[])`;
          await tx`
            insert into document_restore_points (document_id, version)
            select ${documentId}, ${version}
            where not exists (
              select 1 from document_restore_points
              where document_id = ${documentId} and created_at > now() - make_interval(secs => ${restorePoints.intervalMs / 1000})
            )`;
        });
      } catch (error) {
        // The commit may have landed even though we saw an error (a connection lost after COMMIT), so delete
        // the upload only when the pointer surely doesn't name it; if we can't tell, keep it.
        if (!(await pointsTo(documentId, version).catch(() => true))) await deleteSnapshot(documentId, key);
        throw error;
      }
      if (previous !== null && !(await isRestorePoint(documentId, previous))) await deleteSnapshot(documentId, snapshotKey(documentId, previous));
      await pruneRestorePoints(documentId, version).catch((error: unknown) => logEvent("warn", "restore_points.prune_failed", { documentId, error }));
      return { version, state: snapshot };
    },

    async settleWaitingUpdates(documentId, { applied, dropped }) {
      if (applied.length === 0 && dropped.length === 0) return;
      await sql.begin(async (tx) => {
        await tx`update document_updates set is_waiting = false where document_id = ${documentId} and is_waiting and id = any(${applied}::bigint[])`;
        await tx`delete from document_updates where document_id = ${documentId} and is_waiting and id = any(${dropped}::bigint[])`;
      });
    },

    async listRestorePoints(documentId) {
      const rows = await sql<{ version: string; created_at: Date }[]>`
        select version::text, created_at from document_restore_points where document_id = ${documentId} order by version desc`;
      return rows.map((row): RestorePoint => ({ version: Number(row.version), createdAt: row.created_at }));
    },

    async loadRestorePoint(documentId, version) {
      if (!(await isRestorePoint(documentId, version))) return null;
      try {
        return await readSnapshot(documentId, version);
      } catch (error) {
        // Pruned between the two reads.
        if ((error as { name?: string }).name === "NoSuchKey") return null;
        throw error;
      }
    },

    async recordRestore(documentId, record) {
      await sql`
        insert into document_audit (document_id, action, detail)
        values (${documentId}, 'restore', ${sql.json({ version: record.version, requestedBy: record.requestedBy })})`;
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
      if (!document) return { exists: false, version: null, rows: [] as { id: string; payload: Uint8Array; isWaiting: boolean }[] };
      const rows = await tx<{ id: string; payload: Uint8Array; isWaiting: boolean }[]>`
        select id::text, payload, is_waiting as "isWaiting" from document_updates where document_id = ${documentId} order by id`;
      const version = document.snapshot_version === null ? null : Number(document.snapshot_version);
      return { exists: true, version, rows: [...rows] };
    });
  }

  async function isRestorePoint(documentId: string, version: number): Promise<boolean> {
    const [row] = await sql`select 1 from document_restore_points where document_id = ${documentId} and version = ${version}`;
    return row !== undefined;
  }

  /** Deletes restore points past the policy's age, and their objects, except the live snapshot's. */
  async function pruneRestorePoints(documentId: string, liveVersion: number): Promise<void> {
    const pruned = await sql<{ version: string }[]>`
      delete from document_restore_points
      where document_id = ${documentId} and version <> ${liveVersion}
        and created_at < now() - make_interval(secs => ${restorePoints.keepMs / 1000})
      returning version::text`;
    for (const row of pruned) await deleteSnapshot(documentId, snapshotKey(documentId, Number(row.version)));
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
