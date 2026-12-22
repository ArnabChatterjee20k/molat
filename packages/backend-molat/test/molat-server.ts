// A real molat-server, in process, for the adapter's tests. Its store is in memory unless one is passed in.
import { createCollabServer, createTokenAuthorizer, signToken, type Access, type CollabServer, type DocumentStore, type StoredDocument } from "@molat/server";
import type { Actor } from "@molat/engine";

export const secret = "backend-molat-test-secret-0123456789";

export interface TestServerOptions {
  /** Default: a store in memory. */
  store?: DocumentStore;
  maxMessageBytes?: number;
  /** How long the server keeps updates in memory before writing them. Default 1000 ms. */
  flushIntervalMs?: number;
  compactAfterUpdates?: number;
}

export interface TestServer {
  /** `ws://127.0.0.1:<port>` */
  readonly url: string;
  /** A token the server accepts, for every document, or only for `documentId` when given. */
  token(actor: Actor, access: Access, documentId?: string): string;
  /** A token the server refuses (signed with another secret). */
  foreignToken(actor: Actor): string;
  /**
   * Stops the server the way a crash would, as far as storage goes: nothing it holds in memory is written. Then
   * starts a new one on the same port and store.
   */
  crash(): Promise<void>;
  close(): Promise<void>;
}

export function createMemoryStore(): DocumentStore {
  const documents = new Map<string, StoredDocument>();
  return {
    async load(documentId) {
      const stored = documents.get(documentId);
      return { snapshot: stored?.snapshot ?? null, snapshotVersion: stored?.snapshotVersion ?? null, updates: [...(stored?.updates ?? [])] };
    },
    async appendUpdate(documentId, update) {
      const stored = documents.get(documentId) ?? { snapshot: null, snapshotVersion: null, updates: [] };
      stored.updates.push(update);
      documents.set(documentId, stored);
    },
    async compact(documentId, state, _basedOnVersion, keptRows = []) {
      const version = (documents.get(documentId)?.snapshotVersion ?? 0) + 1;
      const kept = (documents.get(documentId)?.updates ?? []).filter((row) => keptRows.some((other) => Buffer.from(other).equals(row)));
      documents.set(documentId, { snapshot: state, snapshotVersion: version, updates: kept });
      return { version, state };
    },
    async isReady() {
      return true;
    },
  };
}

/** The store as one server process sees it: once that process has "crashed", its writes go nowhere. */
function storeOfOneProcess(store: DocumentStore): DocumentStore & { crash(): void } {
  let isCrashed = false;
  return {
    load: (documentId) => store.load(documentId),
    appendUpdate: async (documentId, update) => {
      if (!isCrashed) await store.appendUpdate(documentId, update);
    },
    compact: async (documentId, state, ...rest) => (isCrashed ? { version: rest[0] ?? 0, state } : store.compact(documentId, state, ...rest)),
    isReady: () => store.isReady(),
    crash() {
      isCrashed = true;
    },
  };
}

export async function startServer(options: TestServerOptions = {}): Promise<TestServer> {
  const store = options.store ?? createMemoryStore();
  let port = 0;
  let current: { server: CollabServer; store: ReturnType<typeof storeOfOneProcess> };

  async function start(): Promise<void> {
    const processStore = storeOfOneProcess(store);
    const server = createCollabServer({
      store: processStore,
      authorize: createTokenAuthorizer(secret),
      maxMessageBytes: options.maxMessageBytes ?? 64 * 1024,
      flushIntervalMs: options.flushIntervalMs ?? 1000,
      compactAfterUpdates: options.compactAfterUpdates ?? 5,
      acceptQueryToken: false,
      reauthorizeIntervalMs: 0,
      heartbeatIntervalMs: 60_000,
    });
    current = { server, store: processStore };
    port = (await server.listen(port, "127.0.0.1")).port;
  }

  await start();
  const sign = (key: string, actor: Actor, access: Access, documentId = "*") =>
    signToken(key, { sub: actor.id, kind: actor.kind, doc: documentId, access, exp: Math.floor(Date.now() / 1000) + 3600 });
  return {
    url: `ws://127.0.0.1:${port}`,
    token: (actor, access, documentId) => sign(secret, actor, access, documentId),
    foreignToken: (actor) => sign(`${secret}-other`, actor, "edit"),
    async crash() {
      current.store.crash();
      await current.server.close();
      await start();
    },
    close: () => current.server.close(),
  };
}
