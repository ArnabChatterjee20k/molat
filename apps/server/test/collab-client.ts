import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { WebSocket } from "ws";
import * as Y from "yjs";
import type { DocumentStore, RestoreRecord, Snapshot, StoredDocument } from "../src/document-store.ts";
import { isSame } from "../src/held-updates.ts";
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
/** With `leavesRows`, it has `compactExcept`, as the server's own store does. */
export function createMemoryStore({ leavesRows = false } = {}): DocumentStore & {
  documents: Map<string, StoredDocument>;
  snapshotsWritten: number;
  restorePoints: Map<string, { version: number; createdAt: Date; state: Uint8Array }[]>;
  audit: ({ documentId: string } & RestoreRecord)[];
} {
  const documents = new Map<string, StoredDocument>();
  /** Every snapshot is a restore point, oldest first. */
  const restorePoints = new Map<string, { version: number; createdAt: Date; state: Uint8Array }[]>();
  const audit: ({ documentId: string } & RestoreRecord)[] = [];
  function writeSnapshot(documentId: string, state: Uint8Array, keptRows: readonly Uint8Array[]): Snapshot {
    const snapshotVersion = (documents.get(documentId)?.snapshotVersion ?? 0) + 1;
    const kept = (documents.get(documentId)?.updates ?? []).filter((row) => keptRows.some((other) => isSame(other, row)));
    documents.set(documentId, { snapshot: state, snapshotVersion, updates: kept });
    store.snapshotsWritten += 1;
    restorePoints.set(documentId, [...(restorePoints.get(documentId) ?? []), { version: snapshotVersion, createdAt: new Date(), state }]);
    return { version: snapshotVersion, state };
  }
  const store = {
    documents,
    snapshotsWritten: 0,
    restorePoints,
    audit,
    async load(documentId: string): Promise<StoredDocument> {
      const stored = documents.get(documentId);
      return { snapshot: stored?.snapshot ?? null, snapshotVersion: stored?.snapshotVersion ?? null, updates: [...(stored?.updates ?? [])] };
    },
    async appendUpdate(documentId: string, update: Uint8Array) {
      const stored = documents.get(documentId) ?? { snapshot: null, snapshotVersion: null, updates: [] };
      stored.updates.push(update);
      documents.set(documentId, stored);
    },
    compact: async (documentId: string, state: Uint8Array) => writeSnapshot(documentId, state, []),
    ...(leavesRows
      ? { compactExcept: async (documentId: string, state: Uint8Array, _basedOnVersion: number | null, keptRows: readonly Uint8Array[]) => writeSnapshot(documentId, state, keptRows) }
      : {}),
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

/**
 * A store with only the methods every store must have, merging as the contract of `compact` says. It can crash between
 * any two of its steps: from `crashAfter(n)` on, n more steps take effect, and then every call fails until `recover`.
 */
export function createContractStore(): DocumentStore & { crashAfter(steps: number): void; recover(): void; readonly hasCrashed: boolean; readonly steps: number } {
  const rows = new Map<string, { id: number; update: Uint8Array }[]>();
  const snapshots = new Map<string, Uint8Array>();
  const versions = new Map<string, number>();
  let nextId = 1;
  let steps = 0;
  let stepsLeft = Infinity;
  let hasCrashed = false;
  /** One change to what is stored, whole or not at all. */
  const step = async (change: () => void): Promise<void> => {
    await Promise.resolve();
    if (stepsLeft <= 0) hasCrashed = true;
    if (hasCrashed) throw new Error("the store crashed");
    stepsLeft -= 1;
    steps += 1;
    change();
  };
  const rowsOf = (documentId: string) => rows.get(documentId) ?? [];
  return {
    get hasCrashed() {
      return hasCrashed;
    },
    get steps() {
      return steps;
    },
    crashAfter: (count) => void (stepsLeft = count),
    recover() {
      hasCrashed = false;
      stepsLeft = Infinity;
    },
    async load(documentId) {
      const snapshotVersion = versions.get(documentId) ?? null;
      return { snapshot: snapshotVersion === null ? null : snapshots.get(`${documentId}/${snapshotVersion}`)!, snapshotVersion, updates: rowsOf(documentId).map(({ update }) => update) };
    },
    appendUpdate: (documentId, update) => step(() => void rows.set(documentId, [...rowsOf(documentId), { id: nextId++, update }])),
    async compact(documentId, state) {
      const merged = rowsOf(documentId);
      const snapshot = Y.mergeUpdates([state, ...merged.map(({ update }) => update)]);
      const version = (versions.get(documentId) ?? 0) + 1;
      await step(() => void snapshots.set(`${documentId}/${version}`, snapshot));
      await step(() => void versions.set(documentId, version));
      const last = Math.max(0, ...merged.map(({ id }) => id));
      await step(() => void rows.set(documentId, rowsOf(documentId).filter(({ id }) => id > last)));
      return { version, state: snapshot };
    },
    isReady: async () => true,
  };
}
