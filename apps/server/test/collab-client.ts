import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { WebSocket } from "ws";
import * as Y from "yjs";
import type { DocumentStore, RestoreRecord, StoredDocument, WaitingUpdateOutcome } from "../src/document-store.ts";
import { messageType } from "../src/room.ts";

const fromServer = Symbol("from server");

/** A minimal collaboration client for tests: a Y.Doc and presence synced over one WebSocket. */
export class TestClient {
  readonly doc = new Y.Doc();
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  readonly ws: WebSocket;
  /** Resolves once the server has sent its sync step 2. */
  readonly synced: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, protocols?: string[]) {
    this.ws = new WebSocket(url, protocols);
    this.ws.binaryType = "nodebuffer";
    let markSynced: () => void;
    this.synced = new Promise((resolve) => (markSynced = resolve));
    this.closed = new Promise((resolve) => this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
    this.ws.on("error", () => {});
    this.ws.on("open", () => {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      syncProtocol.writeSyncStep1(encoder, this.doc);
      this.send(encoding.toUint8Array(encoder));
    });
    this.ws.on("message", (data: Buffer) => {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(decoder);
      if (type === messageType.sync) {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, messageType.sync);
        const syncType = syncProtocol.readSyncMessage(decoder, reply, this.doc, fromServer);
        if (encoding.length(reply) > 1) this.send(encoding.toUint8Array(reply));
        if (syncType === syncProtocol.messageYjsSyncStep2) markSynced();
      } else if (type === messageType.awareness) {
        awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), fromServer);
      }
    });
    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === fromServer) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageType.sync);
      syncProtocol.writeUpdate(encoder, update);
      this.send(encoding.toUint8Array(encoder));
    });
  }

  send(message: Uint8Array): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(message);
  }

  /** Publishes this client's presence. */
  setPresence(state: Record<string, unknown>): void {
    this.awareness.setLocalState(state);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.awareness);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
    this.send(encoding.toUint8Array(encoder));
  }

  async close(): Promise<void> {
    this.ws.close();
    await this.closed;
    this.awareness.destroy();
  }
}

/** Polls until `check` returns true, or fails after `timeoutMs`. */
export async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A DocumentStore kept in memory, for unit tests. */
export function createMemoryStore(): DocumentStore & {
  documents: Map<string, StoredDocument>;
  snapshotsWritten: number;
  restorePoints: Map<string, { version: number; createdAt: Date; state: Uint8Array }[]>;
  audit: ({ documentId: string } & RestoreRecord)[];
} {
  const documents = new Map<string, StoredDocument>();
  /** Every snapshot is a restore point, oldest first. */
  const restorePoints = new Map<string, { version: number; createdAt: Date; state: Uint8Array }[]>();
  const audit: ({ documentId: string } & RestoreRecord)[] = [];
  let nextRowId = 1;
  const store = {
    documents,
    snapshotsWritten: 0,
    restorePoints,
    audit,
    async load(documentId: string): Promise<StoredDocument> {
      const stored = documents.get(documentId);
      return {
        snapshot: stored?.snapshot ?? null,
        snapshotVersion: stored?.snapshotVersion ?? null,
        updates: [...(stored?.updates ?? [])],
        waitingUpdates: [...(stored?.waitingUpdates ?? [])],
      };
    },
    async appendUpdate(documentId: string, update: Uint8Array, options?: { isWaiting?: boolean }) {
      const stored = documents.get(documentId) ?? { snapshot: null, snapshotVersion: null, updates: [] };
      const id = String(nextRowId++);
      if (options?.isWaiting) stored.waitingUpdates = [...(stored.waitingUpdates ?? []), { id, update, after: stored.updates.length }];
      else stored.updates.push(update);
      documents.set(documentId, stored);
      return id;
    },
    /** Like the Postgres store: the snapshot merges the applied rows, deletes them, and leaves the waiting rows alone. */
    async compact(documentId: string, state: Uint8Array, basedOnVersion: number | null) {
      const stored = documents.get(documentId);
      const parts = [state, ...(stored?.updates ?? [])];
      if (stored?.snapshot && stored.snapshotVersion !== basedOnVersion) parts.push(stored.snapshot);
      const merged = parts.length === 1 ? state : Y.mergeUpdates(parts);
      const snapshotVersion = (stored?.snapshotVersion ?? 0) + 1;
      documents.set(documentId, { snapshot: merged, snapshotVersion, updates: [], waitingUpdates: (stored?.waitingUpdates ?? []).map((row) => ({ ...row, after: 0 })) });
      store.snapshotsWritten += 1;
      restorePoints.set(documentId, [...(restorePoints.get(documentId) ?? []), { version: snapshotVersion, createdAt: new Date(), state: merged }]);
      return { version: snapshotVersion, state: merged };
    },
    async settleWaitingUpdates(documentId: string, { applied, dropped }: WaitingUpdateOutcome) {
      const stored = documents.get(documentId);
      if (!stored?.waitingUpdates) return;
      // An applied row becomes an ordinary row at the position it was written, as in Postgres; the rows written after it count it.
      const rows = stored.waitingUpdates;
      for (const [index, row] of rows.entries()) {
        if (!applied.includes(row.id)) continue;
        stored.updates.splice(row.after, 0, row.update);
        for (const later of rows.slice(index + 1)) later.after += 1;
      }
      stored.waitingUpdates = rows.filter((row) => !applied.includes(row.id) && !dropped.includes(row.id));
    },
    async listRestorePoints(documentId: string) {
      return (restorePoints.get(documentId) ?? []).map(({ version, createdAt }) => ({ version, createdAt })).reverse();
    },
    async loadRestorePoint(documentId: string, version: number) {
      return restorePoints.get(documentId)?.find((point) => point.version === version)?.state ?? null;
    },
    async recordRestore(documentId: string, record: RestoreRecord) {
      audit.push({ documentId, ...record });
    },
    async isReady() {
      return true;
    },
  };
  return store;
}
