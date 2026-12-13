// What whoever runs the server does by hand: back up one document, and restore it following
// docs/backend/update-channel.md (put the rows back, then a new incarnation in the same transaction).
import { randomUUID } from "node:crypto";
import { inTransaction, openDatabase } from "./server.ts";

/** A copy of one document's log. `restore` puts it back and starts a new incarnation, so old cursors are refused. */
export function backupDocument(databasePath: string, documentId: string): { restore(): void } {
  const database = openDatabase(databasePath);
  try {
    const rows = database.prepare("SELECT seq, bytes FROM updates WHERE document_id = ? ORDER BY seq").all(documentId) as { seq: number; bytes: Uint8Array }[];
    const { seq } = (database.prepare("SELECT seq FROM documents WHERE id = ?").get(documentId) as { seq: number } | undefined) ?? { seq: 0 };
    return {
      restore() {
        const target = openDatabase(databasePath);
        try {
          inTransaction(target, () => {
            target.prepare("DELETE FROM updates WHERE document_id = ?").run(documentId);
            const insert = target.prepare("INSERT INTO updates (document_id, seq, bytes) VALUES (?, ?, ?)");
            for (const row of rows) insert.run(documentId, row.seq, row.bytes);
            target
              .prepare("INSERT INTO documents (id, incarnation, seq) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET incarnation = excluded.incarnation, seq = excluded.seq")
              .run(documentId, randomUUID(), seq);
          });
        } finally {
          target.close();
        }
      },
    };
  } finally {
    database.close();
  }
}

/** Deletes rows a compaction replaced more than `olderThanMs` ago (7 days in the contract). Run it on a schedule. */
export function deleteReplacedUpdates(databasePath: string, now: number, olderThanMs: number): number {
  const database = openDatabase(databasePath);
  try {
    return Number(database.prepare("DELETE FROM replaced_updates WHERE replaced_at < ?").run(now - olderThanMs).changes);
  } finally {
    database.close();
  }
}
