// The @molat/backend DocumentStore on Appwrite TablesDB. Each save is a new row: (documentId, version) has a unique
// index, so of two saves on the same version only one row can be created, and the other gets a 409 (conflict).
import { BackendError, type DocumentStore } from "@molat/backend";
import type { Doc } from "@molat/engine";
import { ID, Query, TablesDB, type Models } from "appwrite";
import { isDocShaped, parseJson } from "./json.ts";
import { createSession, randomId, settingsOf, type AppwriteProject } from "./session.ts";

/** The `documents` table: one row per saved version. Its `doc` column must hold `maxDocumentBytes` characters. */
export const documentsTable = "documents";

type DocumentRow = Models.Row & { readonly documentId: string; readonly version: number; readonly doc: string };

const versionPattern = /^[1-9]\d{0,14}$/;
const encoder = new TextEncoder();

export function createAppwriteDocumentStore(project: AppwriteProject & { readonly maxDocumentBytes?: number }): DocumentStore {
  const settings = settingsOf(project);
  const session = createSession(settings);
  const tables = new TablesDB(settings.client);
  const maxDocumentBytes = project.maxDocumentBytes ?? 1024 * 1024;

  const rowsOf = (documentId: string, ...queries: string[]) =>
    tables.listRows<DocumentRow>({ databaseId: settings.databaseId, tableId: documentsTable, queries: [Query.equal("documentId", documentId), ...queries] });

  async function save(documentId: string, doc: Doc, baseVersion: string | null): Promise<{ version: string }> {
    const body = JSON.stringify(doc);
    if (encoder.encode(body).length > maxDocumentBytes) throw new BackendError("too-large", `the document is over ${maxDocumentBytes} bytes`);
    if (baseVersion !== null && !versionPattern.test(baseVersion)) throw new BackendError("conflict", "that version was never issued");
    const next = baseVersion === null ? 1 : Number(baseVersion) + 1;
    return session.run(async () => {
      // The base must exist: a version of another document is no base for this one.
      if (baseVersion !== null) {
        const base = await rowsOf(documentId, Query.equal("version", Number(baseVersion)), Query.limit(1));
        if (base.rows.length === 0) throw new BackendError("conflict", "the base version doesn't exist");
      }
      await tables.createRow({ databaseId: settings.databaseId, tableId: documentsTable, rowId: ID.unique(), data: { documentId, version: next, doc: body } });
      return { version: String(next) };
    });
  }

  return {
    async load(documentId) {
      return session.run(async ({ isEditor }) => {
        const latest = await rowsOf(documentId, Query.orderDesc("version"), Query.limit(1));
        const row = latest.rows[0];
        if (row === undefined) return null;
        const doc = typeof row.doc === "string" ? parseJson(row.doc) : undefined;
        if (!isDocShaped(doc) || !Number.isSafeInteger(row.version)) throw new BackendError("invalid", "Appwrite holds a malformed document row");
        return { doc: doc as unknown as Doc, version: String(row.version), isReadOnly: !isEditor };
      });
    },
    save,
    async create(doc) {
      const documentId = randomId();
      const { version } = await save(documentId, doc, null);
      return { documentId, version };
    },
  };
}
