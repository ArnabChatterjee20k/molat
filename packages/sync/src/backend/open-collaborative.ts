// Realtime collaboration: an editor on a Y.Doc whose updates travel through any UpdateChannel.
// The rules it follows are in docs/backend/update-channel.md.
import { BackendError, isBackendError, type Backend, type ChannelStatus, type UpdatesSince } from "@molat/backend";
import { createEditor, type Doc, type Editor } from "@molat/engine";
import { withLocalCopy, type LocalCopyChannel, type SyncError, type SyncStatus } from "@molat/offline";
import * as Y from "yjs";
import { bindEditor } from "../bind-editor.ts";
import { readDoc } from "../read-doc.ts";
import { ChangeAuthors } from "./change-authors.ts";
import { followPeers, type PeerCaret } from "./peers.ts";
import { emptyDocument, hasContent, writeStarter } from "./starter.ts";

export interface CollaborativeOptions {
  /** What a document nobody has written to yet starts with. Give its blocks fixed ids. Default: an empty paragraph. */
  readonly starter?: Doc;
  /** How often to ask for updates the live connection may have missed. Default 30 s. */
  readonly catchUpEveryMs?: number;
}

/** An open document. It has what `<molat-sync-status>` reads from its `provider`. */
export interface CollaborativeDocument {
  readonly kind: "realtime";
  readonly editor: Editor;
  /** The backend takes no edits from this user. It can change while the document is open: `connectBackend` follows it, and otherwise set `readOnly` on `<molat-editor>` from it. */
  readonly isReadOnly: boolean;
  readonly status: SyncStatus;
  readonly pendingChanges: number;
  readonly lastSyncedAt: number | null;
  readonly error: SyncError | null;
  /** Everyone else here, with their caret in this editor's document. */
  readonly peers: readonly PeerCaret[];
  onChange(listener: () => void): () => void;
  /** Resolves once the last edit is in this browser's copy; it is sent when the document is opened again. */
  close(): Promise<void>;
}

const noWriteAccess: SyncError = { code: "read-only", message: "the backend takes no edits from this user" };

/** Marks what came from the backend or the local copy, so it isn't sent back. */
const received = Symbol("received");

/**
 * Opens a document. Rejects with the channel's `BackendError` when it can't be reached and this browser has no copy
 * of it yet; with a copy, it opens offline and catches up later.
 */
export async function openCollaborative(backend: Backend, documentId: string, options: CollaborativeOptions = {}): Promise<CollaborativeDocument> {
  if (!backend.updates) throw new TypeError("openCollaborative needs backend.updates");
  const { actor } = backend.identity;
  // One local database per user, so nobody sends edits another user of this browser left behind.
  const updates = backend.updates(documentId);
  let channel: LocalCopyChannel;
  try {
    channel = await withLocalCopy(updates, { documentId, databaseName: `molat-${actor.kind}-${actor.id}` });
  } catch (error) {
    updates.close();
    throw error;
  }

  const ydoc = new Y.Doc();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  let cursor: string | null = null;
  let isCaughtUp = false;
  let isClosed = false;
  let sending = 0;
  let lastSyncedAt: number | null = null;
  /** Why the backend refused the last edit. The channel's status can lag behind: over SSE, access is stated on connecting. */
  let refusal: BackendError | null = null;
  const isReadOnly = (): boolean => channel.status.isReadOnly === true;

  const receive = (updates: readonly Uint8Array[]): void => applyEach(ydoc, updates);

  ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === received) return;
    sending += 1;
    // Also without write access: others can't apply this client's later edits without every one before them. A failed
    // send stays in the local copy, which sends it again; `status` and `error` say why it waits.
    void channel
      .send(update)
      .then(
        () => void (refusal = null),
        (error: unknown) => void (refusal = isBackendError(error) ? error : null),
      )
      .finally(() => {
        sending -= 1;
        noteSynced();
      });
    notify();
  });

  /** Loads everything. A backend restored from a backup may lack edits this browser has: those are sent again. */
  async function loadAll(): Promise<UpdatesSince> {
    const loaded = await channel.loadSince(null);
    return isReadOnly() || holdsAllOf(loaded.updates, ydoc) ? loaded : channel.recoverFromRestore();
  }

  async function catchUp(): Promise<void> {
    const loaded = await (cursor === null
      ? loadAll()
      : channel.loadSince(cursor).catch((error: unknown) => {
          if (isBackendError(error) && error.kind === "invalid") return loadAll();
          throw error;
        }));
    if (isClosed) return;
    receive(loaded.updates);
    cursor = loaded.cursor;
    isCaughtUp = true;
    noteSynced();
  }

  let isCatchingUp = false;
  let isOutdated = false;
  /** One at a time. A failure is tried again on the next connect or the next turn of the timer. */
  function keepCaughtUp(): void {
    if (isClosed || channel.status.state !== "online") return;
    // A load from before a reconnect can lack what was sent in between, so another follows it.
    isOutdated = isCatchingUp;
    if (isCatchingUp) return;
    isCatchingUp = true;
    void catchUp()
      .catch(() => {})
      .finally(() => {
        isCatchingUp = false;
        if (isOutdated) keepCaughtUp();
      });
  }

  function pendingChanges(): number {
    return Math.max(sending, channel.copyStatus.unsentCount);
  }

  function noteSynced(): void {
    if (pendingChanges() === 0) refusal = null;
    if (statusNow() === "synced") lastSyncedAt = Date.now();
    notify();
  }

  function errorNow(): SyncError | null {
    const error = channel.status.error ?? refusal;
    const { storageError, isExportAdvised } = channel.copyStatus;
    if (error?.kind === "unauthorized") return { code: "unauthorized", message: error.message };
    if (error?.kind === "too-large" || isExportAdvised) return { code: "document-too-large", message: error?.message ?? "the local copy can't be sent" };
    if (error === refusal && error?.kind === "forbidden") return noWriteAccess;
    if (error && error.kind !== "offline" && error.kind !== "unavailable" && error.kind !== "rate-limited") return { code: "refused", message: error.message };
    if (isReadOnly() && pendingChanges() > 0) return noWriteAccess;
    return storageError ? { code: "storage-unavailable", message: storageError.message } : null;
  }

  function statusNow(): SyncStatus {
    if (errorNow()) return "error";
    const { state } = channel.status;
    if (state !== "online") return state === "connecting" ? "connecting" : "offline";
    return isCaughtUp && pendingChanges() === 0 ? "synced" : "syncing";
  }

  try {
    // Subscribed before the first load, so no update falls between the two.
    channel.subscribe(receive);
    receive([(await channel.exportLocalCopy()).update]);
    if (!hasContent(ydoc)) {
      await firstConnection(channel);
      await catchUp();
      if (!hasContent(ydoc)) {
        if (isReadOnly()) throw new BackendError("not-found", "nobody has written to this document yet");
        writeStarter(ydoc, options.starter ?? emptyDocument);
      }
    }
  } catch (error) {
    await channel.close();
    throw error;
  }

  const editor = createEditor({ doc: readDoc(ydoc), actor });
  const authors = new ChangeAuthors();
  const binding = bindEditor(ydoc, editor, { canWrite: !isReadOnly(), actorOf: (clientId) => authors.actorOf(clientId) });
  const presence = backend.presence?.(documentId);
  const peers = presence && followPeers(presence, editor, binding, ydoc, authors, notify);

  let lastState: ChannelStatus["state"] | undefined;
  function onStatus(): void {
    const { state } = channel.status;
    binding.setCanWrite(!isReadOnly());
    if (state !== "online") isCaughtUp = false;
    else if (state !== lastState) keepCaughtUp();
    lastState = state;
    notify();
  }
  channel.onStatus(onStatus);
  channel.onCopyStatus(noteSynced);
  onStatus();
  const timer = setInterval(keepCaughtUp, options.catchUpEveryMs ?? 30_000);

  return {
    kind: "realtime",
    editor,
    get isReadOnly() {
      return isReadOnly();
    },
    get status() {
      return statusNow();
    },
    get pendingChanges() {
      return pendingChanges();
    },
    get lastSyncedAt() {
      return lastSyncedAt;
    },
    get error() {
      return errorNow();
    },
    get peers() {
      return peers?.list() ?? [];
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async close() {
      if (isClosed) return;
      isClosed = true;
      clearInterval(timer);
      listeners.clear();
      peers?.close();
      binding.destroy();
      ydoc.destroy();
      await channel.close();
    },
  };
}

/** Resolves once the channel is online; rejects with its error if it can't connect. */
function firstConnection(channel: LocalCopyChannel): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = (): void => {
      const { state, error } = channel.status;
      if (state === "connecting" || (state === "offline" && !error)) return;
      stop();
      if (state === "online") resolve();
      else reject(error ?? new BackendError("offline", "the channel is closed"));
    };
    const stop = channel.onStatus(check);
    check();
  });
}

/** Applies what the backend sent. Other people wrote it, so one unreadable update doesn't stop the rest. */
function applyEach(ydoc: Y.Doc, updates: readonly Uint8Array[]): void {
  for (const update of updates) {
    try {
      Y.applyUpdate(ydoc, update, received);
    } catch (error) {
      console.error("an update could not be read and was skipped", error);
    }
  }
}

/** Whether these updates hold everything in `ydoc`, deletions included. */
function holdsAllOf(updates: readonly Uint8Array[], ydoc: Y.Doc): boolean {
  const loaded = new Y.Doc();
  applyEach(loaded, updates);
  const holds = Y.snapshotContainsUpdate(Y.snapshot(loaded), Y.encodeStateAsUpdate(ydoc));
  loaded.destroy();
  return holds;
}
